import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Watchdog } from '../../src/core/watchdog.ts';

class MockDockerClient extends DockerClient {
  public stoppedContainers: string[] = [];

  override async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    this.stoppedContainers.push(containerName);
    return 10;
  }
}

describe('Watchdog (Criteria 3 & 4)', () => {
  let db: DatabaseSync;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let eventRepo: EventRepository;
  let eventBus: EventBus;
  let mockDocker: MockDockerClient;
  let watchdog: Watchdog;

  beforeEach(() => {
    db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    eventBus = new EventBus(eventRepo);
    mockDocker = new MockDockerClient();
    watchdog = new Watchdog(runRepo, ticketRepo, eventBus, mockDocker, 100);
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
