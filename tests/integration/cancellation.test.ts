import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';

describe('Integration: Cancellation (Criterion 5, H3)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  const instanceId = `test-cancel-${Date.now()}`;

  before(async () => {
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    dockerClient = new DockerClient();
    const config = loadConfig({ dbPath: ':memory:', instanceId });

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      dockerClient,
      config
    );
  });

  after(async () => {
    await orchestrator.stop();
  });

  it('cancels an active run, stopping and removing the container in < 10 s (Criterion 5)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-cancel-int',
      title: 'Cancel integration test',
      repo_url: 'https://github.com/jmanuelcorral/bond-app.git',
    });

    const run = orchestrator.createRun(ticket.id);

    // Start run container
    await orchestrator.startRun(run.id);
    const runningRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(runningRun.state, 'running');
    assert.ok(runningRun.container_name);

    // Cancel the run
    const { durationMs, run: cancelledRun } = await orchestrator.cancelRun(run.id, 'cancelled');

    // Must be less than 10 seconds (10,000 ms)
    assert.ok(
      durationMs < 10000,
      `Teardown took ${durationMs} ms, which exceeds the 10 s requirement`
    );
    assert.strictEqual(cancelledRun.state, 'failed');
    assert.strictEqual(cancelledRun.failure_reason, 'cancelled');

    // Verify container and network are removed in Docker
    const inspected = await dockerClient.inspectContainer(runningRun.container_name!);
    assert.strictEqual(inspected, null, 'Container should be completely removed from Docker');

    const networks = await dockerClient.listManagedNetworks(instanceId);
    const runNet = networks.find((n) => n.name === `bond-net-${run.id}`);
    assert.strictEqual(runNet, undefined, 'Dedicated network must be removed from Docker upon cancellation');
  });
});
