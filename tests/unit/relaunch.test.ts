// Issue #3 «Relanzar con resumen» P1: the handoff (session files, git, decisions; no LLM, no
// secrets) and relaunching a run's agent with the same kind or another, from outside.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator, agentKindOfArgv } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { HANDOFF_GATHER_SCRIPT, buildHandoff, decisionsBy, parseGather, redactSecrets } from '../../src/core/handoff.ts';

const TOKEN = 'gho_' + 'q'.repeat(36);
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('handoff pieces', () => {
  it('parses the gather sections, also when some are missing', () => {
    const g = parseGather('@@summary\nhola\nmundo\n@@branch\nfeat/x\n@@log\na1 one\n@@status\n@@compaction\n## Goal\nfix\n');
    assert.strictEqual(g.summary, 'hola\nmundo');
    assert.strictEqual(g.branch, 'feat/x');
    assert.strictEqual(g.log, 'a1 one');
    assert.strictEqual(g.status, '');
    assert.strictEqual(g.compaction, '## Goal\nfix');
    assert.strictEqual(parseGather('@@status\n M a.ts\n?? b.ts\n').status, ' M a.ts\n?? b.ts', 'porcelain keeps its leading space');
    assert.strictEqual(g.decisions, '');
  });

  it('keeps only the decisions of that agent since the run started', () => {
    const json = JSON.stringify([
      { id: 'd1', title: 'Usar X', status: 'proposed', decided_by: 'agent:pi/gru', date: '2026-11-25' },
      { id: 'd2', title: 'Otra', status: 'accepted', decided_by: 'agent:claude/kevin', date: '2026-11-25' },
      { id: 'd0', title: 'Vieja', status: 'accepted', decided_by: 'agent:pi/gru', date: '2026-11-01' },
    ]);
    assert.deepStrictEqual(decisionsBy(json, 'gru', '2026-11-25T06:27:46Z').map((d) => d.id), ['d1']);
    assert.deepStrictEqual(decisionsBy('not json', 'gru', null), []);
  });

  it('redacts the run’s secrets and common token shapes', () => {
    const text = `push with ${TOKEN} and https://user:s3cr3tp4ss@dev.azure.com/o/p and Bearer abcdefghijklmnopqrstu and sk-abcdefghijklmnopqrstuv and pat-run-secret-123`;
    const out = redactSecrets(text, ['pat-run-secret-123']);
    for (const leaked of [TOKEN, 's3cr3tp4ss', 'abcdefghijklmnopqrstu', 'sk-abcdef', 'pat-run-secret-123']) assert.ok(!out.includes(leaked), leaked);
    assert.match(out, /https:\/\/\*\*\*@dev\.azure\.com/);
  });

  it('builds the handoff with task, summaries, git and decisions; empty parts left out', () => {
    const md = buildHandoff({
      ticketTitle: 'NAV-4588', task: 'El zip trae stories de más', agentName: 'gru', fromKind: 'pi', toKind: 'claude',
      reason: 'contexto lleno', cwd: '/workspace/repo', leader: null,
      gather: parseGather('@@summary\nlast exchanges\n@@branch\nstory/x\n@@base\norigin/develop\n@@log\n5857484 fix\n@@status\n M a.py\n@@diffstat\n a.py | 2 +-\n@@compaction\n## Goal\nzip\n@@decisions\n'),
      decisions: [{ id: 'd1', title: 'Filtrar por has_logic', status: 'proposed' }],
    });
    assert.ok(md.includes('#### Goal') && !/^## Goal/m.test(md), 'embedded headings demoted');
    for (const s of ['retomas el trabajo de gru', 'NAV-4588', 'El zip trae', 'compactación de pi', 'last exchanges', '`story/x` (base `origin/develop`)', '5857484 fix', 'M a.py', 'd1', 'contexto lleno', 'a medias']) {
      assert.ok(md.includes(s), s);
    }
    const bare = buildHandoff({ ticketTitle: 't', task: 'x', agentName: 'kevin', fromKind: 'pi', toKind: 'pi', reason: 'r', cwd: '/w', leader: 'gru', gather: parseGather(''), decisions: [] });
    assert.ok(!bare.includes('compactación de pi') && !bare.includes('bond summary') && !bare.includes('Decisiones'));
    assert.match(bare, /el líder del hub es \*\*gru\*\*/);
    assert.match(bare, /Sin cambios sin commitear/);
  });

  it('tells the agent kind from the terminal’s argv', () => {
    assert.strictEqual(agentKindOfArgv(['bond', 'tui', '--agent', 'pi', '--', '--model', 'm', 'task']), 'pi');
    assert.strictEqual(agentKindOfArgv(['claude', '--dangerously-skip-permissions', 'go']), 'claude');
    assert.strictEqual(agentKindOfArgv(['sh', '-c', 'cd /workspace/hub && export BOND_AGENT=codex/gru && exec codex --x "$(cat p)"']), 'codex');
    assert.strictEqual(agentKindOfArgv(['/usr/local/bin/agy', '-i', 'x']), 'agy');
    assert.strictEqual(agentKindOfArgv(['bash']), null);
    assert.strictEqual(agentKindOfArgv(undefined), null);
  });

  it('the gather script runs for real: git state, pi’s last compaction summary, nothing on a bad cwd', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-handoff-'));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'feat/x');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git('add', '.');
    git('commit', '-qm', 'work done');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    const sessions = path.join(home, '.pi', 'agent', 'sessions', `--${repo.replace(/^\//, '').replace(/\//g, '-')}--`);
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(
      path.join(sessions, 's.jsonl'),
      [JSON.stringify({ type: 'compaction', summary: 'old one' }), JSON.stringify({ type: 'message' }), JSON.stringify({ type: 'compaction', summary: '## Goal\nthe last one' }), 'not json'].join('\n')
    );
    const env = { ...process.env, HOME: home, PATH: process.env.PATH };
    const r = spawnSync('sh', ['-c', HANDOFF_GATHER_SCRIPT, 'bond-handoff', repo, 'pi', 'main'], { encoding: 'utf8', env });
    assert.strictEqual(r.status, 0, r.stderr);
    const g = parseGather(r.stdout);
    assert.strictEqual(g.branch, 'feat/x');
    assert.strictEqual(g.base, 'main');
    assert.match(g.log, /work done/);
    assert.ok(!g.log.includes('base'));
    assert.match(g.status, /M a\.txt/);
    assert.match(g.diffstat, /a\.txt/);
    assert.strictEqual(g.compaction, '## Goal\nthe last one');
    const bad = spawnSync('sh', ['-c', HANDOFF_GATHER_SCRIPT, 'bond-handoff', path.join(home, 'nope'), 'pi', 'main'], { encoding: 'utf8', env });
    assert.strictEqual(bad.status, 3);
  });
});

