import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Watchdog } from '../../src/core/watchdog.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

class MockDockerClient extends DockerClient {
  public stoppedContainers: string[] = [];
  public createdNetworks: string[] = [];
  public removedNetworks: string[] = [];

  override async createNetwork(runId: string): Promise<string> {
    const netName = `bond-net-${runId}`;
    this.createdNetworks.push(netName);
    return netName;
  }

  override async removeNetwork(networkName: string): Promise<void> {
    this.removedNetworks.push(networkName);
  }

  override async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    this.stoppedContainers.push(containerName);
    if (networkName) {
      this.removedNetworks.push(networkName);
    }
    return 10;
  }
}

describe('Watchdog (Criteria 3 & 4, N2)', () => {
  let db: DatabaseSync;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let eventRepo: EventRepository;
  let eventBus: EventBus;
  let settingsRepo: SettingsRepository;
  let mockDocker: MockDockerClient;
  let orchestrator: Orchestrator;
  let watchdog: Watchdog;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-wd-test-'));
    db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    eventBus = new EventBus(eventRepo);
    settingsRepo = new SettingsRepository(db);
    mockDocker = new MockDockerClient();
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      mockDocker,
      config,
    undefined,
    new FakeHcClient()
    );
    watchdog = orchestrator.watchdog;
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('terminates a run and removes container when budget_usd is exceeded (Criterion 3)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-budget',
      title: 'Budget check',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 0.5,
    });

    const run = runRepo.create(ticket.id, 'run-budget');
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-run-budget',
      started_at: new Date().toISOString(),
      cost_usd: 0.55, // Exceeds 0.50 budget
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const updatedRun = runRepo.get(run.id)!;
    assert.strictEqual(updatedRun.state, 'failed');
    assert.strictEqual(updatedRun.failure_reason, 'budget_exceeded');

    const updatedTicket = ticketRepo.get(ticket.id)!;
    assert.strictEqual(updatedTicket.status, 'failed');

    // Container removed
    assert.deepStrictEqual(mockDocker.stoppedContainers, ['bond-app-run-budget']);

    // State changed event emitted
    const events = eventRepo.list({ runId: run.id });
    const stateEvent = events.find((e) => e.type === 'run.state_changed');
    assert.ok(stateEvent);
    assert.strictEqual((stateEvent.payload as { reason: string }).reason, 'budget_exceeded');
  });

  it('terminates a run and removes container when timeout_minutes is exceeded (Criterion 4)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-timeout',
      title: 'Timeout check',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 10,
    });

    const run = runRepo.create(ticket.id, 'run-timeout');
    // Set started_at 15 minutes in the past
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-run-timeout',
      started_at: fifteenMinutesAgo,
      cost_usd: 0.05,
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const updatedRun = runRepo.get(run.id)!;
    assert.strictEqual(updatedRun.state, 'failed');
    assert.strictEqual(updatedRun.failure_reason, 'timeout');

    assert.deepStrictEqual(mockDocker.stoppedContainers, ['bond-app-run-timeout']);

    const events = eventRepo.list({ runId: run.id });
    const stateEvent = events.find((e) => e.type === 'run.state_changed');
    assert.ok(stateEvent);
    assert.strictEqual((stateEvent.payload as { reason: string }).reason, 'timeout');
  });

  it('terminates a stranded queued run when queued timeout is exceeded (M-D)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-queued-timeout',
      title: 'Queued timeout check',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 1, // 1 minute -> 60s
    });

    const run = runRepo.create(ticket.id, 'run-queued-timeout');
    // Set created_at to 3 minutes ago
    const threeMinutesAgo = new Date(Date.now() - 180_000).toISOString();
    runRepo.update(run.id, {
      state: 'queued',
      container_name: 'bond-app-run-queued-timeout',
      created_at: threeMinutesAgo,
      updated_at: threeMinutesAgo,
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const updatedRun = runRepo.get(run.id)!;
    assert.strictEqual(updatedRun.state, 'failed');
    assert.strictEqual(updatedRun.failure_reason, 'timeout');
  });

  it('never terminates a run with timeout_minutes 0, running or queued, after any delay (0 = no timeout)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-no-timeout',
      title: 'No timeout check',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 0, // 0 = sin timeout
    });

    // Running for 10 days: the execution timeout must not fire.
    const running = runRepo.create(ticket.id, 'run-no-timeout-running');
    runRepo.update(running.id, {
      state: 'running',
      container_name: 'bond-app-run-no-timeout-running',
      started_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      cost_usd: 0.05,
    });
    assert.strictEqual(await watchdog.checkRun(running.id), false);
    assert.strictEqual(runRepo.get(running.id)!.state, 'running');

    // Queued for 3 minutes (over the old 120s fallback): it must stay queued.
    const threeMinutesAgo = new Date(Date.now() - 180_000).toISOString();
    const queued = runRepo.create(ticket.id, 'run-no-timeout-queued');
    runRepo.update(queued.id, {
      state: 'queued',
      container_name: 'bond-app-run-no-timeout-queued',
      created_at: threeMinutesAgo,
      updated_at: threeMinutesAgo,
    });
    assert.strictEqual(await watchdog.checkRun(queued.id), false);
    assert.strictEqual(runRepo.get(queued.id)!.state, 'queued');

    assert.strictEqual(mockDocker.stoppedContainers.length, 0);
  });

  it('guards against concurrent sweeps and duplicate terminations (N2)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-race',
      title: 'Race check',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 0.5,
    });

    const run = runRepo.create(ticket.id, 'run-race');
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-run-race',
      started_at: new Date().toISOString(),
      cost_usd: 0.60,
    });

    // Run 3 concurrent sweeps on the same run
    const results = await Promise.all([
      watchdog.checkRun(run.id),
      watchdog.checkRun(run.id),
      watchdog.checkRun(run.id),
    ]);

    // Exactly one sweep triggers termination
    const triggeredCount = results.filter((r) => r === true).length;
    assert.strictEqual(triggeredCount, 1);

    // Only one state_changed event emitted
    const events = eventRepo.list({ runId: run.id });
    const stateEvents = events.filter((e) => e.type === 'run.state_changed');
    assert.strictEqual(stateEvents.length, 1);
  });

  it('does not terminate a run within budget and time bounds', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-ok',
      title: 'Ok run',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 1.0,
      timeout_minutes: 20,
    });

    const run = runRepo.create(ticket.id, 'run-ok');
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-run-ok',
      started_at: new Date().toISOString(),
      cost_usd: 0.25,
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, false);

    const checkRun = runRepo.get(run.id)!;
    assert.strictEqual(checkRun.state, 'running');
    assert.strictEqual(mockDocker.stoppedContainers.length, 0);
  });

  it('does not time out while waiting for user, even if wall-clock exceeds timeout_minutes (P7)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-waiting-timeout',
      title: 'Waiting run timeout pause',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 10,
    });

    const run = runRepo.create(ticket.id, 'run-waiting-timeout');
    // Set started_at 45 minutes in the past, but state is waiting
    const fortyFiveMinutesAgo = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    runRepo.update(run.id, {
      state: 'waiting',
      container_name: 'bond-app-run-waiting',
      started_at: fortyFiveMinutesAgo,
      cost_usd: 0.05,
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, false, 'watchdog must not terminate a waiting run on execution timeout');

    const checkRun = runRepo.get(run.id)!;
    assert.strictEqual(checkRun.state, 'waiting');
    assert.strictEqual(mockDocker.stoppedContainers.length, 0);
  });

  it('does not time out in blocked or finished states (P7)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-blocked-finished',
      title: 'Blocked and finished timeout pause',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 10,
    });

    const rBlocked = runRepo.create(ticket.id, 'run-blocked');
    runRepo.update(rBlocked.id, {
      state: 'blocked',
      container_name: 'bond-app-run-blocked',
      started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    assert.strictEqual(await watchdog.checkRun(rBlocked.id), false);
    assert.strictEqual(runRepo.get(rBlocked.id)!.state, 'blocked');

    const rFinished = runRepo.create(ticket.id, 'run-finished');
    runRepo.update(rFinished.id, {
      state: 'finished',
      container_name: 'bond-app-run-finished',
      started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    assert.strictEqual(await watchdog.checkRun(rFinished.id), false);
    assert.strictEqual(runRepo.get(rFinished.id)!.state, 'finished');
  });

  it('pauses timeout clock while waiting and counts only time in running/verifying/analyzing (P7)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-pause-resume',
      title: 'Pause and resume active time',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 10, // 600,000 ms limit
    });

    const run = runRepo.create(ticket.id, 'run-pause-resume');
    // Wall-clock started 50 minutes ago, but only 5 minutes were spent running before entering waiting
    const fiftyMinutesAgo = new Date(Date.now() - 50 * 60 * 1000).toISOString();
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-run-pause-resume',
      started_at: fiftyMinutesAgo,
      active_ms: 5 * 60 * 1000, // 5 min prior active time
      last_active_at: twoMinutesAgo, // resumed 2 min ago (total active = 7 min < 10 min)
      cost_usd: 0.05,
    });

    // 7 min active < 10 min limit: should NOT trigger timeout
    const triggered1 = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered1, false);
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // Now advance last_active_at to 6 minutes ago (total active = 5 + 6 = 11 min > 10 min limit)
    const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    runRepo.update(run.id, {
      last_active_at: sixMinutesAgo,
    });

    const triggered2 = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered2, true);
    assert.strictEqual(runRepo.get(run.id)!.state, 'failed');
    assert.strictEqual(runRepo.get(run.id)!.failure_reason, 'timeout');
  });
});
