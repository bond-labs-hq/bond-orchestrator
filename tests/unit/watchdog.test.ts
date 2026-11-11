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
    // Set updated_at to 3 minutes ago
    const threeMinutesAgo = new Date(Date.now() - 180_000).toISOString();
    runRepo.update(run.id, {
      state: 'queued',
      container_name: 'bond-app-run-queued-timeout',
      updated_at: threeMinutesAgo,
    });

    const triggered = await watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const updatedRun = runRepo.get(run.id)!;
    assert.strictEqual(updatedRun.state, 'failed');
    assert.strictEqual(updatedRun.failure_reason, 'timeout');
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
});