/** Docker double: the run's image has pi and claude; records exec/stdin. */
class RelaunchDocker extends DockerClient {
  execCalls: Array<{ command: string[]; user?: string }> = [];
  stdinCalls: Array<{ command: string[]; input: string; user?: string }> = [];
  manifest = '# runner\nagent=pi version=1 config_sha256=none credentials=no\nagent=claude version=2 config_sha256=none credentials=no\n';
  gather = `@@summary\nlast exchanges with ${TOKEN}\n@@branch\nfeat/tk1\n@@base\norigin/main\n@@log\nabc123 half done\n@@status\n M x.ts\n@@compaction\n## Goal\nfix it\n@@decisions\n[]\n`;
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
  override async exec(_c: string, command: string[], user?: string) {
    this.execCalls.push({ command, user });
    if (command[0] === 'cat' && command[1] === '/opt/runner-agents') return { stdout: this.manifest, stderr: '', exitCode: 0 };
    if (command[3] === 'bond-handoff') return { stdout: this.gather, stderr: '', exitCode: 0 };
    if (command.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: 1 };
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdinCalls.push({ command, input, user });
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

function setup() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-relaunch-'));
  cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const db = initDatabase(':memory:');
  const docker = new RelaunchDocker();
  const hc = new FakeHcClient();
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential(TOKEN, 'octo');
  settings.setCredential('pi', JSON.stringify({ providers: { lan: { models: [{ id: 'm', contextWindow: 131072 }] } } }));
  settings.setCredential('claude', 'claude-oauth-token-value');
  const orchestrator = new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    docker,
    loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, runnerLauncher: 'pi' }),
    undefined,
    hc
  );
  return { orchestrator, docker, hc };
}

