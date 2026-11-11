import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

/**
 * Fake DockerClient for H-A unit tests that introduces delays in start/terminate steps
 * to simulate overlapping background periodic reconcile ticks.
 */
class DelayingFakeDockerClient extends DockerClient {
  public delayMs: number;
  public removedContainers: string[] = [];
  public removedNetworks: string[] = [];

  constructor(delayMs: number = 60) {
    super();
    this.delayMs = delayMs;
  }

  override async createNetwork(runId: string): Promise<string> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return `bond-net-${runId}`;
  }

  override async createAndStartContainer(options: ContainerStartOptions) {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return {
      containerId: `ctr-${options.runId}`,
      containerName: `bond-app-${options.runId}`,
      networkName: options.network || `bond-net-${options.runId}`,
    };
  }

  override async waitForHealthy(): Promise<boolean> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return true;
  }

  override async listManagedContainers() {
    return [];
  }

  override async listManagedNetworks() {
    return [];
  }

  override async stopAndRemoveContainer(containerName: string) {
    await new Promise((r) => setTimeout(r, this.delayMs));
    this.removedContainers.push(containerName);
    return 10;
  }

  override async removeNetwork(networkName: string) {
    this.removedNetworks.push(networkName);
  }

  override async exec() {
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }

  override async injectStdin() {
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }

  override async inspectContainer() {
    return { State: { Running: true } };
  }
}

describe('Orchestrator Concurrency & Periodic Reconcile Race Guards (H-A, L2)', () => {
  it('delays each start/terminate step while periodic reconcile ticks fire and asserts the run is neither killed nor relabelled', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-ha-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);

    const fakeDocker = new DelayingFakeDockerClient(50);
    // Periodic reconcile interval set to 20ms: will trigger multiple times during start and cancel
    const config = loadConfig({
      dataDir: tempDir,
      dbPath: ':memory:',
      reconcileIntervalMs: 20,
    });

    const orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      fakeDocker,
      config,
    undefined,
    new FakeHcClient()
    );

    await orchestrator.start();

    const ticket = ticketRepo.create({
      id: 'ticket-ha',
      title: 'H-A Concurrency Ticket',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    // 1. Start run with simulated async delays while periodic ticks fire in background
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });

    // Assert that the run cleanly progressed to running, never killed or marked orphaned
    assert.strictEqual(started.state, 'running', 'Run state must be running');
    assert.strictEqual(started.failure_reason, undefined, 'Run must have no failure reason');
    const inDb = runRepo.get(run.id)!;
    assert.strictEqual(inDb.state, 'running');
    assert.strictEqual(inDb.failure_reason, undefined);

    // 2. Cancel run while periodic ticks fire in background (L2)
    const { run: cancelledRun } = await orchestrator.cancelRun(run.id, 'cancelled');

    assert.strictEqual(cancelledRun.state, 'failed');
    assert.strictEqual(cancelledRun.failure_reason, 'cancelled', 'Failure reason must be cancelled, not orphaned_on_restart');
    const inDbCancelled = runRepo.get(run.id)!;
    assert.strictEqual(inDbCancelled.state, 'failed');
    assert.strictEqual(inDbCancelled.failure_reason, 'cancelled');

    await orchestrator.stop();

    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
