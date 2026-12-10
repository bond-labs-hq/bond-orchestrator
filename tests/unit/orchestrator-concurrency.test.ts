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
import { DockerClient, type ContainerStartOptions, type DockerContainerSummary } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

/**
 * Fake DockerClient for concurrency and race guard tests (P3 criterion 1).
 * Introduces delays and maintains a realistic map of managed containers to demonstrate
 * startingRuns, inFlightTerminations, and isReconciling under periodic reconcile ticks.
 */
class DelayingFakeDockerClient extends DockerClient {
  public delayMs: number;
  public removedContainers: string[] = [];
  public removedNetworks: string[] = [];
  public activeContainers = new Map<string, DockerContainerSummary>();
  public listContainersCallCount = 0;
  public listContainersDelayMs = 0;
  public stopAndRemoveDelayMs = 0;
  public onContainerCreated?: (containerName: string) => Promise<void>;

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
    const containerName = `bond-app-${options.runId}`;
    const info = {
      containerId: `ctr-${options.runId}`,
      containerName,
      networkName: options.network || `bond-net-${options.runId}`,
    };
    this.activeContainers.set(containerName, {
      id: info.containerId,
      name: containerName,
      status: 'Up 1 second',
      runId: options.runId,
      instanceId: options.instanceId,
    });
    if (this.onContainerCreated) {
      await this.onContainerCreated(containerName);
    }
    return info;
  }

  override async waitForHealthy(): Promise<boolean> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return true;
  }

  override async listManagedContainers(): Promise<DockerContainerSummary[]> {
    this.listContainersCallCount++;
    if (this.listContainersDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.listContainersDelayMs));
    }
    return Array.from(this.activeContainers.values());
  }

  override async listManagedNetworks() {
    return [];
  }

  override async stopAndRemoveContainer(containerName: string) {
    const delay = this.stopAndRemoveDelayMs > 0 ? this.stopAndRemoveDelayMs : this.delayMs;
    await new Promise((r) => setTimeout(r, delay));
    this.removedContainers.push(containerName);
    this.activeContainers.delete(containerName);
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
    return { State: { Running: true }, Created: new Date(Date.now() - 120_000).toISOString() };
  }
}

