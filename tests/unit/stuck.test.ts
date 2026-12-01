// Issue #3 P3: stuck agents (full context, exhausted budget) told from outside, and the sweep
// that turns them into the run's waiting reason.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PI_SESSION_TAIL_SCRIPT, budgetExhaustedIn, piContextStuck, resumeTimeFrom, stuckReason } from '../../src/core/stuck.ts';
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

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('telling a stuck agent', () => {
  it('reads an exhausted budget, and when it resets, from the bottom of the screen', () => {
    const claude = 'some work\n\n  ⎿  Claude usage limit reached. Your limit will reset at 3pm (Europe/Madrid).\n\n> ';
    assert.deepStrictEqual(budgetExhaustedIn(claude), { kind: 'budget', detail: 'se restablece a las 3pm (Europe/Madrid)', resets: '3pm (Europe/Madrid)' });
    assert.strictEqual(budgetExhaustedIn("You've hit your usage limit. Try again in 2 hours.")?.detail, 'se restablece a las 2 hours');
    assert.strictEqual(budgetExhaustedIn('Error: quota exceeded for this month')?.kind, 'budget');
    assert.strictEqual(budgetExhaustedIn('all good, tests pass'), null);
    // A limit mentioned long before the bottom (code it read) is not a verdict.
    assert.strictEqual(budgetExhaustedIn(`handle usage limit errors\n${'line\n'.repeat(40)}> `), null);
  });

  it('a pi session is stuck when answers get cut by length with nothing written, or the context is ≥ 90 %', () => {
    // NAV-4588: 667 tokens cut, then 1.
    assert.deepStrictEqual(
      piContextStuck({ lastContext: 126326, contextWindow: 131072, stops: [{ reason: 'toolUse', output: 119 }, { reason: 'length', output: 667 }, { reason: 'length', output: 1 }] }),
      { kind: 'context', detail: '126K de 131K' }
    );
    assert.strictEqual(piContextStuck({ lastContext: 120000, contextWindow: 131072, stops: [{ reason: 'stop', output: 300 }] })?.kind, 'context');
    assert.strictEqual(piContextStuck({ lastContext: 60000, contextWindow: 131072, stops: [{ reason: 'length', output: 8192 }, { reason: 'stop', output: 10 }] }), null);
    assert.strictEqual(piContextStuck({}), null);
    assert.strictEqual(piContextStuck(null), null);
  });

  it('writes a reason the panel can parse', () => {
    assert.strictEqual(stuckReason('gru', { kind: 'context', detail: '126K de 131K' }), 'gru: contexto lleno (126K de 131K), la compactación no puede liberar sitio. Relánzalo con resumen.');
    assert.match(stuckReason('kevin', { kind: 'budget', detail: null }), /^kevin: presupuesto agotado\. Relánzalo con resumen con otro agente\.$/);
  });

  it('the session-tail script reads the newest session and the model’s window, for real', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-stuck-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--workspace-repo--');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { lan: { models: [{ id: 'm', contextWindow: 131072 }] } } }));
    const msg = (stopReason: string, input: number, cacheRead: number, output: number) =>
      JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'lan', model: 'm', stopReason, usage: { input, cacheRead, output } } });
    fs.writeFileSync(path.join(dir, 'a.jsonl'), [msg('toolUse', 100, 1000, 50), JSON.stringify({ type: 'message', message: { role: 'user' } }), msg('length', 221, 126105, 667), msg('length', 89, 126326, 1), 'garbage'].join('\n'));
    const r = spawnSync('node', ['-e', PI_SESSION_TAIL_SCRIPT, '/workspace/repo'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.strictEqual(r.status, 0, r.stderr);
    const tail = JSON.parse(r.stdout);
    assert.strictEqual(tail.contextWindow, 131072);
    assert.strictEqual(tail.lastContext, 126415);
    assert.deepStrictEqual(tail.stops.map((s: { reason: string }) => s.reason), ['toolUse', 'length', 'length']);
    assert.strictEqual(piContextStuck(tail)?.kind, 'context');
    const none = spawnSync('node', ['-e', PI_SESSION_TAIL_SCRIPT, '/elsewhere'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.strictEqual(none.stdout, '{}');
  });
});

