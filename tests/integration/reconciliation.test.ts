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
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';
import { loadConfig } from '../../src/config.ts';

describe('Integration: Reconciliation on Restart (Criterion 6, H3, M9)', () => {
  let dockerClient: DockerClient;
  const instanceId = `test-rec-${Date.now()}`;
  const config = loadConfig({ dbPath: ':memory:', instanceId });
  const cleanupContainers: string[] = [];
  const cleanupNetworks: string[] = [];

  before(async () => {
    dockerClient = new DockerClient();
  });

  after(async () => {
    for (const c of cleanupContainers) {
      await dockerClient.stopAndRemoveContainer(c);
    }
    for (const n of cleanupNetworks) {
      await dockerClient.removeNetwork(n);
    }
  });

  it('purges orphaned resources while strictly preserving active runs with healthy containers (Criterion 6, M9 positive & negative)', async () => {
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
    const activeSSH = generateEphemeralSSHKey(activeRun.id);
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

    runRepo.update(activeRun.id, {
      state: 'running',
      container_id: activeContainer.containerId,
      container_name: activeContainer.containerName,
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
    const blockedSSH = generateEphemeralSSHKey(blockedRun.id);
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
      started_at: new Date().toISOString(),
    });

    // 3. Negative case: Orphaned container directly in Docker (no active run in DB)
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

    // 4. Negative case: Standalone orphaned network without container
    const standaloneOrphanNetId = `orphan-net-only-${Date.now()}`;
    const standaloneOrphanNet = await dockerClient.createNetwork(standaloneOrphanNetId, instanceId);
    cleanupNetworks.push(standaloneOrphanNet);

    // 5. Negative case: Ghost run in DB marked 'running', but container does NOT exist in Docker
    const ghostTicket = ticketRepo.create({
      id: 'ghost-ticket',
      title: 'Ghost run test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const ghostRun = runRepo.create(ghostTicket.id, 'ghost-run-1');
    runRepo.update(ghostRun.id, {
      state: 'running',
      container_name: 'non-existent-container-xyz',
      started_at: new Date().toISOString(),
    });

    // 6. Start a new orchestrator instance (simulating restart) and reconcile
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

    // Verify orphaned networks were purged
    assert.ok(
      orphanedNetworksRemoved.includes(standaloneOrphanNet),
      `Expected standalone orphan network ${standaloneOrphanNet} to be purged`
    );

    // Verify ghost run in DB was reconciled to 'failed'
    assert.ok(
      runsMarkedFailed.includes(ghostRun.id),
      `Expected ${ghostRun.id} to be marked failed`
    );
    const updatedGhostRun = runRepo.get(ghostRun.id)!;
    assert.strictEqual(updatedGhostRun.state, 'failed');
    assert.strictEqual(updatedGhostRun.failure_reason, 'orphaned_on_restart');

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

    // Check active and blocked networks preserved
    const remainingNets = await dockerClient.listManagedNetworks(instanceId);
    const netNames = remainingNets.map((n) => n.name);
    assert.ok(netNames.includes(activeNet), 'Active network must be preserved');
    assert.ok(netNames.includes(blockedNet), 'Blocked network must be preserved');
  });
});
