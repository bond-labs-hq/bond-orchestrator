import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { nextPhase, parsePhases } from '../../src/core/loop-plan.ts';
import { hostLoopPlans } from '../../src/core/host-loop.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

it('reads phases and approved progress, ignoring examples, and rejects broken dependencies', () => {
  const phases = parsePhases('## Phase P2 — Second\n- Dependencies: P1.\n### P1: First\n- Dependencies: none (P2).\n| P1 | implemented | passed | APROBADA |\n```\n### P4: fake\n```');
  assert.equal(phases.length, 2);
  assert.deepEqual(parsePhases('## Stage S30 — One\n### Stage S30 gate\n## Stage S31 — Two').map(p => p.id), ['S30', 'S31']);
  assert.equal(parsePhases('## Phase P1\n| P1 | implemented + passed | changes → APROBADA. No issues. |')[0].status, 'integrated');
  assert.equal(parsePhases('## P1\n| P1 | implemented | passed | not approved |')[0].status, 'pending');
  assert.equal(nextPhase(phases), 0);
  assert.equal(phases[1].status, 'integrated');
  assert.throws(() => parsePhases('## P1\n- Dependencies: P2\n## P2\n- Dependencies: P1'));
  assert.throws(() => parsePhases('## P1\n- Dependencies: P5'));
  assert.throws(() => parsePhases('## P1\n## P1'));
});

it('keeps preferences local, validates before saving, and inherits the active agent by default', () => {
  const db = initDatabase(':memory:');
  const settings = new SettingsRepository(db);
  assert.deepEqual(settings.getLoopTeam().developer, { agent: null, model: null });
  const expected = settings.saveLoopTeam({ reviewer: { agent: 'pi', model: 'local/test' } });
  for (const bad of [{ max_reviews: 0 }, { max_reviews: null }, { reviewer: { agent: 'bash' } }, { developer: { agent: 'pi', model: '--x' } }]) {
    assert.throws(() => settings.saveLoopTeam(bad));
  }
  assert.deepEqual(new SettingsRepository(db).getLoopTeam(), expected);
  db.close();
});