class StuckDocker extends DockerClient {
  tail = '{}';
  execCalls: string[][] = [];
  override async createNetwork(runId: string) {
    return `bond-net-${runId}`;
  }
  override async createAndStartContainer(o: ContainerStartOptions) {
    return { containerId: `ctr-${o.runId}`, containerName: `bond-app-${o.runId}`, networkName: 'n' };
  }
  override async waitForHealthy() {
    return true;
  }
  override async listManagedContainers() {
    return [];
  }
  override async listManagedNetworks() {
    return [];
  }
  override async stopAndRemoveContainer() {
    return 1;
  }
  override async removeNetwork() {}
  override async exec(_c: string, command: string[]) {
    this.execCalls.push(command);
    if (command[0] === 'node' && command[1] === '-e') return { stdout: this.tail, stderr: '', exitCode: 0 };
    if (command.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: 1 };
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override async injectStdin() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

async function setup(autoRelaunchContext = false) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-stuck-'));
  cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const db = initDatabase(':memory:');
  const docker = new StuckDocker();
  const hc = new FakeHcClient();
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential('gho_' + 'z'.repeat(36), 'octo');
  const o = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)), docker,
    { ...loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, runnerLauncher: 'pi' }), autoRelaunchContext }, undefined, hc
  );
  const ticket = o.ticketRepo.create({ id: 'tk1', title: 'Fix', repo_url: 'https://github.com/o/r.git', prompt: 'fix it', agent: 'pi' });
  const run = o.createRun(ticket.id);
  await o.startRun(run.id);
  const main = hc.terminals.find((t) => t.address === o.runRepo.get(run.id)!.hc_terminal)!;
  main.name = 'gru';
  return { o, hc, docker, runId: run.id, main };
}

const events = (o: Orchestrator, runId: string) =>
  o.eventBus['eventRepo'].list({ runId }) as Array<{ type: string; payload: Record<string, unknown> }>;

describe('checkStuckAgents (issue #3 P3)', () => {
  it('a pi gru with a full context: the run waits with a reason the 5 s check keeps; once', async () => {
    const { o, hc, docker, runId, main } = await setup();
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 10, name: 'gru' });
    docker.tail = JSON.stringify({ lastContext: 126326, contextWindow: 131072, stops: [{ reason: 'length', output: 667 }, { reason: 'length', output: 1 }] });
    assert.deepStrictEqual(await o.checkStuckAgents(), [runId]);
    const run = o.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'waiting');
    assert.match(String(run.failure_reason), /^gru: contexto lleno \(126K de 131K\)/);
    // The 5 s check does not overwrite it with «Esperando respuesta».
    await o.checkAgentWaiting();
    assert.match(String(o.runRepo.get(runId)!.failure_reason), /^gru: contexto lleno/);
    // A second sweep: nothing new, no second event.
    assert.deepStrictEqual(await o.checkStuckAgents(), []);
    assert.strictEqual(events(o, runId).filter((e) => e.payload.event === 'agent.stuck').length, 1);
  });

  it('a full context or a failed compaction relaunches the agent on its own, once per window', async () => {
    const { o, hc, docker, runId, main } = await setup(true);
    const calls: Array<[string, string, Record<string, unknown>]> = [];
    const anyO = o as unknown as Record<string, unknown>;
    anyO.relaunchOptions = async () => ({ from: 'pi', agents: [] });
    anyO.relaunchAgent = async (id: string, name: string, body: Record<string, unknown>) => {
      calls.push([id, name, body]);
      return o.runRepo.get(id);
    };
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 10, name: 'gru' });
    hc.terminalScreens.set(main.address, ' Auto-compaction failed: Summarization failed: generation hit the token cap and the summary is incomplete\n> ');
    docker.tail = JSON.stringify({ lastContext: 60000, contextWindow: 131072, stops: [{ reason: 'stop', output: 300 }] });
    await o.checkStuckAgents();
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual([calls[0][1], calls[0][2].agent], ['gru', 'pi'], 'the same agent, same kind');
    assert.match(String(calls[0][2].reason), /^automático: gru: contexto lleno \(la compactación falló\)/);
    assert.ok(events(o, runId).some((e) => e.payload.event === 'agent.auto_relaunched'));
    // Again within the window: no second relaunch, the run waits for the person.
    await o.checkStuckAgents();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(o.runRepo.get(runId)!.state, 'waiting');
  });

  it('a budget stop is never relaunched on its own', async () => {
    const { o, hc, main } = await setup(true);
    let called = false;
    (o as unknown as Record<string, unknown>).relaunchAgent = async () => { called = true; };
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, 'Claude usage limit reached. Your limit will reset at 3pm.\n> ');
    await o.checkStuckAgents();
    assert.strictEqual(called, false);
  });

  it('an exhausted budget is read from the screen, for any agent', async () => {
    const { o, hc, runId, main } = await setup();
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, 'Claude usage limit reached. Your limit will reset at 3pm.\n> ');
    await o.checkStuckAgents();
    assert.match(String(o.runRepo.get(runId)!.failure_reason), /^gru: presupuesto agotado \(se restablece a las 3pm\)/);
  });

  it('leaves working agents and healthy sessions alone', async () => {
    const { o, hc, docker, runId, main } = await setup();
    hc.terminalStates.set(main.address, { state: 'live', status: 'working', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, 'Claude usage limit reached.');
    docker.tail = JSON.stringify({ lastContext: 126326, contextWindow: 131072, stops: [{ reason: 'length', output: 1 }, { reason: 'length', output: 1 }] });
    assert.deepStrictEqual(await o.checkStuckAgents(), []);
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, '> ');
    docker.tail = JSON.stringify({ lastContext: 50000, contextWindow: 131072, stops: [{ reason: 'stop', output: 300 }] });
    assert.deepStrictEqual(await o.checkStuckAgents(), []);
    assert.strictEqual(o.runRepo.get(runId)!.state, 'running');
  });
});

