import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, workspaceVolumeName } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

describe('Integration: Plan 2026-11-30 P1 upgradeRunContainer with real Docker', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  let tempDir: string;
  let runId: string | null = null;
  const instanceId = `test-upgrade-${Date.now()}`;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-upgrade-'));
    const db = initDatabase(':memory:');
    dockerClient = new DockerClient();
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      dockerClient,
      loadConfig({ agentCommand: ['bash'], dataDir: tempDir, dbPath: ':memory:', instanceId })
    );
  });

  after(async () => {
    if (runId) {
      try { await orchestrator.cancelRun(runId); } catch { /* ignore */ }
    }
    await orchestrator.stop();
    if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('replaces the container, preserves uncommitted /workspace files and sessions, and deletes old container', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'hot upgrade integration',
      repo_url: 'https://github.com/org/repo.git',
      bondify: false,
    });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(started.state, 'running');
    const oldCtr = started.container_name!;
    const oldCid = started.container_id!;
    const expectedVol = workspaceVolumeName(run.id);
    const volsBefore = await dockerClient.listManagedVolumes(instanceId);
    assert.ok(volsBefore.some((v) => v.name === expectedVol && v.runId === run.id), 'exclusive workspace volume created');

    // Seed uncommitted workspace state and a pi session file inside the old container.
    const seed = await dockerClient.exec(
      oldCtr,
      ['sh', '-c', 'mkdir -p /workspace/repo ~/.pi/agent/sessions && echo "keep-me" > /workspace/repo/uncommitted.txt && echo "{}" > ~/.pi/agent/sessions/s1.jsonl'],
      'runner',
      15_000
    );
    assert.strictEqual(seed.exitCode, 0, seed.stderr);

    orchestrator.runRepo.update(run.id, { state: 'waiting', failure_reason: 'Esperando respuesta: pi' });

    const upgraded = await orchestrator.upgradeRunContainer(run.id);
    assert.strictEqual(upgraded.state, 'running');
    assert.notStrictEqual(upgraded.container_name, oldCtr);
    assert.notStrictEqual(upgraded.container_id, oldCid);
    assert.strictEqual(await dockerClient.inspectContainer(oldCtr), null, 'old container removed');

    const checkWs = await dockerClient.exec(upgraded.container_name!, ['cat', '/workspace/repo/uncommitted.txt'], 'runner', 10_000);
    assert.strictEqual(checkWs.stdout.trim(), 'keep-me');
    const checkSess = await dockerClient.exec(upgraded.container_name!, ['test', '-f', '/home/runner/.pi/agent/sessions/s1.jsonl'], 'runner', 10_000);
    assert.strictEqual(checkSess.exitCode, 0);

    await orchestrator.cancelRun(run.id);
    runId = null;
    assert.strictEqual(await dockerClient.inspectContainer(upgraded.container_name!), null);
    const volsAfter = await dockerClient.listManagedVolumes(instanceId);
    assert.ok(!volsAfter.some((v) => v.name === expectedVol), 'exclusive workspace volume removed on cancel');
  });
});
