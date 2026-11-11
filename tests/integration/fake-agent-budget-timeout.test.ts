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

describe('Integration: Budget and Timeout with Real Container (Criteria 3 & 4, H3, N7)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  const instanceId = `test-bto-${Date.now()}`;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-bto-test-'));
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

  it('kills and removes container when budget is exceeded in real container (Criterion 3)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-budget-real',
      title: 'Budget real test',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 0.1,
    });

    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });

    const activeRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(activeRun.state, 'running');
    const containerName = activeRun.container_name!;

    // Verify container is running in Docker
    const inspectBefore = await dockerClient.inspectContainer(containerName);
    assert.ok(inspectBefore);

    // Simulate cost update exceeding budget
    orchestrator.costTracker.recordCost(run.id, 0.15);
    const triggered = await orchestrator.watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const finalRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(finalRun.state, 'failed');
    assert.strictEqual(finalRun.failure_reason, 'budget_exceeded');

    // Verify container and network were removed
    const inspectAfter = await dockerClient.inspectContainer(containerName);
    assert.strictEqual(inspectAfter, null, 'Container must be removed after budget exceeded');

    const networks = await dockerClient.listManagedNetworks(instanceId);
    assert.strictEqual(
      networks.find((n) => n.name === `bond-net-${run.id}`),
      undefined,
      'Network must be removed after budget exceeded'
    );
  });

  it('kills and removes container when timeout is exceeded in real container (Criterion 4)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-timeout-real',
      title: 'Timeout real test',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 5,
    });

    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });

    const activeRun = orchestrator.runRepo.get(run.id)!;
    const containerName = activeRun.container_name!;

    // Set started_at to 6 minutes ago
    const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    orchestrator.runRepo.update(run.id, { started_at: sixMinutesAgo });

    const triggered = await orchestrator.watchdog.checkRun(run.id);
    assert.strictEqual(triggered, true);

    const finalRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(finalRun.state, 'failed');
    assert.strictEqual(finalRun.failure_reason, 'timeout');

    // Verify container and network were removed
    const inspectAfter = await dockerClient.inspectContainer(containerName);
    assert.strictEqual(inspectAfter, null, 'Container must be removed after timeout');

    const networks = await dockerClient.listManagedNetworks(instanceId);
    assert.strictEqual(
      networks.find((n) => n.name === `bond-net-${run.id}`),
      undefined,
      'Network must be removed after timeout'
    );
  });
});
