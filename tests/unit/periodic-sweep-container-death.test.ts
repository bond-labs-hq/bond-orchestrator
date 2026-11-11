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
 * N-1 (P1 debt): a run whose container dies while the orchestrator is running
 * (e.g. OOM kill) must be terminated as failed/container_error by the periodic
 * sweep after two consecutive sweeps with the container not Up, through the
 * existing terminateRun path.
 */
class ControllableFakeDockerClient extends DockerClient {
  public runId: string;
  public containerStatus = 'Up 5 seconds';
  public removedContainers: string[] = [];
  public removedNetworks: string[] = [];

  constructor(runId: string) {
    super();
    this.runId = runId;
  }

  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }

  override async createAndStartContainer(options: ContainerStartOptions) {
    return {
      containerId: `ctr-${options.runId}`,
      containerName: `bond-app-${options.runId}`,
      networkName: options.network || `bond-net-${options.runId}`,
    };
  }

  override async waitForHealthy(): Promise<boolean> {
    return true;
  }

  override async listManagedContainers() {
    // Reports the container only while it has not been torn down.
    if (this.removedContainers.includes(`bond-app-${this.runId}`)) return [];
    return [
      {
        id: `ctr-${this.runId}`,
        name: `bond-app-${this.runId}`,
        status: this.containerStatus,
        runId: this.runId,
      },
    ];
  }

  override async listManagedNetworks() {
    return [];
  }

  override async stopAndRemoveContainer(containerName: string, networkName?: string) {
    this.removedContainers.push(containerName);
    if (networkName) this.removedNetworks.push(networkName);
    return 5;
  }

  override async removeNetwork(networkName: string) {
    this.removedNetworks.push(networkName);
  }

  override async exec() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async injectStdin() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

function makeSetup(tempDir: string, ticketId: string) {
  const db = initDatabase(':memory:');
  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const eventRepo = new EventRepository(db);
  const eventBus = new EventBus(eventRepo);
  // reconcileIntervalMs: 0 -> no background timer; sweeps are triggered manually.
  const config = loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0 });

  const ticket = ticketRepo.create({
    id: ticketId,
    title: `N-1 ticket ${ticketId}`,
    repo_url: 'https://github.com/org/repo.git',
  });
  const run = runRepo.create(ticket.id);

  const fakeDocker = new ControllableFakeDockerClient(run.id);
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
  return { ticketRepo, runRepo, eventRepo, fakeDocker, orchestrator, ticket, run };
}

describe('Periodic sweep detects dead containers (N-1)', () => {
  it('terminates a running run as failed/container_error after two sweeps with the container not Up', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-n1-'));
    try {
      const { ticketRepo, runRepo, eventRepo, fakeDocker, orchestrator, ticket, run } =
        makeSetup(tempDir, 'ticket-n1');

      const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
      assert.strictEqual(started.state, 'running');

      // Container dies (e.g. OOM kill): Docker still lists it as Exited.
      fakeDocker.containerStatus = 'Exited (137) 3 seconds ago';

      // Sweep 1: first strike, run must remain running (two consecutive sweeps required).
      await orchestrator.reconcile({ boot: false });
      assert.strictEqual(runRepo.get(run.id)!.state, 'running', 'run must survive the first sweep');

      // Sweep 2: second consecutive sweep not Up -> failed with container_error.
      await orchestrator.reconcile({ boot: false });
      const dead = runRepo.get(run.id)!;
      assert.strictEqual(dead.state, 'failed');
      assert.strictEqual(dead.failure_reason, 'container_error');

      // Terminated through the shared teardown path: container removed, ticket updated, event published.
      assert.ok(
        fakeDocker.removedContainers.includes(`bond-app-${run.id}`),
        'container must be torn down via terminateRun'
      );
      assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'failed');

      const stateEvents = eventRepo
        .list({ runId: run.id })
        .filter((e) => e.type === 'run.state_changed')
        .map((e) => e.payload as Record<string, unknown>);
      const last = stateEvents[stateEvents.length - 1];
      assert.strictEqual(last?.new_state, 'failed');
      assert.strictEqual(last?.reason, 'container_error');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not terminate a run whose container is Up (positive control)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-n1b-'));
    try {
      const { runRepo, fakeDocker, orchestrator, run } = makeSetup(tempDir, 'ticket-n1b');
      await orchestrator.startRunForTest(run.id, { skipClone: true });
      assert.strictEqual(fakeDocker.containerStatus, 'Up 5 seconds');

      // Container stays Up: sweeps must not touch the run.
      await orchestrator.reconcile({ boot: false });
      await orchestrator.reconcile({ boot: false });
      await orchestrator.reconcile({ boot: false });
      assert.strictEqual(runRepo.get(run.id)!.state, 'running');
      assert.strictEqual(runRepo.get(run.id)!.failure_reason, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resets strikes when the container is Up again between sweeps', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-n1c-'));
    try {
      const { runRepo, fakeDocker, orchestrator, run } = makeSetup(tempDir, 'ticket-n1c');
      await orchestrator.startRunForTest(run.id, { skipClone: true });

      fakeDocker.containerStatus = 'Exited (137) 1 second ago';
      await orchestrator.reconcile({ boot: false }); // strike 1
      fakeDocker.containerStatus = 'Up 2 seconds';
      await orchestrator.reconcile({ boot: false }); // strike cleared
      fakeDocker.containerStatus = 'Exited (137) 1 second ago';
      await orchestrator.reconcile({ boot: false }); // strike 1 again, not 2
      assert.strictEqual(
        runRepo.get(run.id)!.state,
        'running',
        'non-consecutive strikes must not terminate'
      );

      await orchestrator.reconcile({ boot: false }); // strike 2 -> terminate
      assert.strictEqual(runRepo.get(run.id)!.state, 'failed');
      assert.strictEqual(runRepo.get(run.id)!.failure_reason, 'container_error');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