describe('resume time from the screen’s words (issue #3 P4)', () => {
  const now = new Date('2026-11-26T10:00:00Z');
  it('a clock time in a zone: the next one, a minute later', () => {
    assert.strictEqual(resumeTimeFrom('3pm (Europe/Madrid)', now)?.toISOString(), '2026-11-26T14:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('15:00 (UTC)', now)?.toISOString(), '2026-11-26T15:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('9am (Europe/Madrid)', now)?.toISOString(), '2026-11-27T08:01:00.000Z', 'already past today: tomorrow');
    assert.strictEqual(resumeTimeFrom('12am (UTC)', now)?.toISOString(), '2026-11-27T00:01:00.000Z');
  });
  it('relative times, and what cannot be told', () => {
    assert.strictEqual(resumeTimeFrom('2 hours', now)?.toISOString(), '2026-11-26T12:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('in 30 minutes', now)?.toISOString(), '2026-11-26T10:31:00.000Z');
    for (const bad of ['nope', '25:00', '', null, '3pm (Mars/Olympus)']) assert.strictEqual(resumeTimeFrom(bad as string, now), null, String(bad));
  });
});

describe('«Reanudar al restablecerse» (issue #3 P4)', () => {
  it('schedules from the screen’s reset, keeps the reason while waiting, resumes the same agent when due', async () => {
    const { o, hc, runId, main } = await setup();
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, "You've hit your usage limit. Try again in 2 hours.\n> ");
    await o.checkStuckAgents();
    assert.strictEqual(o.runRepo.get(runId)!.state, 'waiting');

    const before = Date.now();
    const scheduled = await o.scheduleResume(runId, 'gru');
    const at = new Date(scheduled.resume_at!).getTime();
    assert.ok(at > before + 2 * 3_600_000 - 5_000 && at < before + 2 * 3_600_000 + 120_000, 'about 2 h from now');
    assert.strictEqual(scheduled.resume_agent, 'gru');
    assert.match(String(scheduled.failure_reason), /^gru: presupuesto agotado.*Se reanudará a las \d\d:\d\d\.$/);
    // Neither sweep rewrites it while it waits.
    await o.checkStuckAgents();
    await o.checkAgentWaiting();
    assert.match(String(o.runRepo.get(runId)!.failure_reason), /Se reanudará a las/);

    // Not yet due: nothing. Due: the same agent is told to go on and the run runs again.
    assert.deepStrictEqual(await o.runScheduledResumes(new Date(at - 60_000)), []);
    assert.deepStrictEqual(await o.runScheduledResumes(new Date(at + 1_000)), [runId]);
    const run = o.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'running');
    assert.strictEqual(run.resume_at, undefined);
    assert.match(hc.sent.at(-1)!.text, /presupuesto se ha restablecido/);
    assert.strictEqual(hc.sent.at(-1)!.address, main.address);
  });

  it('refuses without a known time or for a run that is not waiting; an explicit time works', async () => {
    const { o, runId } = await setup();
    await assert.rejects(() => o.scheduleResume(runId, 'gru'), /Only a waiting run/);
    o.runRepo.update(runId, { state: 'waiting' });
    await assert.rejects(() => o.scheduleResume(runId, 'gru'), /not waiting for its budget/);
    await assert.rejects(() => o.scheduleResume(runId, 'gru', 'not a date'), /Invalid time/);
    await assert.rejects(() => o.scheduleResume(runId, 'gru', new Date(Date.now() - 1000).toISOString()), /next 7 days/);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    assert.strictEqual((await o.scheduleResume(runId, 'gru', at)).resume_at, at);
  });

  it('a due resume whose agent is gone says so, to relaunch it', async () => {
    const { o, hc, runId, main } = await setup();
    o.runRepo.update(runId, { state: 'waiting' });
    await o.scheduleResume(runId, 'gru', new Date(Date.now() + 60_000).toISOString());
    hc.terminalStates.set(main.address, { state: 'finished', name: 'gru', exit_code: 1 });
    await o.runScheduledResumes(new Date(Date.now() + 120_000));
    const run = o.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'waiting');
    assert.match(String(run.failure_reason), /^gru: no se pudo reanudar, el agente ya no está\. Relánzalo con resumen\./);
  });
});

