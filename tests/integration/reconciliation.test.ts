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

describe('Integration: Reconciliation on Restart (Criterion 6)', () => {
  let dockerClient: DockerClient;

  before(async () => {
    dockerClient = new DockerClient();
  });

  it('purges orphaned containers and networks, and marks ghost runs as failed on restart', async () => {
    const config = loadConfig({ dbPath: ':memory:' });
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);

    // 1. Create an orphaned network and container directly in Docker (simulating crash)
    const orphanRunId = `orphan-${Date.now()}`;
    const orphanNetName = await dockerClient.createNetwork(orphanRunId);
    const sshKey = generateEphemeralSSHKey(orphanRunId);
    const orphanContainer = await dockerClient.createAndStartContainer({
      runId: orphanRunId,
      ticketId: 'orphan-ticket',
      image: config.runnerImage,
      network: orphanNetName,
      publicKey: sshKey.publicKey,
    });

    // Also create a standalone orphaned network without container
    const standaloneOrphanNetId = `orphan-net-only-${Date.now()}`;
    const standaloneOrphanNet = await dockerClient.createNetwork(standaloneOrphanNetId);

    // 2. Create a "ghost" run in DB marked 'running', but whose container does NOT exist in Docker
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

    // 3. Start a new orchestrator instance (simulating restart)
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
  });
});
