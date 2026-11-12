import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';

const execFileAsync = promisify(execFile);
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { HcClient, machineNameForRun } from '../../src/runner/hc-client.ts';
import { useHcSandbox, sandboxMachines, type HcSandbox } from '../helpers/hc-sandbox.ts';
import { loadConfig } from '../../src/config.ts';

const sandbox: HcSandbox = useHcSandbox();

describe('Integration: Reconciliation on Restart (Criterion 6, H3, M6, M9, N3, P3 hc machines)', () => {
  let dockerClient: DockerClient;
  let hcClient: HcClient;
  const instanceId = `test-rec-${Date.now()}`;
  const foreignInstanceId = `other-instance-${Date.now()}`;
  let tempDir: string;
  let config: ReturnType<typeof loadConfig>;
  const cleanupContainers: string[] = [];
  const cleanupNetworks: string[] = [];

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-rec-'));
    config = loadConfig({
      dataDir: tempDir,
      dbPath: ':memory:',
      instanceId,
    });
    dockerClient = new DockerClient();
    hcClient = new HcClient();
  });

  after(async () => {
    for (const c of cleanupContainers) {
      await dockerClient.stopAndRemoveContainer(c);
    }
    for (const n of cleanupNetworks) {
      await dockerClient.removeNetwork(n);
    }
    for (const m of await sandboxMachines(sandbox).catch(() => [] as string[])) {
      await hcClient.removeMachine(m);
    }
    await sandbox.cleanup();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('purges orphaned resources, preserves active/blocked runs, leaves foreign instances untouched, keeps live runs hc machines, and purges exited ghost containers and their hc machines', async () => {
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);

    // 1. Positive case: A legitimate active run with a healthy live container (M9)
    const activeTicket = ticketRepo.create({
      id: 'active-ticket-rec',
      title: 'Active run to preserve',
      repo_url: 'https://github.com/org/repo.git',
    });
    const activeRun = runRepo.create(activeTicket.id, 'active-run-rec');
    const activeNet = await dockerClient.createNetwork(activeRun.id, instanceId);
    cleanupNetworks.push(activeNet);
    const activeContainer = await dockerClient.createAndStartContainer({
      runId: activeRun.id,
      ticketId: activeTicket.id,
      instanceId,
      image: config.runnerImage,
      network: activeNet,
    });
    cleanupContainers.push(activeContainer.containerName);
    await dockerClient.waitForHealthy(activeContainer.containerName);

    // P3: the live run's container is registered as an hc machine (docker exec, no SSH).
    const activeMachine = 'bond-active-run-rec';
    await hcClient.addMachine(activeMachine, activeContainer.containerName);

    runRepo.update(activeRun.id, {
      state: 'running',
      container_id: activeContainer.containerId,
      container_name: activeContainer.containerName,
      hc_machine: activeMachine,
      started_at: new Date().toISOString(),
    });

    // 2. Positive case: A blocked run with a live container (H4)
    const blockedTicket = ticketRepo.create({
      id: 'blocked-ticket-rec',
      title: 'Blocked run to preserve',
      repo_url: 'https://github.com/org/repo.git',
    });
    const blockedRun = runRepo.create(blockedTicket.id, 'blocked-run-rec');
    const blockedNet = await dockerClient.createNetwork(blockedRun.id, instanceId);
    cleanupNetworks.push(blockedNet);
    const blockedContainer = await dockerClient.createAndStartContainer({
      runId: blockedRun.id,
      ticketId: blockedTicket.id,
      instanceId,
      image: config.runnerImage,
      network: blockedNet,
    });
    cleanupContainers.push(blockedContainer.containerName);
    await dockerClient.waitForHealthy(blockedContainer.containerName);

    runRepo.update(blockedRun.id, {
      state: 'blocked',
      container_id: blockedContainer.containerId,
      container_name: blockedContainer.containerName,
      started_at: new Date().toISOString(),
    });

    // 3. H3 negative control: Container belonging to a foreign instance (other-instance)
    const foreignRunId = `foreign-${Date.now()}`;
    const foreignNet = await dockerClient.createNetwork(foreignRunId, foreignInstanceId);
    cleanupNetworks.push(foreignNet);
    const foreignContainer = await dockerClient.createAndStartContainer({
      runId: foreignRunId,
      ticketId: 'foreign-ticket',
      instanceId: foreignInstanceId,
      image: config.runnerImage,
      network: foreignNet,
    });
    cleanupContainers.push(foreignContainer.containerName);
    await dockerClient.waitForHealthy(foreignContainer.containerName);

    // 4. M6: Exited container of a ghost run
    const exitedGhostRunId = `exited-ghost-${Date.now()}`;
    const exitedGhostNet = await dockerClient.createNetwork(exitedGhostRunId, instanceId);
    cleanupNetworks.push(exitedGhostNet);
    const exitedGhostContainer = await dockerClient.createAndStartContainer({
      runId: exitedGhostRunId,
      ticketId: 'exited-ghost-ticket',
      instanceId,
      image: config.runnerImage,
      network: exitedGhostNet,
    });
    cleanupContainers.push(exitedGhostContainer.containerName);
    await dockerClient.waitForHealthy(exitedGhostContainer.containerName);
    const exitedGhostMachine = `bond-${exitedGhostRunId}`;
    await hcClient.addMachine(exitedGhostMachine, exitedGhostContainer.containerName);
    // Stop container so it is in exited state
    await execFileAsync('docker', ['stop', exitedGhostContainer.containerName]);
    const insp = await dockerClient.inspectContainer(exitedGhostContainer.containerName);
    const stateObj = insp?.State as { Running?: boolean } | undefined;
    assert.strictEqual(stateObj?.Running, false, 'exitedGhostContainer should be stopped/exited');

    const ghostTicket = ticketRepo.create({
      id: 'exited-ghost-ticket',
      title: 'Exited ghost run',
      repo_url: 'https://github.com/org/repo.git',
    });
    const exitedGhostRun = runRepo.create(ghostTicket.id, exitedGhostRunId);
    runRepo.update(exitedGhostRun.id, {
      state: 'running',
      container_name: exitedGhostContainer.containerName,
      hc_machine: exitedGhostMachine,
      started_at: new Date().toISOString(),
    });

    // 5. Negative case: Orphaned container directly in Docker (no active run in DB)
    const orphanRunId = `orphan-${Date.now()}`;
    const orphanNetName = await dockerClient.createNetwork(orphanRunId, instanceId);
    cleanupNetworks.push(orphanNetName);
    const orphanContainer = await dockerClient.createAndStartContainer({
      runId: orphanRunId,
      ticketId: 'orphan-ticket',
      instanceId,
      image: config.runnerImage,
      network: orphanNetName,
    });
    cleanupContainers.push(orphanContainer.containerName);

    // 6. Negative case: Standalone orphaned network without container
    const standaloneOrphanNetId = `orphan-net-only-${Date.now()}`;
    const standaloneOrphanNet = await dockerClient.createNetwork(standaloneOrphanNetId, instanceId);
    cleanupNetworks.push(standaloneOrphanNet);

    // 7. Negative case: Ghost run in DB marked 'running', but container does NOT exist at all
    const ghostTicketNoCont = ticketRepo.create({
      id: 'ghost-ticket-no-cont',
      title: 'Ghost run test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const ghostRun = runRepo.create(ghostTicketNoCont.id, 'ghost-run-1');
    runRepo.update(ghostRun.id, {
      state: 'running',
      container_name: 'non-existent-container-xyz',
      started_at: new Date().toISOString(),
    });

    // 8. M3/N3: Run with cleanup_pending === true and an orphaned container/network
    const pendingCleanupTicket = ticketRepo.create({
      id: 'cleanup-pending-ticket',
      title: 'Cleanup pending run',
      repo_url: 'https://github.com/org/repo.git',
    });
    const pendingRunId = `cleanup-pending-${Date.now()}`;
    const pendingNet = await dockerClient.createNetwork(pendingRunId, instanceId);
    cleanupNetworks.push(pendingNet);
    const pendingContainer = await dockerClient.createAndStartContainer({
      runId: pendingRunId,
      ticketId: pendingCleanupTicket.id,
      instanceId,
      image: config.runnerImage,
      network: pendingNet,
    });
    cleanupContainers.push(pendingContainer.containerName);
    const pendingRun = runRepo.create(pendingCleanupTicket.id, pendingRunId);
    runRepo.update(pendingRun.id, {
      state: 'failed',
      container_name: pendingContainer.containerName,
      cleanup_pending: true,
      failure_reason: 'test_failure',
    });

    // 9. Start a new orchestrator instance (simulating restart) and reconcile
    const restartedOrchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      dockerClient,
      config,
      undefined,
      hcClient
    );

    const { orphanedContainersRemoved, orphanedNetworksRemoved, runsMarkedFailed } =
      await restartedOrchestrator.reconcile();

    // Verify orphaned container was detected and purged
    assert.ok(
      orphanedContainersRemoved.includes(orphanContainer.containerName),
      `Expected ${orphanContainer.containerName} to be in purged orphans`
    );
    const inspectOrphan = await dockerClient.inspectContainer(orphanContainer.containerName);
    assert.strictEqual(inspectOrphan, null, 'Orphaned container must be removed');

    // M6: Verify exited ghost container was purged
    assert.ok(
      orphanedContainersRemoved.includes(exitedGhostContainer.containerName),
      `Expected exited ghost container ${exitedGhostContainer.containerName} to be purged`
    );
    const inspectExitedGhost = await dockerClient.inspectContainer(exitedGhostContainer.containerName);
    assert.strictEqual(inspectExitedGhost, null, 'Exited ghost container must be removed');

    // Verify orphaned networks were purged
    assert.ok(
      orphanedNetworksRemoved.includes(standaloneOrphanNet),
      `Expected standalone orphan network ${standaloneOrphanNet} to be purged`
    );

    // Verify ghost runs in DB were reconciled to 'failed'
    assert.ok(
      runsMarkedFailed.includes(ghostRun.id),
      `Expected ${ghostRun.id} to be marked failed`
    );
    const updatedGhostRun = runRepo.get(ghostRun.id)!;
    assert.strictEqual(updatedGhostRun.state, 'failed');
    assert.strictEqual(updatedGhostRun.failure_reason, 'orphaned_on_restart');

    assert.ok(
      runsMarkedFailed.includes(exitedGhostRun.id),
      `Expected exited ghost run ${exitedGhostRun.id} to be marked failed`
    );
    const updatedExitedGhostRun = runRepo.get(exitedGhostRun.id)!;
    assert.strictEqual(updatedExitedGhostRun.state, 'failed');
    assert.strictEqual(updatedExitedGhostRun.failure_reason, 'orphaned_on_restart');

    // M9 POSITIVE CHECKS: Active and Blocked runs must be completely preserved!
    assert.strictEqual(
      orphanedContainersRemoved.includes(activeContainer.containerName),
      false,
      'Active run container must NOT be removed'
    );
    assert.strictEqual(
      runsMarkedFailed.includes(activeRun.id),
      false,
      'Active run must NOT be marked failed'
    );
    const preservedActiveRun = runRepo.get(activeRun.id)!;
    assert.strictEqual(preservedActiveRun.state, 'running', 'Active run state must remain running');
    const inspectActive = await dockerClient.inspectContainer(activeContainer.containerName);
    assert.ok(inspectActive, 'Active container must still exist in Docker');

    // P3: the live run keeps its hc machine; the exited ghost run's machine is forgotten.
    const machinesAfter = await sandboxMachines(sandbox);
    assert.ok(machinesAfter.includes(activeMachine), 'Active run hc machine must be kept');
    assert.strictEqual(
      machinesAfter.includes(exitedGhostMachine),
      false,
      'Exited ghost run hc machine must be removed (negative)'
    );
    assert.strictEqual(runRepo.get(exitedGhostRun.id)!.hc_machine, undefined);

    // Check blocked run preserved
    assert.strictEqual(
      orphanedContainersRemoved.includes(blockedContainer.containerName),
      false,
      'Blocked run container must NOT be removed (H4)'
    );
    assert.strictEqual(
      runsMarkedFailed.includes(blockedRun.id),
      false,
      'Blocked run must NOT be marked failed'
    );
    const preservedBlockedRun = runRepo.get(blockedRun.id)!;
    assert.strictEqual(preservedBlockedRun.state, 'blocked', 'Blocked run state must remain blocked');
    const inspectBlocked = await dockerClient.inspectContainer(blockedContainer.containerName);
    assert.ok(inspectBlocked, 'Blocked container must still exist in Docker');

    // H3 NEGATIVE CONTROL: Container from foreign instance must NOT be touched!
    const inspectForeign = await dockerClient.inspectContainer(foreignContainer.containerName);
    assert.ok(inspectForeign, 'Foreign instance container must NOT be removed by reconcile (H3)');
    assert.strictEqual(
      orphanedContainersRemoved.includes(foreignContainer.containerName),
      false,
      'Foreign instance container must not appear in removed list'
    );

    // M3/N3: Verify cleanup_pending run was retried and cleaned up
    const updatedPendingRun = runRepo.get(pendingRun.id)!;
    assert.strictEqual(
      updatedPendingRun.cleanup_pending,
      false,
      'cleanup_pending should be false after retry (N3, M3)'
    );
    const inspectPendingCont = await dockerClient.inspectContainer(pendingContainer.containerName);
    assert.strictEqual(inspectPendingCont, null, 'cleanup_pending container must be removed');

    await restartedOrchestrator.stop();
  });

  it('two orchestrator instances on the same hc session leave each other\'s machines and containers untouched', async () => {
    const inst1 = `inst-1-${Date.now()}`;
    const inst2 = `inst-2-${Date.now()}`;
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-inst1-'));
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-inst2-'));
    const cfg1 = loadConfig({ dataDir: dir1, dbPath: ':memory:', instanceId: inst1 });
    const cfg2 = loadConfig({ dataDir: dir2, dbPath: ':memory:', instanceId: inst2 });

    const db1 = initDatabase(':memory:');
    const db2 = initDatabase(':memory:');
    const tickets1 = new TicketRepository(db1);
    const tickets2 = new TicketRepository(db2);
    const runs1 = new RunRepository(db1);
    const runs2 = new RunRepository(db2);
    const events1 = new EventRepository(db1);
    const events2 = new EventRepository(db2);
    const settings1 = new SettingsRepository(db1);
    const settings2 = new SettingsRepository(db2);
    const bus1 = new EventBus(events1);
    const bus2 = new EventBus(events2);

    const orch1 = new Orchestrator(
      tickets1,
      runs1,
      settings1,
      bus1,
      dockerClient,
      cfg1,
      undefined,
      hcClient
    );
    const orch2 = new Orchestrator(
      tickets2,
      runs2,
      settings2,
      bus2,
      dockerClient,
      cfg2,
      undefined,
      hcClient
    );

    try {
      // 1. Instance 1 creates a run in 'waiting' state with container and machine
      const t1 = tickets1.create({ title: 'ticket-inst1', repo_url: 'https://github.com/org/repo.git' });
      const r1 = orch1.createRun(t1.id);
      const net1 = await dockerClient.createNetwork(r1.id, inst1);
      cleanupNetworks.push(net1);
      const ctr1 = await dockerClient.createAndStartContainer({
        runId: r1.id,
        ticketId: t1.id,
        instanceId: inst1,
        image: cfg1.runnerImage,
        network: net1,
      });
      cleanupContainers.push(ctr1.containerName);
      await dockerClient.waitForHealthy(ctr1.containerName);
      const mach1 = machineNameForRun(r1.id);
      await hcClient.addMachine(mach1, ctr1.containerName);
      runs1.update(r1.id, {
        state: 'waiting',
        container_id: ctr1.containerId,
        container_name: ctr1.containerName,
        hc_machine: mach1,
        started_at: new Date().toISOString(),
      });

      // 2. Instance 2 creates a run in 'running' state with container and machine
      const t2 = tickets2.create({ title: 'ticket-inst2', repo_url: 'https://github.com/org/repo.git' });
      const r2 = orch2.createRun(t2.id);
      const net2 = await dockerClient.createNetwork(r2.id, inst2);
      cleanupNetworks.push(net2);
      const ctr2 = await dockerClient.createAndStartContainer({
        runId: r2.id,
        ticketId: t2.id,
        instanceId: inst2,
        image: cfg2.runnerImage,
        network: net2,
      });
      cleanupContainers.push(ctr2.containerName);
      await dockerClient.waitForHealthy(ctr2.containerName);
      const mach2 = machineNameForRun(r2.id);
      await hcClient.addMachine(mach2, ctr2.containerName);
      runs2.update(r2.id, {
        state: 'running',
        container_id: ctr2.containerId,
        container_name: ctr2.containerName,
        hc_machine: mach2,
        started_at: new Date().toISOString(),
      });

      // Verify both machines are present initially
      const initialMachines = await sandboxMachines(sandbox);
      assert.ok(initialMachines.includes(mach1), 'mach1 should be registered in hc');
      assert.ok(initialMachines.includes(mach2), 'mach2 should be registered in hc');

      // 3. Instance 1 executes reconcile (boot and periodic)
      await orch1.reconcile({ boot: true });
      await orch1.reconcile({ boot: false });

      // Assert instance 2's container and machine are untouched
      const machinesAfterOrch1 = await sandboxMachines(sandbox);
      assert.ok(machinesAfterOrch1.includes(mach1), 'mach1 should still be present');
      assert.ok(machinesAfterOrch1.includes(mach2), 'mach2 should still be present after orch1 reconcile');
      const insp2 = await dockerClient.inspectContainer(ctr2.containerName);
      assert.ok(insp2 && (insp2.State as { Running?: boolean })?.Running, 'ctr2 must still be running');

      // 4. Instance 2 executes reconcile (boot and periodic)
      await orch2.reconcile({ boot: true });
      await orch2.reconcile({ boot: false });

      // Assert instance 1's container and machine are untouched
      const machinesAfterOrch2 = await sandboxMachines(sandbox);
      assert.ok(machinesAfterOrch2.includes(mach1), 'mach1 should still be present after orch2 reconcile');
      assert.ok(machinesAfterOrch2.includes(mach2), 'mach2 should still be present');
      const insp1 = await dockerClient.inspectContainer(ctr1.containerName);
      assert.ok(insp1 && (insp1.State as { Running?: boolean })?.Running, 'ctr1 must still be running');

      // 5. Cancel run 1 and teardown in instance 1
      runs1.update(r1.id, { state: 'failed' });
      await orch1.reconcile({ boot: false });

      // mach1 is swept as terminal orphan of instance 1, but mach2 and ctr2 MUST REMAIN
      const machinesAfterSweep1 = await sandboxMachines(sandbox);
      assert.strictEqual(machinesAfterSweep1.includes(mach1), false, 'mach1 should be swept when failed');
      assert.ok(machinesAfterSweep1.includes(mach2), 'mach2 must still exist and never be swept by instance 1');
      const insp2After = await dockerClient.inspectContainer(ctr2.containerName);
      assert.ok(insp2After && (insp2After.State as { Running?: boolean })?.Running, 'ctr2 must still be running');
    } finally {
      await orch1.stop();
      await orch2.stop();
      try { fs.rmSync(dir1, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dir2, { recursive: true, force: true }); } catch {}
    }
  });
});