describe('Orchestrator Concurrency & Periodic Reconcile Race Guards (Criterion 1 & Criterion 2: H-A, L2)', () => {
  it('demonstrates startingRuns, inFlightTerminations, and isReconciling with delaying fake Docker listing containers', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-ha-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);

    const fakeDocker = new DelayingFakeDockerClient(40);
    // Periodic reconcile interval set to 15ms: will fire repeatedly during start and cancel
    const config = loadConfig({
      dataDir: tempDir,
      dbPath: ':memory:',
      reconcileIntervalMs: 15,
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

    // 1. Demonstrate isReconciling guard: concurrent reconcile returns immediately
    fakeDocker.listContainersDelayMs = 60;
    const callsBefore = fakeDocker.listContainersCallCount;
    const reconcileP1 = orchestrator.reconcile({ boot: false });
    assert.strictEqual(orchestrator.isReconcilingInProgress, true, 'isReconciling must be true while reconcile is in progress');
    const reconcileP2 = await orchestrator.reconcile({ boot: false });
    // Second reconcile must return empty early without duplicate execution or calling listManagedContainers
    assert.strictEqual(fakeDocker.listContainersCallCount, callsBefore + 1, 'Concurrent reconcile must skip listManagedContainers');
    assert.deepStrictEqual(reconcileP2, { orphanedContainersRemoved: [], orphanedNetworksRemoved: [], runsMarkedFailed: [], runsMarkedReboot: [] });
    await reconcileP1;
    fakeDocker.listContainersDelayMs = 0;
    assert.strictEqual(orchestrator.isReconcilingInProgress, false, 'isReconciling must reset to false after reconcile finishes');

    // 2. Demonstrate startingRuns guard: while starting, containers are listed by Docker but startingRuns protects them
    const ticket = ticketRepo.create({
      id: 'ticket-ha-1',
      title: 'H-A Concurrency Ticket 1',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    const containerName = `bond-app-${run.id}`;
    let hookRan = false;
    fakeDocker.onContainerCreated = async (createdName) => {
      hookRan = true;
      // Container exists in Docker, but run.container_name is not yet recorded in the database
      assert.strictEqual(runRepo.get(run.id)?.container_name, undefined, 'container_name not in DB yet');
      // Trigger boot reconcile while run is in startingRuns.
      // Without startingRuns guard, boot reconcile sees an active Docker container not in activeContainerNames (from DB)
      // and calls stopAndRemoveContainer on it.
      await orchestrator.reconcile({ boot: true });
      assert.strictEqual(
        fakeDocker.removedContainers.includes(createdName),
        false,
        'startingRuns guard must prevent reconcile({ boot: true }) from removing container of in-flight start'
      );
    };

    fakeDocker.delayMs = 60;
    const startPromise = orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(orchestrator.startingRunsCount, 1, 'startingRuns must contain the starting run id');

    const started = await startPromise;
    assert.ok(hookRan, 'onContainerCreated hook must have run during startup');
    assert.strictEqual(orchestrator.startingRunsCount, 0, 'startingRuns must be cleared after start completes');
    assert.strictEqual(started.state, 'running', 'Run state must be running');
    assert.strictEqual(started.failure_reason, undefined, 'Run must have no failure reason');
    assert.ok(fakeDocker.activeContainers.has(containerName), 'Docker lists the active container');
    fakeDocker.onContainerCreated = undefined;

    // 3. Demonstrate inFlightTerminations guard: while terminating, inFlightTerminations protects from duplicate teardowns
    fakeDocker.delayMs = 40;
    fakeDocker.stopAndRemoveDelayMs = 60;
    const cancelPromise = orchestrator.cancelRun(run.id, 'cancelled');
    assert.strictEqual(orchestrator.inFlightTerminationsCount, 1, 'inFlightTerminations must track the terminating run');

    // Concurrent cancelRun during termination waits for in-flight termination and returns settled run without calling teardown again
    const concurrentCancelPromise = orchestrator.cancelRun(run.id, 'cancelled');

    const [{ run: cancelledRun }, { run: concurrentCancelledRun }] = await Promise.all([cancelPromise, concurrentCancelPromise]);
    assert.strictEqual(orchestrator.inFlightTerminationsCount, 0, 'inFlightTerminations must be cleared after termination');
    assert.strictEqual(cancelledRun.state, 'failed');
    assert.strictEqual(cancelledRun.failure_reason, 'cancelled');
    assert.strictEqual(concurrentCancelledRun.state, 'failed');
    assert.strictEqual(concurrentCancelledRun.failure_reason, 'cancelled');

    // Without inFlightTerminations guard, both cancelRun calls would call teardownRunResources and call stopAndRemoveContainer twice
    const stopCount = fakeDocker.removedContainers.filter((c) => c === containerName).length;
    assert.strictEqual(stopCount, 1, 'inFlightTerminations guard must prevent duplicate stopAndRemoveContainer calls');

    await orchestrator.stop();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('L2: a run start that fails during a concurrent cancel with slow teardown terminates cancelled', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-l2-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);

    // Fake Docker where container startup takes 60ms and then throws (e.g. Docker error or cancelled mid-start)
    // AND stopAndRemoveContainer is slow (takes 120ms)
    const fakeDocker = new DelayingFakeDockerClient(50);
    fakeDocker.stopAndRemoveDelayMs = 120;
    fakeDocker.createAndStartContainer = async (options: ContainerStartOptions) => {
      await new Promise((r) => setTimeout(r, 60));
      throw new Error('docker: daemon killed container creation');
    };

    const orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      fakeDocker,
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0 }),
      undefined,
      new FakeHcClient()
    );

    await orchestrator.start();

    const ticket = ticketRepo.create({
      id: 'ticket-l2-cancel',
      title: 'L2 Cancel Ticket',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    // Launch startRun and cancelRun concurrently during the start window
    const startP = orchestrator.startRunForTest(run.id, { skipClone: true }).catch((err) => err);
    // Cancel is requested while startRun is in flight (t=20ms)
    await new Promise((r) => setTimeout(r, 20));
    const cancelP = orchestrator.cancelRun(run.id, 'cancelled');

    await Promise.all([startP, cancelP]);

    // L2 assertion: failure_reason must be 'cancelled', not 'container_error'
    const finalRun = runRepo.get(run.id)!;
    assert.strictEqual(finalRun.state, 'failed');
    assert.strictEqual(finalRun.failure_reason, 'cancelled', 'A startup that fails during a cancel must end up cancelled');

    await orchestrator.stop();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('M-1: cancelRun does not leak cancellationRequested entries for runs already terminal', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-leak-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);

    const fakeDocker = new DelayingFakeDockerClient(10);
    const orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      fakeDocker,
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0 }),
      undefined,
      new FakeHcClient()
    );

    await orchestrator.start();

    const ticket = ticketRepo.create({
      id: 'ticket-leak-test',
      title: 'Leak Test Ticket',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, { state: 'failed', failure_reason: 'validation_error' });

    // Cancel a run that is already failed
    await orchestrator.cancelRun(run.id, 'cancelled');

    // cancellationRequested must NOT contain run.id
    assert.strictEqual(
      (orchestrator as any).cancellationRequested.has(run.id),
      false,
      'cancellationRequested must not leak entries on terminal runs'
    );

    await orchestrator.stop();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
