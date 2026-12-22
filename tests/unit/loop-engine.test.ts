// LOOP P3 (issue #2): the loop engine. bond-app holds the clock (iterations, stall, maximum,
// pause/stop), gru the judgement; they talk through the run's bond-app ask|answer|loop.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { BOND_APP_LOOP_CLI, LOOP_SKILLS_SCRIPT, askMessage, loopEnv, loopStartMessage, nextRound } from '../../src/core/loop.ts';
import { appendHostLoopLog, hostLoopPlans } from '../../src/core/host-loop.ts';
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
const tmp = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

describe('loop rounds and environment', () => {
  it('never follows workspace links when listing plans or appending loop logs', { skip: process.platform === 'win32' }, () => {
    const root = tmp('loop-checkout-');
    const outside = tmp('loop-outside-');
    const file = path.join(outside, 'secret.md');
    fs.writeFileSync(file, 'original');
    fs.mkdirSync(path.join(root, 'docs'));
    fs.symlinkSync(outside, path.join(root, 'docs', 'plans'));
    fs.symlinkSync(outside, path.join(root, 'docs', 'loops'));
    assert.deepEqual(hostLoopPlans(root), []);
    assert.throws(() => appendHostLoopLog(root, 'secret', 'new'));
    fs.unlinkSync(path.join(root, 'docs', 'loops'));
    fs.mkdirSync(path.join(root, 'docs', 'loops'));
    fs.symlinkSync(file, path.join(root, 'docs', 'loops', 'secret.md'));
    assert.throws(() => appendHostLoopLog(root, 'secret', 'new'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  });

  it('counts rounds and stalls; stall before maximum; null = no limit', () => {
    assert.deepStrictEqual(nextRound({ iteration: 0, stalls: 0 }, true, 3, 3), { iteration: 1, stalls: 0, action: 'continue' });
    assert.deepStrictEqual(nextRound({ iteration: 2, stalls: 0 }, true, 3, 3), { iteration: 3, stalls: 0, action: 'finish' });
    assert.deepStrictEqual(nextRound({ iteration: 4, stalls: 2 }, false, null, 3), { iteration: 5, stalls: 3, action: 'stall' });
    assert.deepStrictEqual(nextRound({ iteration: 4, stalls: 2 }, true, null, 3), { iteration: 5, stalls: 0, action: 'continue' });
    assert.strictEqual(nextRound({ iteration: 98, stalls: 0 }, true, null, 3).action, 'continue');
  });

  it('BOND_LOOP for every agent, the role from BOND_AGENT (sourced by a real shell)', () => {
    const f = path.join(tmp('loop-env-'), 'loop.env');
    fs.writeFileSync(f, loopEnv('run-1'));
    const role = (agent: string) => spawnSync('sh', ['-c', `. "${f}"; echo "$BOND_LOOP $BOND_LOOP_ROLE $BOND_LOOP_LOG"`], { encoding: 'utf8', env: { ...process.env, BOND_AGENT: agent } }).stdout.trim();
    assert.strictEqual(role('claude/gru'), '1 lead docs/loops/run-1.md');
    assert.strictEqual(role('pi/kevin'), '1 member docs/loops/run-1.md');
    assert.strictEqual(role(''), '1 member docs/loops/run-1.md');
  });

  it('messages to gru are one line, with how to answer', () => {
    assert.ok(!askMessage(3, 'kevin', '¿uso\nla API v2?').includes('\n'));
    assert.match(askMessage(3, 'kevin', '¿uso la API v2?'), /^\[bond-app ask #3 de kevin\] ¿uso la API v2\? \(contesta con: bond-app answer 3/);
    assert.match(loopStartMessage('run-1', null), /sin límite de iteraciones.*loop-lead.*docs\/loops\/run-1\.md/);
    assert.match(loopStartMessage('run-1', 10), /máximo 10 iteraciones/);
  });

  it('installs the loop skills from bond’s runtime into the hub; exit 4 when bond lacks them', () => {
    const home = tmp('loop-skills-');
    const hub = path.join(home, 'hub');
    fs.mkdirSync(path.join(hub, '.claude', 'skills'), { recursive: true });
    const run = () => spawnSync('sh', ['-c', LOOP_SKILLS_SCRIPT, 'x', hub], { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: '/usr/bin:/bin' } });
    assert.strictEqual(run().status, 4);
    for (const v of ['1.16.9', '1.16.10']) {
      for (const sk of ['loop-lead', 'loop-member']) {
        fs.mkdirSync(path.join(home, '.bond', 'runtime', v, 'catalog', 'skills', sk), { recursive: true });
        fs.writeFileSync(path.join(home, '.bond', 'runtime', v, 'catalog', 'skills', sk, 'SKILL.md'), `${sk} ${v}`);
      }
    }
    const r = run();
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(hub, '.agents', 'skills', 'loop-lead', 'SKILL.md'), 'utf8'), 'loop-lead 1.16.10', 'the newest runtime');
    assert.strictEqual(fs.readlinkSync(path.join(hub, '.claude', 'skills', 'loop-member')), '../../.agents/skills/loop-member');
    assert.strictEqual(run().status, 0, 'idempotent');
  });

  it('a loop skill the hub tracks stays the hub’s; what bond-app adds stays out of the hub’s git', () => {
    const home = tmp('loop-skills-git-');
    const hub = path.join(home, 'hub');
    for (const sk of ['loop-lead', 'loop-member']) {
      fs.mkdirSync(path.join(home, '.bond', 'runtime', '1.16.9', 'catalog', 'skills', sk), { recursive: true });
      fs.writeFileSync(path.join(home, '.bond', 'runtime', '1.16.9', 'catalog', 'skills', sk, 'SKILL.md'), `runtime ${sk}`);
    }
    fs.mkdirSync(path.join(hub, '.agents', 'skills', 'loop-lead'), { recursive: true });
    fs.mkdirSync(path.join(hub, '.claude', 'skills'), { recursive: true });
    fs.writeFileSync(path.join(hub, '.agents', 'skills', 'loop-lead', 'SKILL.md'), 'hub loop-lead');
    const git = (...a: string[]) => spawnSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', ...a], { cwd: hub, encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init');
    const run = () => spawnSync('sh', ['-c', LOOP_SKILLS_SCRIPT, 'x', hub], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    for (let i = 0; i < 2; i++) assert.strictEqual(run().status, 0);
    assert.strictEqual(fs.readFileSync(path.join(hub, '.agents', 'skills', 'loop-lead', 'SKILL.md'), 'utf8'), 'hub loop-lead', 'the hub’s own copy');
    assert.strictEqual(fs.readFileSync(path.join(hub, '.agents', 'skills', 'loop-member', 'SKILL.md'), 'utf8'), 'runtime loop-member');
    assert.strictEqual(git('status', '--porcelain').stdout, '', 'nothing for the hub’s commits or PR');
    const exclude = fs.readFileSync(path.join(hub, '.git', 'info', 'exclude'), 'utf8');
    assert.strictEqual(exclude.split('\n').filter((l) => l === '/.agents/skills/loop-member/').length, 1, 'once, however many runs');
  });

  it('the container CLI writes one token line with the request and prints the answer', async () => {
    const dir = tmp('loop-cli-');
    const cli = path.join(dir, 'cli.js');
    fs.writeFileSync(cli, BOND_APP_LOOP_CLI);
    fs.writeFileSync(path.join(dir, 'pr.env'), 'BOND_APP_PR_TOKEN=abc123\n');
    fs.writeFileSync(path.join(dir, 'pr.fifo'), '');
    const child = spawn(process.execPath, [cli, 'ask', '¿uso', 'la API v2?'], { env: { ...process.env, BOND_APP_RUN_DIR: dir, BOND_AGENT: 'pi/kevin' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    let line = '';
    for (let i = 0; i < 50 && !line; i++) {
      await new Promise((r) => setTimeout(r, 100));
      line = fs.readFileSync(path.join(dir, 'pr.fifo'), 'utf8').trim();
    }
    const [token, id, payload] = line.split(' ');
    assert.strictEqual(token, 'abc123');
    assert.deepStrictEqual(JSON.parse(Buffer.from(payload, 'base64').toString('utf8')), { cmd: 'ask', agent: 'pi/kevin', question: '¿uso la API v2?' });
    fs.writeFileSync(path.join(dir, `pr-${id}.json`), JSON.stringify({ ok: true, message: 'Sí, la v2.' }));
    const code = await new Promise((r) => child.on('exit', r));
    assert.strictEqual(code, 0);
    assert.strictEqual(out.trim(), 'Sí, la v2.');
    // Bad usage never writes to the channel.
    fs.writeFileSync(path.join(dir, 'pr.fifo'), '');
    const bad = spawnSync(process.execPath, [cli, 'loop', 'next', '--progress', 'maybe', 'x'], { encoding: 'utf8', env: { ...process.env, BOND_APP_RUN_DIR: dir } });
    assert.strictEqual(bad.status, 1);
    assert.match(bad.stderr, /uso: bond-app/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'pr.fifo'), 'utf8'), '');
  });
});

class LoopDocker extends DockerClient {
  execCalls: string[][] = [];
  stdinCalls: Array<{ command: string[]; input: string; user?: string }> = [];
  skillsExit = 0;
  plans = 'docs/plans/2026-11-20-viejo.md\ndocs/plans/2026-11-25-caso.md\ndocs/plans/README.txt\n';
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
    if (command[3] === 'bond-loop-skills') return { stdout: '', stderr: '', exitCode: this.skillsExit };
    if (command[3] === 'bond-loop-plans') return { stdout: this.plans, stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdinCalls.push({ command, input, user });
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

async function setup(loop: { enabled: boolean; max_iterations?: number | null } = { enabled: true, max_iterations: 3 }) {
  const tempDir = tmp('bond-app-test-loop-');
  const db = initDatabase(':memory:');
  const docker = new LoopDocker();
  const hc = new FakeHcClient();
  const settings = new SettingsRepository(db);
  const o = new Orchestrator(new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)), docker,
    loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0 }), undefined, hc);
  const ticket = o.ticketRepo.create({ id: 'tk1', title: 'Hub', hub_url: 'https://github.com/o/hub.git', target_branch: 'feat/x', loop });
  const run = o.createRun(ticket.id);
  // A hub run in progress with gru live (no real start: the engine is what is tested).
  await hc.addMachine(`bond-${run.id}`, `bond-app-${run.id}`);
  const gru = await hc.startTerminal(`bond-${run.id}`, ['sh', '-c', 'exec claude'], '/workspace/hub', 'gru');
  o.runRepo.update(run.id, { state: 'running', container_name: `bond-app-${run.id}`, hc_machine: `bond-${run.id}`, hc_terminal: gru });
  return { o, docker, hc, runId: run.id, gru };
}

