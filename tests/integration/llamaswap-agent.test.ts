import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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

describe('Integration: 0 USD Agent Task with llamaswap (P0 continuation, H3, N7)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  const instanceId = `test-llama-${Date.now()}`;
  let tempDir: string;
  let runId: string | null = null;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-llama-test-'));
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

    // Read host pi models.json to configure llamaswap provider (0 USD)
    const hostModelsPath = path.join(os.homedir(), '.pi', 'agent', 'models.json');
    if (fs.existsSync(hostModelsPath)) {
      const modelsData = JSON.parse(fs.readFileSync(hostModelsPath, 'utf8'));
      if (modelsData.providers?.llamaswap) {
        settingsRepo.setCredential(
          'pi',
          JSON.stringify({ providers: { llamaswap: modelsData.providers.llamaswap } }),
          'llamaswap'
        );
      }
    }
  });

  after(async () => {
    if (runId) {
      try {
        await orchestrator.cancelRun(runId);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('runs pi with llamaswap (0 USD) in an orchestrator container and completes a task', async () => {
    const cred = orchestrator.settingsRepo.getCredential('pi');
    if (!cred) {
      return; // Skip if no host config
    }

    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-llama-0usd',
      title: '0 USD Agent Task',
      repo_url: 'https://github.com/org/repo.git',
      agent: 'pi',
      model: 'llamaswap/flash-halogen',
    });

    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    await orchestrator.startRunForTest(run.id, { skipClone: true });
    const activeRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(activeRun.state, 'running');
    const containerName = activeRun.container_name!;

    // P3: the run's agent terminal is an hc terminal in the container (a bash stub here);
    // type the agent command into it, as a person would from herdr-app.
    const terminal = activeRun.hc_terminal!;
    assert.ok(terminal, 'run exposes its hc terminal');
    const prompt = 'Create a file named ORCH_TASK.md whose only content is: orch ok. Use your write tool.';
    const runCmd = `pi -p --no-session --model llamaswap/flash-halogen "${prompt}"; echo AGENT_EXIT=$?`;
    const sent = await hcSandbox.hc(['send', terminal, runCmd]);
    assert.strictEqual(sent.code, 0, `hc send failed: ${sent.stderr}`);

    // Wait for agent completion
    let completed = false;
    const start = Date.now();
    while (Date.now() - start < 60000) {
      const screen = await hcSandbox.hc(['read', terminal, '--lines', '80']);
      if (screen.stdout.includes('AGENT_EXIT=0')) {
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    assert.strictEqual(completed, true, 'Agent should exit with code 0 within 60 s');

    // Verify written file
    const fileRes = await dockerClient.exec(containerName, ['cat', '/workspace/ORCH_TASK.md'], 'runner');
    assert.ok(fileRes.stdout.includes('orch ok'));

    // Transition run to verifying -> pr_ready (awaiting async transitions)
    await orchestrator.transitionRun(run.id, 'verifying');
    await orchestrator.transitionRun(run.id, 'pr_ready');

    const finalRun = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(finalRun.state, 'pr_ready');
  });
});
