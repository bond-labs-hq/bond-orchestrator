import { describe, it, before, after } from 'node:test';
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
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

// P3: every hc call of this file goes to a throwaway session, never the user's core.
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

describe('Integration: Cancellation (Criterion 5, H3, N1, N7)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  const instanceId = `test-cancel-${Date.now()}`;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-cancel-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    dockerClient = new DockerClient();
    const config = loadConfig({
      agentCommand: ['bash'], dbPath: ':memory:', dataDir: tempDir, instanceId });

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
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('cancels an active run, stopping and removing the container in < 10 s (Criterion 5)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-cancel-int',
      title: 'Cancel integration test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run = orchestrator.createRun(ticket.id);

    // Start run container (skipClone for pure cancellation speed test)
    await orchestrator.startRunForTest(run.id, { skipClone: true });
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

  it('cancels during startRun without leaking container or credentials (N1)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-cancel-start',
      title: 'Cancel during start test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run = orchestrator.createRun(ticket.id);

    // Concurrently trigger startRun and cancelRun
    const startPromise = orchestrator.startRunForTest(run.id, { skipClone: true });

    // Yield to let startRun transition to queued and create container
    await new Promise((r) => setTimeout(r, 100));

    // Cancel while startRun is executing
    const { run: cancelledRun } = await orchestrator.cancelRun(run.id, 'cancelled');
    assert.strictEqual(cancelledRun.state, 'failed');
    assert.strictEqual(cancelledRun.failure_reason, 'cancelled');

    // startPromise should either resolve or reject, but must never leave an orphaned container
    try {
      await startPromise;
    } catch {
      // Expected abort rejection
    }

    // Verify no container or network is left for this run
    const inspected = await dockerClient.inspectContainer(`bond-app-${run.id}`);
    assert.strictEqual(inspected, null, 'Container must NOT leak if cancelled during start (N1)');

    const networks = await dockerClient.listManagedNetworks(instanceId);
    const runNet = networks.find((n) => n.name === `bond-net-${run.id}`);
    assert.strictEqual(runNet, undefined, 'Network must NOT leak if cancelled during start (N1)');
  });
});
