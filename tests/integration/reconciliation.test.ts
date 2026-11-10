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
import { generateEphemeralSSHKey, saveEphemeralSSHKeyFile } from '../../src/runner/ssh-keys.ts';
import { loadConfig } from '../../src/config.ts';

describe('Integration: Reconciliation on Restart (Criterion 6, H3, M6, M9, D15, N3)', () => {
  let dockerClient: DockerClient;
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
  });

  after(async () => {
    for (const c of cleanupContainers) {
      await dockerClient.stopAndRemoveContainer(c);
    }
    for (const n of cleanupNetworks) {
      await dockerClient.removeNetwork(n);
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('purges orphaned resources, preserves active/blocked runs, leaves foreign instances untouched, rotates missing keys, and purges exited ghost containers', async () => {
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
    const activeSSH = saveEphemeralSSHKeyFile(activeRun.id, config.sshKeysDir);
    const activeContainer = await dockerClient.createAndStartContainer({
      runId: activeRun.id,
      ticketId: activeTicket.id,
      instanceId,
      image: config.runnerImage,
      network: activeNet,
      publicKey: activeSSH.publicKey,
    });
    cleanupContainers.push(activeContainer.containerName);
    await dockerClient.waitForHealthy(activeContainer.containerName);

    // Delete the active keyfile to test D15 key rotation on restart!
    fs.unlinkSync(activeSSH.privateKeyPath);
    assert.strictEqual(fs.existsSync(activeSSH.privateKeyPath), false, 'Keyfile deleted to test rotation');

    runRepo.update(activeRun.id, {
      state: 'running',
      container_id: activeContainer.containerId,
      container_name: activeContainer.containerName,
      private_key_path: activeSSH.privateKeyPath,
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
    const blockedSSH = saveEphemeralSSHKeyFile(blockedRun.id, config.sshKeysDir);
    const blockedContainer = await dockerClient.createAndStartContainer({
      runId: blockedRun.id,
      ticketId: blockedTicket.id,
      instanceId,
      image: config.runnerImage,
      network: blockedNet,
      publicKey: blockedSSH.publicKey,
    });
    cleanupContainers.push(blockedContainer.containerName);
    await dockerClient.waitForHealthy(blockedContainer.containerName);

    runRepo.update(blockedRun.id, {
      state: 'blocked',
      container_id: blockedContainer.containerId,
      container_name: blockedContainer.containerName,
      private_key_path: blockedSSH.privateKeyPath,
      started_at: new Date().toISOString(),
    });

    // 3. H3 negative control: Container belonging to a foreign instance (other-instance)
    const foreignRunId = `foreign-${Date.now()}`;
    const foreignNet = await dockerClient.createNetwork(foreignRunId, foreignInstanceId);
    cleanupNetworks.push(foreignNet);
    const foreignSSH = generateEphemeralSSHKey(foreignRunId);
    const foreignContainer = await dockerClient.createAndStartContainer({
      runId: foreignRunId,
      ticketId: 'foreign-ticket',
      instanceId: foreignInstanceId,
      image: config.runnerImage,
      network: foreignNet,
      publicKey: foreignSSH.publicKey,
    });
    cleanupContainers.push(foreignContainer.containerName);
    await dockerClient.waitForHealthy(foreignContainer.containerName);

    // 4. M6: Exited container of a ghost run
    const exitedGhostRunId = `exited-ghost-${Date.now()}`;
    const exitedGhostNet = await dockerClient.createNetwork(exitedGhostRunId, instanceId);
    cleanupNetworks.push(exitedGhostNet);
    const exitedGhostSSH = generateEphemeralSSHKey(exitedGhostRunId);
    const exitedGhostContainer = await dockerClient.createAndStartContainer({
      runId: exitedGhostRunId,
      ticketId: 'exited-ghost-ticket',
      instanceId,
      image: config.runnerImage,
      network: exitedGhostNet,
      publicKey: exitedGhostSSH.publicKey,
    });
    cleanupContainers.push(exitedGhostContainer.containerName);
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
      started_at: new Date().toISOString(),
    });

    // 5. Negative case: Orphaned container directly in Docker (no active run in DB)
    const orphanRunId = `orphan-${Date.now()}`;
    const orphanNetName = await dockerClient.createNetwork(orphanRunId, instanceId);
    cleanupNetworks.push(orphanNetName);
    const sshKey = generateEphemeralSSHKey(orphanRunId);
    const orphanContainer = await dockerClient.createAndStartContainer({
      runId: orphanRunId,
      ticketId: 'orphan-ticket',
      instanceId,
      image: config.runnerImage,
      network: orphanNetName,
      publicKey: sshKey.publicKey,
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
    const pendingSSH = generateEphemeralSSHKey(pendingRunId);
    const pendingContainer = await dockerClient.createAndStartContainer({
      runId: pendingRunId,
      ticketId: pendingCleanupTicket.id,
      instanceId,
      image: config.runnerImage,
      network: pendingNet,
      publicKey: pendingSSH.publicKey,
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
      config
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

    // D15 KEY ROTATION VERIFICATION:
    // Verify that keyfile was regenerated on disk and authorized_keys updated
    assert.ok(
      fs.existsSync(activeSSH.privateKeyPath),
      'Active run keyfile must be regenerated on disk (D15)'
    );
    const statKey = fs.statSync(activeSSH.privateKeyPath);
    assert.strictEqual(statKey.mode & 0o777, 0o600, 'Rotated keyfile must be 0600 mode');

    // Check authorized_keys inside container
    const catAuthKeys = await dockerClient.exec(activeContainer.containerName, [
      'cat',
      '/home/runner/.ssh/authorized_keys',
    ]);
    const pubKeyOnDisk = fs.readFileSync(`${activeSSH.privateKeyPath}.pub`, 'utf-8').trim();
    assert.ok(
      catAuthKeys.stdout.includes(pubKeyOnDisk),
      'Container authorized_keys must include rotated public key (D15)'
    );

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
});
