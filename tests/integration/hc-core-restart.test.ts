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
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

// Every hc call of this file goes to a throwaway session that this test restarts itself;
// never the user's core.
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

/**
 * P4 criterion 5 (P3 debt M-1), with real Docker and a real hc: the host's hc core
 * restarts while a run is alive. On the next periodic sweep the orchestrator registers the
 * run's machine again, its agent terminal answers at the same address, and the run stays
 * `running`.
 */
describe('Integration: hc core restart with a live run (P4 criterion 5, M-1)', () => {
  let orchestrator: Orchestrator;
  let tempDir: string;
  const instanceId = `test-hcrestart-${Date.now()}`;
  let runId: string | null = null;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hcrestart-test-'));
    const db = initDatabase(':memory:');
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      loadConfig({ agentCommand: ['bash'], dbPath: ':memory:', dataDir: tempDir, instanceId, reconcileIntervalMs: 0 })
    );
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
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function typeAndSee(terminal: string, marker: string): Promise<string> {
    const sent = await hcSandbox.hc(['send', terminal, `echo ${marker}-$(whoami)`]);
    assert.strictEqual(sent.code, 0, `hc send failed: ${sent.stderr}`);
    let screen = '';
    for (let i = 0; i < 40 && !screen.includes(`${marker}-runner`); i++) {
      await new Promise((r) => setTimeout(r, 250));
      screen = (await hcSandbox.hc(['read', terminal, '--lines', '20'])).stdout;
    }
    return screen;
  }

  it('re-registers the run machine after the core restarts without it, and the run keeps running', async () => {
    const ticket = orchestrator.ticketRepo.create({ title: 'hc restart', repo_url: 'https://github.com/org/repo.git' });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    const machine = started.hc_machine!;
    const terminal = started.hc_terminal!;
    assert.ok((await sandboxMachines(hcSandbox)).includes(machine));

    // A plain restart keeps the machine (hc saves it): the sweep leaves it alone.
    await hcSandbox.restartCore();
    await orchestrator.reconcile({ boot: false });
    assert.ok((await sandboxMachines(hcSandbox)).includes(machine), 'machine kept across a plain restart');
    assert.ok((await typeAndSee(terminal, `plain-${Date.now()}`)).includes('-runner'));

    // The incident: the core comes back without the run's machine.
    await hcSandbox.restartCore({ forgetMachines: true });
    assert.strictEqual((await sandboxMachines(hcSandbox)).includes(machine), false, 'precondition: machine lost');

    // Two sweeps: the first re-registers; the second must not fail the run (N-1 strikes).
    await orchestrator.reconcile({ boot: false });
    await orchestrator.reconcile({ boot: false });
    assert.ok((await sandboxMachines(hcSandbox)).includes(machine), 'machine registered again by the sweep');

    // The session opens again: the same agent terminal answers, as runner, in the container.
    const marker = `again-${Date.now()}`;
    const screen = await typeAndSee(terminal, marker);
    assert.ok(screen.includes(`${marker}-runner`), `typed command ran in the agent terminal after re-registering: ${screen}`);

    const after = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(after.state, 'running', `run failed: ${after.failure_reason}`);
    assert.strictEqual(after.hc_machine, machine);
    assert.strictEqual(after.hc_terminal, terminal);
    const events = orchestrator.eventBus['eventRepo'].list({ runId: run.id }) as Array<{ type: string; payload: { event?: string } }>;
    assert.ok(events.some((e) => e.type === 'agent.event' && e.payload.event === 'hc.machine_reregistered'), 'event recorded');

    await orchestrator.cancelRun(run.id);
    runId = null;
    assert.strictEqual((await sandboxMachines(hcSandbox)).includes(machine), false, 'machine removed on cancel');
  });
});
