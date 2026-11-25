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
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

describe('Integration: bond-app pr via docker exec FIFO without network', () => {
  let orchestrator: Orchestrator;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let dockerClient: DockerClient;
  let tempDir: string;
  const instanceId = `test-fifo-${Date.now()}`;
  let runId: string | null = null;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-fifo-test-'));
    const db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    dockerClient = new DockerClient();
    const config = loadConfig({ agentCommand: ['bash'], dbPath: ':memory:', dataDir: tempDir, instanceId });
    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      dockerClient,
      config
    );
  });

  after(async () => {
    if (runId) {
      try {
        await orchestrator.teardownRunResources(runId);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('delivers run when runner executes bond-app pr inside a real container via FIFO', async () => {
    const ticket = ticketRepo.create({
      title: 'FIFO PR channel integration test',
      repo_url: 'https://github.com/o/r',
    });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(started.state, 'running');
    const containerName = started.container_name!;

    // Stub deliverRun on the orchestrator so no real GitHub push/PR happens,
    // while exercising the full container -> FIFO -> docker exec -> stdin JSON round-trip.
    let deliverCalledFor = '';
    (orchestrator as unknown as Record<string, unknown>).deliverRun = async (id: string) => {
      deliverCalledFor = id;
      return {
        ...runRepo.get(id)!,
        state: 'finished',
        pr_url: 'https://github.com/o/r/pull/777',
        pr_number: 777,
        failure_reason: null,
      };
    };

    // Verify permissions on pr.env and pr.fifo inside the container
    const permRes = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'stat -c "%a %U" /var/run/bond-app/pr.env /var/run/bond-app/pr.fifo',
    ]);
    assert.strictEqual(permRes.exitCode, 0, permRes.stderr);
    assert.match(permRes.stdout, /600 runner\n600 runner/);

    // Execute `bond-app pr` as the unprivileged `runner` user inside the container
    const prRes = await dockerClient.exec(containerName, ['bond-app', 'pr'], 'runner', 30_000);
    assert.strictEqual(prRes.exitCode, 0, `stdout=${prRes.stdout} stderr=${prRes.stderr}`);
    assert.strictEqual(deliverCalledFor, run.id);
    const parsed = JSON.parse(prRes.stdout.trim());
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.pr_url, 'https://github.com/o/r/pull/777');
    assert.strictEqual(parsed.pr_number, 777);

    // Cleanup container, network, hc machine, and FIFO watcher
    await orchestrator.teardownRunResources(run.id);
    runId = null;
  });
});