// These cases start a Dockerless loop using the host's POSIX shell and FIFO.
const hostLoop = process.platform === 'win32' ? it.skip : it;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-phases-'));
  const checkout = path.join(root, 'test repo');
  const file = 'project-docs/plans/feature.md';
  fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
  fs.writeFileSync(path.join(checkout, file), '### P1: First\n### P2: Second\n- Dependencies: P1.');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'config', 'user.name', 'Test');
  git(checkout, 'config', 'user.email', 'test@example.org');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'plan');
  const db = initDatabase(':memory:');
  const hc = new FakeHcClient();
  const settings = new SettingsRepository(db);
  settings.saveLoopTeam({ developer: { agent: 'pi', model: 'local/dev' }, reviewer: { agent: 'codex' } });
  const docker = new DockerClient();
  docker.listManagedContainers = async () => [];
  docker.listManagedNetworks = async () => [];
  docker.listManagedVolumes = async () => [];
  const make = () => new Orchestrator(new TicketRepository(db), new RunRepository(db), settings,
    new EventBus(new EventRepository(db)), docker, loadConfig({ dataDir: root, reconcileIntervalMs: 0 }), undefined, hc);
  const o = make();
  const ticket = o.ticketRepo.create({ title: 'Demo', host_path: checkout, loop: { enabled: true, max_iterations: 1 } });
  const run = o.createRun(ticket.id);
  const current = () => o.runRepo.get(run.id)!;
  const phase = () => {
    const s = current().loop_config!.supervised!;
    return s.phases[s.current];
  };
  const submit = (verdict: string, sha: string, engine = o, developer = verdict === 'submit') => {
    const p = phase();
    return engine.handleLoopRequest(run.id, { cmd: 'loop-work', verdict, sha, report: 'tests ok',
      agent: developer ? 'pi/' + p.devName : 'codex/' + p.reviewName,
      terminal: developer ? p.developer : p.reviewer }, async () => {});
  };
  const commit = (text: string) => {
    const dir = phase().development!;
    fs.writeFileSync(path.join(dir, 'feature'), text + '\n');
    git(dir, 'add', 'feature');
    git(dir, 'commit', '-qm', text);
    return git(dir, 'rev-parse', 'HEAD');
  };
  return { root, checkout, file, git, o, ticket, run, current, phase, submit, commit, settings, hc, make,
    cleanup: async () => { await o.stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

hostLoop('default supervision integrates only fresh reviewed commits, resumes on disk and waits for human acceptance', async t => {
  const f = fixture();
  t.after(f.cleanup);
  const { checkout, file, git, o, ticket, run, current, phase, submit, commit, settings, hc } = f;
  assert.deepEqual(hostLoopPlans(checkout), [file]);
  await o.startRun(run.id);
  const start = await o.startLoop(run.id, { plan: file, verify: 'test -s feature' });
  assert.equal(start.loop_state, 'running', start.failure_reason ?? '');
  assert.equal(phase().status, 'developing');
  assert.ok(hc.terminals.at(-1)?.argv.includes('local/dev'));
  settings.saveLoopTeam({ reviewer: { agent: 'pi' } });
  assert.equal((await o.handleLoopRequest(run.id, { cmd: 'loop-finish', result: 'pass', agent: 'pi/gru' }, async () => {}))?.ok, false);
  const first = commit('one');
  await submit('submit', first);
  const originalReview = phase().review;
  assert.ok(hc.terminals.at(-1)?.argv.includes('codex'));
  assert.equal((await submit('approve', first, o, true))?.ok, false);
  await submit('changes', first);
  assert.equal(phase().status, 'developing');
  const fixed = commit('fixed');
  await submit('submit', fixed);
  assert.notEqual(phase().review, originalReview);
  assert.equal((await submit('approve', first))?.ok, false);
  assert.equal((await submit('approve', fixed))?.ok, true);
  assert.equal(phase().id, 'P2', current().failure_reason ?? '');
  assert.equal(phase().round, 0);
  assert.equal(git(checkout, 'show', ticket.target_branch + ':feature'), 'fixed');
  assert.ok(!fs.existsSync(path.join(checkout, 'feature')));
  await o.pauseLoop(run.id);
  const restart = f.make();
  t.after(() => restart.stop());
  await restart.resumeLoop(run.id);
  const last = commit('done');
  await submit('submit', last, restart);
  await submit('approve', last, restart);
  assert.equal(current().loop_state, 'finished', current().failure_reason ?? '');
  assert.equal(current().loop_config?.supervised?.acceptance, 'pending');
  assert.equal(git(checkout, 'show', ticket.target_branch + ':feature'), 'done');
  await restart.acceptLoop(run.id);
  assert.equal(current().loop_config?.supervised?.acceptance, 'accepted');
});

hostLoop('a failed check leaves the destination untouched and the run paused', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await f.o.startRun(f.run.id);
  await f.o.startLoop(f.run.id, { verify: 'exit 42', auto_integrate: false });
  const sha = f.commit('failed');
  await f.submit('submit', sha);
  await f.submit('approve', sha);
  assert.equal(f.current().loop_state, 'paused');
  assert.equal(f.phase().status, 'approved');
  await f.o.resumeLoop(f.run.id);
  assert.match(f.current().failure_reason ?? '', /exit 42/);
  assert.equal(f.current().loop_state, 'paused');
  assert.equal(f.git(f.checkout, 'branch', '--list', f.ticket.target_branch), '');
});

hostLoop('stops at the phase limit, surfaces findings on resume and rechecks a moving developer branch', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await f.o.startRun(f.run.id);
  await f.o.startLoop(f.run.id, { team: { max_reviews: 1 } });
  assert.equal(f.settings.getLoopTeam().max_reviews, 3);
  const a = f.commit('a');
  await f.submit('submit', a);
  await f.submit('changes', a);
  assert.equal(f.current().loop_state, 'paused');
  assert.match(f.current().failure_reason!, /Límite/);
  await f.o.resumeLoop(f.run.id);
  const b = f.commit('b');
  await f.submit('submit', b);
  const c = f.commit('c');
  assert.equal((await f.submit('approve', b))?.ok, false);
  assert.equal(f.current().loop_state, 'paused');
  assert.equal(f.phase().status, 'developing');
  await f.o.resumeLoop(f.run.id);
  await f.submit('submit', c);
  await f.submit('approve', c);
  assert.equal(f.git(f.checkout, 'show', f.ticket.target_branch + ':feature'), 'c');
});

hostLoop('pauses at a human phase and refuses automatic publishing from a local folder', async t => {
  const f = fixture();
  t.after(f.cleanup);
  fs.writeFileSync(path.join(f.checkout, f.file), '### P1: Demo\n| P1 | pending (HUMAN) |');
  await f.o.startRun(f.run.id);
  await assert.rejects(() => f.o.startLoop(f.run.id, { publish: true }), /manual/);
  const started = await f.o.startLoop(f.run.id, { plan: f.file });
  assert.equal(started.loop_state, 'paused');
  assert.match(started.failure_reason!, /humana/);
  const result = await f.o.resumeLoop(f.run.id);
  assert.equal(result.loop_config?.supervised?.acceptance, 'pending');
  assert.equal(result.loop_state, 'finished');
});

hostLoop('recovers the phase after a worker exits and blocks early delivery', async t => {
  const f = fixture();
  t.after(f.cleanup);
  await f.o.startRun(f.run.id);
  await f.o.startLoop(f.run.id);
  const old = f.phase().developer!;
  const dir = f.phase().development;
  assert.throws(() => f.o.deliverRun(f.run.id), /loop supervisado/);
  await f.hc.killTerminal(old);
  await f.o.reconcile({ boot: false });
  assert.equal(f.current().loop_state, 'paused');
  await f.o.resumeLoop(f.run.id);
  assert.equal(f.phase().development, dir);
  assert.equal(f.current().loop_state, 'running');
  assert.equal(f.hc.terminals.at(-1)?.name, f.phase().devName);
});