const events = (o: Orchestrator, runId: string) =>
  (o.eventBus['eventRepo'].list({ runId }) as Array<{ type: string; payload: Record<string, unknown> }>).filter((e) => String(e.payload.event ?? '').startsWith('loop.'));

describe('the loop engine (LOOP P3)', () => {
  it('«Iniciar loop»: installs the commands and skills, turns BOND_LOOP on, tells gru', async () => {
    const { o, docker, hc, runId, gru } = await setup();
    const run = await o.startLoop(runId, { mode: 'free' });
    assert.strictEqual(run.loop_state, 'running');
    assert.strictEqual(run.loop_iteration, 0);
    assert.ok(docker.stdinCalls.some((c) => c.command.join(' ').includes('/usr/local/lib/bond-app-loop.js') && c.user === 'root'));
    assert.ok(docker.execCalls.some((c) => c[3] === 'bond-loop-skills' && c[4] === '/workspace/hub'));
    const env = docker.stdinCalls.find((c) => c.input.includes('export BOND_LOOP=1'))!;
    assert.strictEqual(env.user, 'runner');
    assert.match(env.command[2], /agent-env\.sh/);
    assert.match(hc.sent.at(-1)!.text, /^\[bond-app loop\] Arranca el modo loop \(máximo 3 iteraciones\)/);
    assert.strictEqual(hc.sent.at(-1)!.address, gru);
    await assert.rejects(() => o.startLoop(runId, { mode: 'free' }), /ya está en marcha/);
  });

  it('«Iniciar loop» with the person’s plan, instructions and iterations: in the log, in gru’s message and on the run', async () => {
    const { o, docker, hc, runId } = await setup();
    assert.deepStrictEqual(await o.listLoopPlans(runId), ['docs/plans/2026-11-25-caso.md', 'docs/plans/2026-11-20-viejo.md'], 'newest first, only .md');
    await assert.rejects(() => o.startLoop(runId, { mode: 'free', plan: 'docs/plans/otro.md' }), /no está en docs\/plans/);
    await assert.rejects(() => o.startLoop(runId, { mode: 'free', plan: '../../etc/passwd' }), /no está en docs\/plans/);
    await assert.rejects(() => o.startLoop(runId, { mode: 'free', max_iterations: 0 }), /de 1 a 1000/);
    await assert.rejects(() => o.startLoop(runId, { mode: 'free', instructions: 'x'.repeat(2001) }), /pasan de 2000/);
    const run = await o.startLoop(runId, { mode: 'free', plan: 'docs/plans/2026-11-20-viejo.md', instructions: 'Solo P0 y P1.\nNo grabes el caso BDD.', max_iterations: null });
    assert.deepStrictEqual(run.loop_config, { plan: 'docs/plans/2026-11-20-viejo.md', instructions: 'Solo P0 y P1.\nNo grabes el caso BDD.', max_iterations: null, messages: [] });
    const log = docker.stdinCalls.find((c) => c.command[3] === 'bond-loop-log')!;
    assert.strictEqual(log.user, 'runner');
    assert.deepStrictEqual(log.command.slice(4), ['/workspace/hub', `docs/loops/${runId}.md`, runId]);
    assert.match(log.input, /- Plan: `docs\/plans\/2026-11-20-viejo\.md`/);
    assert.match(log.input, /- Iteraciones: sin límite/);
    assert.match(log.input, /### Instrucciones de la persona\n\nSolo P0 y P1\.\nNo grabes el caso BDD\./);
    const msg = hc.sent.at(-1)!.text;
    assert.match(msg, /sin límite de iteraciones/);
    assert.match(msg, /ejecuta el plan docs\/plans\/2026-11-20-viejo\.md/);
    assert.match(msg, /Instrucciones de la persona para este loop .*: Solo P0 y P1\. No grabes el caso BDD\.$/);
    assert.ok(!msg.includes('\n'), 'one line');
    // The run's limit wins over the ticket's (3): no limit, so no «finish» at round 3.
    for (let i = 0; i < 3; i++) await o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'claude/gru', progress: true, summary: 'x' }, async () => {});
    assert.strictEqual(o.runRepo.get(runId)!.loop_state, 'running');
  });

  it('without a plan file, the plan is the ticket’s story', async () => {
    const { o, docker, hc, runId } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    assert.strictEqual(o.runRepo.get(runId)!.loop_config!.plan, '');
    assert.match(hc.sent.at(-1)!.text, /ejecuta el plan de la historia del ticket \(si no está en docs\/plans\/, escríbelo ahí primero/);
    assert.doesNotMatch(hc.sent.at(-1)!.text, /Instrucciones de la persona/);
    assert.match(docker.stdinCalls.find((c) => c.command[3] === 'bond-loop-log')!.input, /- Plan: el de la historia del ticket/);
    assert.ok(!docker.execCalls.some((c) => c[3] === 'bond-loop-plans'), 'no plan to look up');
  });

  it('«Mensaje a gru»: only with the loop on; it goes to the log, the run and gru', async () => {
    const { o, docker, hc, runId, gru } = await setup();
    await assert.rejects(() => o.messageLoop(runId, 'hola'), /No hay un loop en marcha/);
    await o.startLoop(runId, { mode: 'free' });
    await assert.rejects(() => o.messageLoop(runId, '  '), /vacío/);
    const run = await o.messageLoop(runId, 'Prioriza A7:\nningún USES a tests.');
    assert.strictEqual(run.loop_config!.messages.length, 1);
    assert.strictEqual(run.loop_config!.messages[0].text, 'Prioriza A7:\nningún USES a tests.');
    const log = docker.stdinCalls.filter((c) => c.command[3] === 'bond-loop-log').at(-1)!;
    assert.match(log.input, /## Instrucción de la persona \(.+\)\n\nPrioriza A7:\nningún USES a tests\./);
    assert.strictEqual(hc.sent.at(-1)!.address, gru);
    assert.match(hc.sent.at(-1)!.text, /^\[bond-app loop\] Nueva instrucción de la persona .*: Prioriza A7: ningún USES a tests\.$/);
    assert.ok(events(o, runId).some((e) => e.payload.event === 'loop.message'));
    await o.stopLoop(runId);
    await assert.rejects(() => o.messageLoop(runId, 'otra'), /No hay un loop en marcha/);
  });

  it('gru’s needs-human keeps the run waiting while gru works on; «Reanudar» or «Parar» end it', async () => {
    const { o, runId } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    await o.handleLoopRequest(runId, { cmd: 'loop-needs-human', agent: 'claude/gru', why: '¿abro las PRs?' }, async () => {});
    assert.strictEqual(o.runRepo.get(runId)!.state, 'waiting');
    // The agents' screens say nobody waits (gru goes on writing its log): the wait stays.
    await o.checkAgentWaiting();
    let run = o.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'waiting');
    assert.strictEqual(run.failure_reason, 'gru necesita a una persona: ¿abro las PRs?');
    await o.resumeLoop(runId);
    assert.strictEqual(o.runRepo.get(runId)!.state, 'running');
    await o.handleLoopRequest(runId, { cmd: 'loop-needs-human', agent: 'claude/gru', why: 'otra' }, async () => {});
    await o.stopLoop(runId);
    run = o.runRepo.get(runId)!;
    assert.deepStrictEqual([run.state, run.loop_state], ['running', 'stopped'], 'the person stopped it: no wait left');
  });

  it('refuses without the ticket’s loop, without gru, or with a bond that lacks the skills', async () => {
    const off = await setup({ enabled: false });
    await assert.rejects(() => off.o.startLoop(off.runId), /no tiene el modo loop/);
    const noSkills = await setup();
    noSkills.docker.skillsExit = 4;
    await assert.rejects(() => noSkills.o.startLoop(noSkills.runId, { mode: 'free' }), /sin las skills del loop/);
    assert.strictEqual(noSkills.o.runRepo.get(noSkills.runId)!.loop_state, undefined, 'nothing started');
    const noGru = await setup();
    noGru.hc.terminalStates.set(noGru.gru, { state: 'finished', name: 'gru' });
    await assert.rejects(() => noGru.o.startLoop(noGru.runId), /gru no está en marcha/);
  });

  it('a member’s question reaches gru and gru’s answer goes back to that member', async () => {
    const { o, hc, runId, gru } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    const replies: Array<Record<string, unknown>> = [];
    const pending = await o.handleLoopRequest(runId, { cmd: 'ask', agent: 'pi/kevin', question: '¿API v1 o v2?' }, async (r) => { replies.push(r); });
    assert.strictEqual(pending, null, 'the member waits');
    assert.strictEqual(hc.sent.at(-1)!.address, gru);
    assert.match(hc.sent.at(-1)!.text, /^\[bond-app ask #1 de kevin\] ¿API v1 o v2\?/);
    // Only gru answers; a wrong number says so.
    assert.match(String((await o.handleLoopRequest(runId, { cmd: 'answer', agent: 'pi/kevin', n: 1, text: 'v2' }, async () => {}))!.message), /Solo gru/);
    assert.match(String((await o.handleLoopRequest(runId, { cmd: 'answer', agent: 'claude/gru', n: 9, text: 'v2' }, async () => {}))!.message), /ninguna pregunta #9/);
    const done = await o.handleLoopRequest(runId, { cmd: 'answer', agent: 'claude/gru', n: 1, text: 'La v2.' }, async () => {});
    assert.deepStrictEqual(done, { ok: true, message: 'Respuesta #1 entregada a kevin.' });
    assert.deepStrictEqual(replies, [{ ok: true, message: 'La v2.' }]);
    assert.deepStrictEqual(events(o, runId).map((e) => e.payload.event), ['loop.started', 'loop.ask', 'loop.answer']);
  });

  it('rounds: continue, then at the maximum gru is told to finish; finish pass delivers', async () => {
    const { o, runId } = await setup({ enabled: true, max_iterations: 2 });
    await o.startLoop(runId, { mode: 'free' });
    const next = (progress: boolean) => o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'claude/gru', progress, summary: 'fase hecha' }, async () => {});
    assert.match(String((await next(true))!.message), /Vuelta 1 de 2 registrada/);
    assert.match(String((await next(true))!.message), /Límite de 2 iteraciones alcanzado/);
    assert.strictEqual(o.runRepo.get(runId)!.loop_state, 'finishing');
    assert.equal((await next(true))!.ok, false);
    assert.equal(o.runRepo.get(runId)?.loop_iteration, 2);
    let delivered = false;
    (o as unknown as { deliverRun: (id: string) => Promise<unknown> }).deliverRun = async () => { delivered = true; return o.runRepo.get(runId); };
    const fin = await o.handleLoopRequest(runId, { cmd: 'loop-finish', agent: 'claude/gru', result: 'pass', report: 'docs/loops/x.md' }, async () => {});
    assert.match(String(fin!.message), /Evaluación positiva/);
    assert.strictEqual(delivered, true);
    assert.strictEqual(o.runRepo.get(runId)!.loop_state, 'finished');
    assert.ok(o['dockerClient'] instanceof LoopDocker);
  });

  it('rounds without progress stop the loop and the run waits for the person', async () => {
    const { o, docker, runId } = await setup({ enabled: true, max_iterations: null });
    await o.startLoop(runId, { mode: 'free' });
    for (let i = 0; i < 2; i++) await o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'claude/gru', progress: false, summary: 'nada' }, async () => {});
    const third = await o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'claude/gru', progress: false, summary: 'nada' }, async () => {});
    assert.match(String(third!.message), /Loop parado: 3 vueltas seguidas sin avance/);
    const run = o.runRepo.get(runId)!;
    assert.strictEqual(run.loop_state, 'stopped');
    assert.strictEqual(run.state, 'waiting');
    assert.match(String(run.failure_reason), /^Loop parado: 3 vueltas seguidas sin avance/);
    assert.ok(docker.execCalls.some((c) => c.join(' ').includes('rm -f /home/runner/.config/bond-app/loop.env')), 'BOND_LOOP off');
  });

  it('gru asks the person; a negative evaluation waits; members cannot drive the loop', async () => {
    const { o, runId } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    assert.match(String((await o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'pi/kevin', progress: true, summary: 'x' }, async () => {}))!.message), /Solo gru/);
    await o.handleLoopRequest(runId, { cmd: 'loop-needs-human', agent: 'claude/gru', why: '¿borramos la tabla vieja?' }, async () => {});
    let run = o.runRepo.get(runId)!;
    assert.strictEqual(run.loop_state, 'paused');
    assert.strictEqual(run.failure_reason, 'gru necesita a una persona: ¿borramos la tabla vieja?');
    run = await o.resumeLoop(runId);
    assert.strictEqual(run.loop_state, 'running');
    assert.strictEqual(run.state, 'running');
    await o.handleLoopRequest(runId, { cmd: 'loop-finish', agent: 'claude/gru', result: 'fail', report: 'docs/loops/r.md' }, async () => {});
    run = o.runRepo.get(runId)!;
    assert.strictEqual(run.loop_state, 'finished');
    assert.strictEqual(run.state, 'waiting');
    assert.match(String(run.failure_reason), /evaluación negativa: revisa docs\/loops\/r\.md/);
  });

  it('a finished loop starts again while the run lives (ticket ea927101)', async () => {
    const { o, hc, runId } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    await o.handleLoopRequest(runId, { cmd: 'loop-next', agent: 'claude/gru', progress: true, summary: 'vuelta' }, async () => {});
    await o.handleLoopRequest(runId, { cmd: 'loop-finish', agent: 'claude/gru', result: 'fail', report: 'docs/loops/r.md' }, async () => {});
    let run = o.runRepo.get(runId)!;
    assert.strictEqual(run.loop_state, 'finished');
    assert.strictEqual(run.state, 'waiting');
    // The person starts another loop: it restarts from iteration 0 and the run goes on.
    run = await o.startLoop(runId, { mode: 'free', instructions: 'otra vez' });
    assert.strictEqual(run.loop_state, 'running');
    assert.strictEqual(run.loop_iteration, 0);
    assert.strictEqual(run.state, 'running');
    assert.match(hc.sent.at(-1)!.text, /\[bond-app loop\] Arranca el modo loop/);
    assert.ok(events(o, runId).filter((e) => e.payload.event === 'loop.started').length >= 2);
  });

  it('the person pauses and stops; a question waiting when the loop stops gets an answer that says so', async () => {
    const { o, hc, runId } = await setup();
    await o.startLoop(runId, { mode: 'free' });
    assert.strictEqual((await o.pauseLoop(runId)).loop_state, 'paused');
    assert.match(hc.sent.at(-1)!.text, /Pausa/);
    await o.resumeLoop(runId);
    const replies: Array<Record<string, unknown>> = [];
    await o.handleLoopRequest(runId, { cmd: 'ask', agent: 'pi/stuart', question: '¿sigo?' }, async (r) => { replies.push(r); });
    assert.strictEqual((await o.stopLoop(runId)).loop_state, 'stopped');
    assert.deepStrictEqual(replies, [{ ok: false, message: 'El loop se ha parado: sigue sin gru y cuéntalo en tu informe.' }]);
    assert.match(String((await o.handleLoopRequest(runId, { cmd: 'ask', agent: 'pi/stuart', question: '¿y ahora?' }, async () => {}))!.message), /No hay un loop en marcha/);
    await assert.rejects(() => o.stopLoop(runId), /No hay un loop que parar/);
  });
});