async function startedRun(o: Orchestrator) {
  const ticket = o.ticketRepo.create({ id: 'tk1', title: 'Fix the thing', repo_url: 'https://github.com/o/r.git', prompt: 'fix it', agent: 'pi', model: 'lan/m' });
  const run = o.createRun(ticket.id);
  await o.startRun(run.id);
  // The real hc client names the run's agent gru (and labels its tab); the fake one, «agent».
  const hc = (o as unknown as { hcClient: FakeHcClient }).hcClient;
  const main = hc.terminals.find((t) => t.address === o.runRepo.get(run.id)!.hc_terminal)!;
  main.name = 'gru';
  main.labels = { 'herdr.space': 's1', 'herdr.tab': 't1' };
  return { ticket, runId: run.id };
}

const events = (o: Orchestrator, runId: string) =>
  o.eventBus['eventRepo'].list({ runId }) as Array<{ type: string; payload: Record<string, unknown> }>;

describe('relaunchAgent (issue #3 P1)', () => {
  it('offers only the agents in the image with credentials', async () => {
    const { orchestrator } = setup();
    const { runId } = await startedRun(orchestrator);
    const opts = await orchestrator.relaunchOptions(runId, 'gru');
    assert.strictEqual(opts.from, 'pi');
    const by = Object.fromEntries(opts.agents.map((a) => [a.agent, a]));
    assert.strictEqual(by.pi.available, true);
    assert.strictEqual(by.claude.available, true);
    assert.strictEqual(by.codex.available, false);
    assert.match(by.codex.reason!, /imagen/);
  });

  it('replaces a stuck pi gru with claude from a redacted handoff, keeping name, folder and labels', async () => {
    const { orchestrator, docker, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    const before = orchestrator.runRepo.get(runId)!;
    orchestrator.runRepo.update(runId, { state: 'waiting', failure_reason: 'Contexto lleno' });

    const run = await orchestrator.relaunchAgent(runId, 'gru', { agent: 'claude', reason: 'contexto lleno' });

    // The handoff: written as runner, 0600 (umask), redacted, with what the agent had done.
    const wrote = docker.stdinCalls.find((c) => String(c.command.at(-1)).includes('/home/runner/.bond/handoff/'))!;
    assert.ok(wrote, 'handoff written');
    assert.strictEqual(wrote.user, 'runner');
    assert.match(wrote.command[2], /umask 077/);
    assert.ok(!wrote.input.includes(TOKEN), 'no token in the handoff');
    for (const s of ['abc123 half done', 'M x.ts', '## Goal', 'contexto lleno', 'Fix the thing']) assert.ok(wrote.input.includes(s), s);
    // claude's credential injected in this container.
    assert.ok(docker.stdinCalls.some((c) => c.command.includes('/home/runner/.claude/oauth-token')));
    // The stuck terminal ended from outside, a new one with the same name, cwd and labels.
    assert.deepStrictEqual(hc.killed, [before.hc_terminal]);
    const started = hc.terminals.at(-1)!;
    assert.strictEqual(started.name, 'gru');
    assert.strictEqual(started.cwd, '/workspace/repo');
    assert.deepStrictEqual(started.labels, { 'herdr.space': 's1', 'herdr.tab': 't1' });
    assert.strictEqual(started.argv[0], 'sh');
    assert.deepStrictEqual(started.argv.slice(3, 6), ['bond-relaunch', '/workspace/repo', 'claude/gru']);
    assert.deepStrictEqual(started.argv.slice(6, 8), ['claude', '--dangerously-skip-permissions']);
    assert.match(started.argv.at(-1)!, /lee el traspaso en \/home\/runner\/\.bond\/handoff\/.*-gru\.md/);
    // The run: back to running, its agent is now claude (the ticket keeps pi).
    assert.strictEqual(run.state, 'running');
    assert.strictEqual(run.hc_terminal, started.address);
    assert.strictEqual(run.agent_override, 'claude');
    assert.strictEqual(orchestrator.ticketRepo.get('tk1')!.agent, 'pi');
    const ev = events(orchestrator, runId).find((e) => e.type === 'agent.event' && e.payload.event === 'agent.relaunched');
    assert.ok(ev, 'agent.relaunched event');
    assert.ok(!JSON.stringify(events(orchestrator, runId)).includes(TOKEN));

    // A later nudge to an exited agent starts the run's agent (claude), not the ticket's.
    hc.terminalStates.set(run.hc_terminal!, { state: 'finished', status: null, exit_code: 0 });
    await orchestrator.nudgeRun(runId, 'sigue');
    assert.strictEqual(hc.terminals.at(-1)!.argv[0], 'claude');
  });

  it('pi as pi keeps the ticket’s model; an edited handoff is used (and redacted)', async () => {
    const { orchestrator, docker, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    // NAV-4588: the agent's program had already ended (a finished terminal) and still relaunches.
    hc.terminalStates.set(orchestrator.runRepo.get(runId)!.hc_terminal!, { state: 'finished', name: 'gru', exit_code: null });
    await orchestrator.relaunchAgent(runId, 'gru', { agent: 'pi', handoff: `mi traspaso ${TOKEN}` });
    const wrote = docker.stdinCalls.find((c) => String(c.command.at(-1)).includes('/handoff/'))!;
    assert.strictEqual(wrote.input, 'mi traspaso ***');
    const argv = hc.terminals.at(-1)!.argv;
    assert.deepStrictEqual(argv.slice(6, 9), ['pi', '--model', 'lan/m']);
    assert.ok(!docker.execCalls.some((c) => c.command[3] === 'bond-handoff'), 'no gather when the handoff comes edited');
  });

  it('refuses unknown or unavailable agents, bad names, and runs that are not active', async () => {
    const { orchestrator, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    await assert.rejects(() => orchestrator.relaunchAgent(runId, 'gru', { agent: 'gemini' }), /Unsupported agent/);
    await assert.rejects(() => orchestrator.relaunchAgent(runId, 'gru', { agent: 'codex' }), /imagen/);
    await assert.rejects(() => orchestrator.relaunchAgent(runId, '../x', { agent: 'pi' }), /Invalid agent name/);
    await assert.rejects(() => orchestrator.relaunchAgent(runId, 'kevin', { agent: 'pi' }), /No agent 'kevin'/);
    await assert.rejects(() => orchestrator.relaunchAgent(runId, 'gru', { agent: 'pi', model: 'bad model;rm' }), /Invalid model/);
    assert.strictEqual(hc.killed.length, 0, 'nothing killed on a refusal');
    orchestrator.runRepo.update(runId, { state: 'finished' });
    await assert.rejects(() => orchestrator.relaunchAgent(runId, 'gru', { agent: 'pi' }), /running, waiting or blocked/);
  });
});

describe('getClosedAgents (issue #3 P2: the panel’s «Cerrados»)', () => {
  it('lists named agents that ended and were not replaced; not generic names nor finished runs', async () => {
    const { orchestrator, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    const machine = orchestrator.runRepo.get(runId)!.hc_machine!;
    const gru = orchestrator.runRepo.get(runId)!.hc_terminal!;
    hc.terminalStates.set(gru, { state: 'finished', name: 'gru', exit_code: null });
    hc.terminals.push(
      { machine, argv: ['pi'], cwd: '/w', address: `${machine}/t2`, name: 'kevin' },
      { machine, argv: ['pi'], cwd: '/w', address: `${machine}/t3`, name: 'stuart', state: 'finished', exit_code: 0 },
      { machine, argv: ['pi'], cwd: '/w', address: `${machine}/t4`, name: 'stuart' },
      { machine, argv: ['sh'], cwd: '/w', address: `${machine}/t5`, name: 't5', state: 'finished' },
      { machine, argv: ['pi'], cwd: '/w', address: `${machine}/t6`, name: 'agent', state: 'finished' },
    );
    assert.deepStrictEqual((await orchestrator.getClosedAgents(runId)).map((c) => c.name), ['gru']);
    orchestrator.runRepo.update(runId, { state: 'finished' });
    assert.deepStrictEqual(await orchestrator.getClosedAgents(runId), []);
    await assert.rejects(() => orchestrator.getClosedAgents('nope'), /not found/);
  });
});