describe('dated weekly budget limits & agent-agnostic hub analysis', () => {
  it('detects weekly limit with month/day reset and parses target UTC instant', () => {
    const screen = "some work\n\n  ⎿  You've hit your weekly limit · resets Dec 1, 1pm (Europe/Madrid)\n\n> ";
    const finding = budgetExhaustedIn(screen);
    assert.deepStrictEqual(finding, {
      kind: 'budget',
      detail: 'se restablece a las Dec 1, 1pm (Europe/Madrid)',
      resets: 'Dec 1, 1pm (Europe/Madrid)',
    });
    const now = new Date('2026-11-30T19:20:00Z');
    assert.strictEqual(resumeTimeFrom(finding!.resets, now)?.toISOString(), '2026-12-01T12:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('1 Dec, 13:00 (UTC)', now)?.toISOString(), '2026-12-01T13:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('Jan 2, 1pm (UTC)', new Date('2026-12-30T10:00:00Z'))?.toISOString(), '2027-01-02T13:01:00.000Z');
    assert.strictEqual(resumeTimeFrom('Feb 30, 1pm (UTC)', now), null);
  });

  it('auto-schedules resume_at and records agent budget cooldown on checkStuckAgents', async () => {
    const { o, hc, runId, main } = await setup();
    hc.terminalStates.set(main.address, { state: 'live', status: 'idle', turn: 3, name: 'gru' });
    hc.terminalScreens.set(main.address, "You've hit your usage limit. Try again in 2 hours.\n> ");
    await o.checkStuckAgents();
    const run = o.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'waiting');
    assert.ok(run.resume_at, 'auto-schedules resume_at');
    assert.strictEqual(run.resume_agent, 'gru');
    assert.match(String(run.failure_reason), /Se reanudará a las \d\d:\d\d\.$/);
    assert.strictEqual(o.isAgentInBudgetCooldown('pi'), true);
    assert.ok(o.getAgentBudgetCooldowns().pi);
  });

  it('picks a configured non-pi agent for hub analysis and falls back on pi cooldown', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-analysis-agent-'));
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential('gho_' + 'z'.repeat(36), 'octo');
    settings.setCredential('claude', '{"oauth":"tok"}');
    const o = new Orchestrator(
      new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)), new StuckDocker(),
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, analysisCommand: undefined }), undefined, new FakeHcClient()
    );
    const ticket = o.ticketRepo.create({ id: 'tk-claude', title: 'Hub', repos: [{ url: 'https://github.com/o/r.git' }], agent: 'claude', model: 'claude-sonnet-4-5' });
    const argv = (o as unknown as { analysisArgv: (t: typeof ticket) => string[] }).analysisArgv(ticket);
    assert.strictEqual(argv[0], 'claude');
    assert.ok(argv.includes('-p'));
    assert.ok(argv.includes('--model'));

    // If pi IS configured, pi is preferred unless pi is in budget cooldown.
    settings.setCredential('pi', '{"providers":{}}');
    const piArgv = (o as unknown as { analysisArgv: (t: typeof ticket) => string[] }).analysisArgv(ticket);
    assert.strictEqual(piArgv[0], 'pi');
    (o as unknown as { recordBudgetCooldown: (a: 'pi', f: { kind: 'budget'; detail: string; resets: string }, id: string) => void })
      .recordBudgetCooldown('pi', { kind: 'budget', detail: 'se restablece a las 2 hours', resets: 'in 2 hours' }, 'run-x');
    const fallbackArgv = (o as unknown as { analysisArgv: (t: typeof ticket) => string[] }).analysisArgv(ticket);
    assert.strictEqual(fallbackArgv[0], 'claude');
  });

  it('waits and auto-resumes analyzing runs when headless analysis hits a budget limit', async () => {
    let retried = false;
    const hubDocker = new StuckDocker();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-hub-budget-'));
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential('gho_' + 'z'.repeat(36), 'octo');
    settings.setCredential('claude', '{"oauth":"tok"}');
    const orch = new Orchestrator(
      new TicketRepository(db, { imageAgents: ['pi', 'claude'] }), new RunRepository(db), settings, new EventBus(new EventRepository(db)), hubDocker,
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, analysisCommand: undefined }), undefined, new FakeHcClient()
    );
    const tk = orch.ticketRepo.create({ id: 'tk-hub', title: 'Hub budget', hub_url: 'https://github.com/o/hub.git', agent: 'claude' });
    const r = orch.createRun(tk.id);
    orch.runRepo.update(r.id, { state: 'analyzing', container_name: 'ctr-1', hc_machine: 'm-1' });
    const anyOrch = orch as unknown as Record<string, unknown>;
    anyOrch.hubSessionOf = () => ({
      sync: async () => null,
      check: async () => ({ warnings: [], failures: [] }),
      readHubToml: async () => ({ repos: [] }),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      missingAgents: async () => [],
      makePrivateDir: async () => {},
      removeDir: async () => {},
      runAgent: async () => ({ stdout: "You've hit your weekly limit · resets in 2 hours", stderr: '', exitCode: 1 }),
    });
    await (orch as unknown as { runAnalysis: (id: string) => Promise<unknown> }).runAnalysis(r.id);
    const waitingRun = orch.runRepo.get(r.id)!;
    assert.strictEqual(waitingRun.state, 'waiting');
    assert.strictEqual(waitingRun.resume_agent, 'hub-analysis');
    assert.ok(waitingRun.resume_at);
    assert.match(String(waitingRun.failure_reason), /^claude: presupuesto agotado.*Se reanudará a las \d\d:\d\d\.$/);
    assert.strictEqual(orch.isAgentInBudgetCooldown('claude'), true);

    anyOrch.startAnalysis = () => {
      retried = true;
      return Promise.resolve(orch.runRepo.get(r.id)!);
    };
    const due = new Date(new Date(waitingRun.resume_at!).getTime() + 1_000);
    assert.deepStrictEqual(await orch.runScheduledResumes(due), [r.id]);
    assert.strictEqual(retried, true);
    assert.strictEqual(orch.runRepo.get(r.id)!.state, 'analyzing');
  });
});
