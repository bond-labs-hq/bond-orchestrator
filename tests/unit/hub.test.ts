import { describe, it } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, ValidationError } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { canTransition } from '../../src/core/state-machine.ts';
import { assertHubPushTarget, PushNotAllowedError } from '../../src/core/delivery.ts';
import {
  agentGaps,
  buildHubLocalToml,
  fixedGaps,
  isSafeRepoPath,
  parseAgentAnswer,
  parseHubToml,
  setRepoUrlInHubToml,
  agentesFailureMatters,
  HubTomlError,
  type HubProbe,
} from '../../src/core/hub.ts';
import { HubSession } from '../../src/core/hub-session.ts';
import type { Ticket } from '../../src/types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The hub.toml of bond-hub (P5's real example): two symlinked repos with url.
const BOND_HUB = `name = "bond-hub"
base = "main"

[repos.bond]
url   = "https://github.com/bond-labs-hq/bond.git"
path  = "repos/bond"
base  = "main"
link  = "symlink"

[repos.bond-orchestrator]
url   = "https://github.com/bond-labs-hq/bond-orchestrator.git"
path  = "repos/bond-orchestrator"
base  = "main"
link  = "symlink"
description = "the app # not a comment inside quotes"
`;

describe('P5 hub.toml', () => {
  it('reads the repos bond writes', () => {
    const hub = parseHubToml(BOND_HUB);
    assert.strictEqual(hub.name, 'bond-hub');
    assert.strictEqual(hub.base, 'main');
    assert.deepStrictEqual(hub.repos.map((r) => [r.name, r.path, r.url, r.link]), [
      ['bond', 'repos/bond', 'https://github.com/bond-labs-hq/bond.git', 'symlink'],
      ['bond-orchestrator', 'repos/bond-orchestrator', 'https://github.com/bond-labs-hq/bond-orchestrator.git', 'symlink'],
    ]);
  });

  it('reads a repo without url and defaults path, base and link', () => {
    const hub = parseHubToml('name = "h"\n[repos.front]\n');
    assert.deepStrictEqual(hub.repos[0], { name: 'front', path: 'repos/front', url: null, base: 'main', link: 'submodule' });
  });

  it('rejects paths that leave the hub and odd names (the orchestrator builds paths from them)', () => {
    for (const bad of ['../etc', '/etc', 'repos/../../x', 'repos/a b', 'a\\b', '.']) {
      assert.strictEqual(isSafeRepoPath(bad), false, bad);
    }
    assert.throws(() => parseHubToml('[repos.x]\npath = "../../root"\n'), HubTomlError);
    assert.throws(() => parseHubToml('[repos."../x"]\n'), HubTomlError);
    assert.throws(() => parseHubToml('[repos.a]\npath = "p"\n[repos.b]\npath = "p"\n'), /two repos/);
    assert.throws(() => parseHubToml('[repos.a]\nbase = "-x"\n'), /invalid base/);
  });

  it('writes the container hub.local.toml', () => {
    const text = buildHubLocalToml([{ name: 'bond', source: '/workspace/repos/bond' }]);
    assert.match(text, /\[repos\.bond\]\nsource = "\/workspace\/repos\/bond"/);
  });

  it('sets a url in a repo table, adding or replacing it', () => {
    const src = 'name = "h"\n\n[repos.a]\npath = "repos/a"\n\n[repos.b]\nurl = "https://github.com/o/old.git"\n';
    const added = setRepoUrlInHubToml(src, 'a', 'https://github.com/o/a.git');
    assert.strictEqual(parseHubToml(added).repos[0].url, 'https://github.com/o/a.git');
    assert.strictEqual(parseHubToml(added).repos[1].url, 'https://github.com/o/old.git');
    const replaced = setRepoUrlInHubToml(src, 'b', 'https://github.com/o/b.git');
    assert.strictEqual(parseHubToml(replaced).repos[1].url, 'https://github.com/o/b.git');
    assert.throws(() => setRepoUrlInHubToml(src, 'a', 'https://evil.example/a.git'), HubTomlError);
    assert.throws(() => setRepoUrlInHubToml(src, 'zzz', 'https://github.com/o/z.git'), /no \[repos\.zzz\]/);
  });
});

describe('P5 hub analysis (fixed checks and the hub agent)', () => {
  const hub = parseHubToml(
    'name = "h"\n[repos.a]\nurl = "https://github.com/o/a.git"\n[repos.b]\n[repos.c]\nurl = "git@gitlab.com:o/c.git"\n' +
      '[repos.d]\nurl = "https://github.com/o/d.git"\n[repos.e]\nurl = "https://github.com/o/e.git"\nbase = "dev"\n'
  );
  const probe = (over: Partial<HubProbe> = {}): HubProbe => ({
    hub,
    inaccessible: { d: 'Repository not found' },
    missingBases: ['e'],
    missingAgents: ['codex'],
    checkFailures: ['h: cambios: 1 cambio(s) sin commitear'],
    proposedUrls: { b: 'https://github.com/o/b.git' },
    ...over,
  });

  it('turns each problem into a gap, with a fix only where bond-app can apply one', () => {
    const gaps = fixedGaps(probe());
    const byKind = Object.fromEntries(gaps.map((g) => [g.kind, g]));
    assert.deepStrictEqual(Object.keys(byKind).sort(), [
      'agent_missing', 'base_missing', 'hub_check', 'repo_inaccessible', 'repo_without_url', 'unsupported_url',
    ]);
    assert.deepStrictEqual(byKind.repo_without_url.fix, { action: 'set_url', name: 'b', url: 'https://github.com/o/b.git' });
    assert.strictEqual(byKind.unsupported_url.fix, null);
    assert.strictEqual(byKind.repo_inaccessible.repo, 'd');
    assert.strictEqual(byKind.base_missing.repo, 'e');
    assert.strictEqual(new Set(gaps.map((g) => g.id)).size, gaps.length);
  });

  it('a repo without url and no readable proposal has no automatic fix', () => {
    const gap = fixedGaps(probe({ proposedUrls: {} })).find((g) => g.kind === 'repo_without_url');
    assert.strictEqual(gap?.fix, null);
  });

  it('a complete hub gives no gaps', () => {
    const ok = parseHubToml('[repos.a]\nurl = "https://github.com/o/a.git"\n');
    assert.deepStrictEqual(fixedGaps({ hub: ok, inaccessible: {}, missingBases: [], missingAgents: [], checkFailures: [], proposedUrls: {} }), []);
  });

  it('reads the last JSON line of the agent and ignores the rest', () => {
    const out = 'Thinking...\n{"not": "this"}\nAnswer:\n{"ready": false, "missing": [{"name": "x", "url": "https://github.com/o/x.git", "why": "the story says so"}], "summary": "falta x"}\n';
    const a = parseAgentAnswer(out);
    assert.deepStrictEqual(a, { ready: false, missing: [{ name: 'x', url: 'https://github.com/o/x.git', why: 'the story says so' }], summary: 'falta x' });
    assert.strictEqual(parseAgentAnswer('no json here'), null);
    assert.strictEqual(parseAgentAnswer('{"ready": "yes"}'), null);
    // ready with missing repos is not ready
    assert.strictEqual(parseAgentAnswer('{"ready": true, "missing": [{"name": "y"}]}')?.ready, false);
  });

  it('the agent\'s missing repos become gaps; a GitHub url gives `bond hub add`; repos already there are not missing', () => {
    const gaps = agentGaps(
      {
        ready: false,
        missing: [
          { name: 'x', url: 'https://github.com/o/x.git', why: 'w' },
          { name: 'nourl', url: null, why: 'w' },
          { name: 'evil', url: 'https://evil.example/o/e.git', why: 'w' },
          { name: 'a', url: 'https://github.com/o/a.git', why: 'already in the hub' },
        ],
        summary: '',
      },
      hub,
      5
    );
    assert.deepStrictEqual(gaps.map((g) => [g.id, g.repo, g.fix?.action ?? null]), [
      ['g6', 'x', 'hub_add'],
      ['g7', 'nourl', null],
      ['g8', 'evil', null],
    ]);
  });

  it('an Azure Repos url the agent names is a `bond hub add` fix too', () => {
    const url = 'https://dev.azure.com/acme/NAVIS/_git/config-back';
    const gaps = agentGaps({ ready: false, missing: [{ name: 'config-back', url, why: 'w' }], summary: '' }, hub, 0);
    assert.deepStrictEqual(gaps.map((g) => [g.repo, g.fix]), [['config-back', { action: 'hub_add', name: 'config-back', url, base_branch: 'main' }]]);
    const noUrl = agentGaps({ ready: false, missing: [{ name: 'x', url: null, why: 'w' }], summary: '' }, hub, 0);
    assert.doesNotMatch(noUrl[0].message, /GitHub/);
  });
});

describe('P5 ticket layout and migration', () => {
  it('a ticket is a single repo, a list of repos or an existing hub, exactly one', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    const single = repo.create({ title: 's', repo_url: 'https://github.com/o/a.git' });
    assert.strictEqual(single.mode, 'single');
    assert.deepStrictEqual(single.repos, [{ url: 'https://github.com/o/a.git', base_branch: 'main' }]);

    const one = repo.create({ title: 'l1', repos: [{ url: 'https://github.com/o/a.git', base_branch: 'dev' }] });
    assert.strictEqual(one.mode, 'single');
    assert.strictEqual(one.base_branch, 'dev');

    const list = repo.create({ title: 'l2', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git', agent: 'pi' }] });
    assert.strictEqual(list.mode, 'hub');
    assert.strictEqual(list.repos[1].agent, 'pi');

    const hub = repo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git', hub_base: 'trunk' });
    assert.strictEqual(hub.mode, 'hub');
    assert.strictEqual(hub.hub_base, 'trunk');
    assert.deepStrictEqual(hub.repos, []);

    assert.throws(() => repo.create({ title: 'x' }), /exactly one/);
    assert.throws(() => repo.create({ title: 'x', repo_url: 'https://github.com/o/a.git', hub_url: 'https://github.com/o/h.git' }), /exactly one/);
    assert.throws(() => repo.create({ title: 'x', repos: [] }), /1 to 8/);
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/O/A' }] }), /twice/);
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://gitlab.com/o/a.git' }] }), /Invalid repos\[0\]\.url/);
    assert.throws(() => repo.create({ title: 'x', hub_url: 'file:///etc' }), /Invalid hub_url/);
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o/a.git', agent: 'evil' }] }), /agent/);
    // The run's branch cannot be any base of the session.
    assert.throws(
      () => repo.create({ title: 'x', target_branch: 'dev', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git', base_branch: 'dev' }] }),
      /must differ/
    );
  });

  it('an old database: its one-repo tickets read as a list of one', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p5-mig-'));
    const dbPath = path.join(tmp, 'old.sqlite');
    try {
      const old = new DatabaseSync(dbPath);
      old.exec(`CREATE TABLE tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, repo_url TEXT NOT NULL,
        base_branch TEXT NOT NULL DEFAULT 'main', target_branch TEXT NOT NULL, budget_usd REAL NOT NULL DEFAULT 1.0,
        timeout_minutes INTEGER NOT NULL DEFAULT 20, agent TEXT NOT NULL DEFAULT 'pi', model TEXT, prompt TEXT,
        verify_commands TEXT, status TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO tickets (id, title, repo_url, base_branch, target_branch, created_at, updated_at)
        VALUES ('t1', 'old', 'https://github.com/o/a.git', 'dev', 'feat/t1', '2026-11-10', '2026-11-10');`);
      old.close();
      const repo = new TicketRepository(initDatabase(dbPath));
      const t = repo.get('t1')!;
      assert.strictEqual(t.mode, 'single');
      assert.deepStrictEqual(t.repos, [{ url: 'https://github.com/o/a.git', base_branch: 'dev' }]);
      // Changing it to a hub replaces the whole layout.
      const moved = repo.update('t1', { hub_url: 'https://github.com/o/hub.git' })!;
      assert.strictEqual(moved.mode, 'hub');
      assert.strictEqual(moved.repo_url, 'https://github.com/o/hub.git');
      assert.throws(() => repo.update('t1', { base_branch: 'x' }), /single-repo/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P5 run states and the orchestrator guards', () => {
  it('analyzing sits between queued and running; a hub_incomplete run goes back to analyzing', () => {
    assert.ok(canTransition('queued', 'analyzing'));
    assert.ok(canTransition('analyzing', 'running'));
    assert.ok(canTransition('analyzing', 'blocked'));
    assert.ok(canTransition('analyzing', 'failed'));
    assert.ok(canTransition('blocked', 'analyzing'));
    assert.ok(!canTransition('analyzing', 'pr_ready'));
    assert.ok(!canTransition('ready', 'analyzing'));
  });

  function orchestrator() {
    const db = initDatabase(':memory:');
    const runRepo = new RunRepository(db);
    return new Orchestrator(
      new TicketRepository(db), runRepo, new SettingsRepository(db), new EventBus(new EventRepository(db)),
      new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'p5-unit' }),
      async () => {}, new FakeHcClient() as never
    );
  }

  it('approving fixes needs a run blocked by an incomplete hub with a fix to apply', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    await assert.rejects(o.approveHubFixes(run.id), ValidationError);
    const analysis = {
      status: 'gaps' as const, hub: 'h', created: false, repos: [], warnings: [], agent_summary: null, checked_at: 'x',
      gaps: [{ id: 'g1', kind: 'unsupported_url' as const, repo: 'c', message: 'm', fix: null }],
    };
    o.runRepo.update(run.id, { state: 'blocked', failure_reason: 'hub_incomplete', hub_analysis: analysis });
    assert.deepStrictEqual(o.runRepo.get(run.id)!.hub_analysis, analysis, 'the analysis is stored on the run');
    await assert.rejects(o.approveHubFixes(run.id), /no propone arreglos/);
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'blocked', 'nothing changed');
  });

  it('«Seguir sin ellos» starts the team only when every gap is the hub agent\'s opinion', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    await assert.rejects(o.proceedHub(run.id), /bloqueado por un hub incompleto/);
    const base = { status: 'gaps' as const, hub: 'h', created: false, repos: [], warnings: [], agent_summary: 'solo contexto', checked_at: 'x' };
    const fixedGap = { ...base, gaps: [{ id: 'g1', kind: 'unsupported_url' as const, repo: 'c', message: 'url rara', fix: null }] };
    o.runRepo.update(run.id, { state: 'blocked', failure_reason: 'hub_incomplete', hub_analysis: fixedGap });
    await assert.rejects(o.proceedHub(run.id), /arreglar antes: url rara/);
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'blocked', 'nothing changed');

    const opinion = { ...base, gaps: [{ id: 'g1', kind: 'missing_repo' as const, repo: 'ctx', message: 'falta ctx', fix: null }] };
    o.runRepo.update(run.id, { hub_analysis: opinion });
    const launched: unknown[] = [];
    (o as unknown as Record<string, unknown>).launchHubTeam = async (id: string, a: unknown) => {
      launched.push(a);
      return o.runRepo.update(id, { state: 'running', failure_reason: null })!;
    };
    const after = await o.proceedHub(run.id);
    assert.strictEqual(after.state, 'running');
    assert.deepStrictEqual(launched, [opinion], 'the team starts with the stored analysis');
  });

  it('a hub run without its analysis blocks the delivery instead of pushing anything', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git' }] });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'running', container_name: 'c' });
    const done = await o.deliverRun(run.id);
    assert.strictEqual(done.state, 'blocked');
    assert.match(String(done.failure_reason), /no hub analysis/);
  });

  it('a hub ticket cannot start without cloning (skipClone is only for single-repo test runs)', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    await assert.rejects(o.startRunForTest(run.id, { skipClone: true }), ValidationError);
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'ready', 'refused before creating anything');
  });
});

describe('P5 review fixes', () => {
  function orchestrator(over: Record<string, unknown> = {}) {
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential('ghp_faketoken1234567890abcdef', 'o');
    return new Orchestrator(
      new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)),
      new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'p5-unit', analysisCommand: 'off', ...over }),
      async () => {}, new FakeHcClient() as never
    );
  }
  const gapsWithFix = {
    status: 'gaps' as const, hub: 'h', created: false, repos: [], warnings: [], agent_summary: null, checked_at: 'x',
    gaps: [{ id: 'g1', kind: 'repo_without_url' as const, repo: 'b', message: 'm', fix: { action: 'set_url' as const, name: 'b', url: 'https://github.com/o/b.git' } }],
  };

  it('H1: while fixes are applied, the periodic sweep does not start a second analysis', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'blocked', failure_reason: 'hub_incomplete', hub_analysis: gapsWithFix, container_name: 'c' });
    const started: string[] = [];
    const anyO = o as unknown as Record<string, unknown>;
    anyO.startAnalysis = (id: string) => { started.push(id); return Promise.resolve(o.runRepo.get(id)); };
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    anyO.hubSessionOf = () => ({ applyFixes: async () => { await gate; return { applied: ['url de b'], failed: [] }; } });
    const approving = o.approveHubFixes(run.id);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'analyzing');
    (anyO.resumeStrandedAnalyses as () => void).call(o);
    assert.deepStrictEqual(started, [], 'no stray analysis while the fixes are applied');
    await assert.rejects(o.approveHubFixes(run.id), ValidationError, 'a second approval is refused');
    release();
    await approving;
    assert.deepStrictEqual(started, [run.id], 'exactly one analysis after the fixes');
  });

  it('issue #9: when no fix applies, the run stays blocked and says why (no analysis in vain)', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'blocked', failure_reason: 'hub_incomplete', hub_analysis: gapsWithFix, container_name: 'c' });
    const started: string[] = [];
    const anyO = o as unknown as Record<string, unknown>;
    anyO.startAnalysis = (id: string) => { started.push(id); return Promise.resolve(o.runRepo.get(id)); };
    anyO.hubSessionOf = () => ({ applyFixes: async () => ({ applied: [], failed: ['b: sin credencial para este host u organización'] }) });
    await assert.rejects(o.approveHubFixes(run.id), /No se pudo aplicar ningún arreglo: b: sin credencial para este host u organización/);
    const after = o.runRepo.get(run.id)!;
    assert.deepStrictEqual([after.state, after.failure_reason], ['blocked', 'hub_incomplete']);
    assert.deepStrictEqual(started, [], 'no analysis that would find the same gaps');
  });

  it('H2: a listed repo the created hub could not add is a gap, not silently dropped', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git' }] });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { container_name: 'c' });
    const anyO = o as unknown as Record<string, unknown>;
    anyO.hubSessionOf = () => ({
      sync: async () => null,
      check: async () => ({ failures: [], warnings: [] }),
      readHubToml: async () => parseHubToml('name = "h"\n[repos.a]\nurl = "https://github.com/o/a.git"\npath = "repos/a"\nlink = "symlink"\n'),
      // only repos/a is there
      runner: async (cmd: string[]) => ({ stdout: '', stderr: '', exitCode: cmd.includes('/workspace/hub/repos/b/.git') ? 1 : 0 }),
      missingAgents: async () => [],
    });
    anyO.mountFailures = new Map([[run.id, { b: 'Repository not found' }]]);
    o.github.canReadRepo = async () => false;
    const analysis = await o.analyzeHub(run.id);
    const gap = analysis.gaps.find((g) => g.repo === 'b');
    assert.strictEqual(gap?.kind, 'repo_inaccessible');
    assert.match(gap!.message, /Repository not found/);
    assert.strictEqual(analysis.status, 'gaps');
  });

  it('M3: a url that cannot name a repo is a gap without a fix, not a failed run', () => {
    const gaps = agentGaps({ ready: false, missing: [{ name: 'x', url: 'https://github.com/o/.github', why: 'w' }], summary: '' }, parseHubToml(''), 0);
    assert.strictEqual(gaps.length, 1);
    assert.strictEqual(gaps[0].fix, null);
  });

  it('M3: ticket repos need distinct derivable names', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o1/api.git' }, { url: 'https://github.com/o2/api' }] }), /twice/);
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o/.github' }, { url: 'https://github.com/o/b' }] }), /cannot name/);
  });

  it('per-repo agents (user, 2026-11-11): allowed, but only agents the runner image carries', () => {
    const repo = new TicketRepository(initDatabase(':memory:'), { imageAgents: ['pi', 'codex'] });
    const t = repo.create({ title: 'x', agent: 'pi', repos: [{ url: 'https://github.com/o/a' }, { url: 'https://github.com/o/b', agent: 'codex' }] });
    assert.strictEqual(t.repos[1].agent, 'codex');
    assert.throws(() => repo.create({ title: 'x', agent: 'pi', repos: [{ url: 'https://github.com/o/a' }, { url: 'https://github.com/o/b', agent: 'claude' }] }), /has no claude/);
    assert.throws(() => repo.create({ title: 'x', agent: 'claude', hub_url: 'https://github.com/o/hub' }), /has no claude/);
    const h = repo.create({ title: 'h', agent: 'pi', hub_url: 'https://github.com/o/hub', repo_agents: { front: 'codex' } });
    assert.deepStrictEqual(h.repo_agents, { front: 'codex' });
    assert.throws(() => repo.create({ title: 'h', hub_url: 'https://github.com/o/hub', repo_agents: { front: 'claude' } }), /has no claude/);
    assert.throws(() => repo.create({ title: 'h', hub_url: 'https://github.com/o/hub', repo_agents: { '../x': 'pi' } }), /invalid repo name/);
    assert.throws(() => repo.create({ title: 'l', repos: [{ url: 'https://github.com/o/a' }, { url: 'https://github.com/o/b' }], repo_agents: { a: 'pi' } }), /existing hub/);
    // A single-repo ticket keeps P3/P4's rules (any supported agent).
    assert.strictEqual(repo.create({ title: 's', agent: 'claude', repo_url: 'https://github.com/o/a' }).agent, 'claude');
  });

  it('M5: a partial PATCH keeps the rest of the layout', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    const s = repo.create({ title: 's', repo_url: 'https://github.com/o/a.git', base_branch: 'dev' });
    assert.strictEqual(repo.update(s.id, { repo_url: 'https://github.com/o/b.git' })!.base_branch, 'dev');
    const h = repo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git', hub_base: 'trunk' });
    const moved = repo.update(h.id, { hub_base: 'next' })!;
    assert.strictEqual(moved.hub_url, 'https://github.com/o/hub.git');
    assert.strictEqual(moved.hub_base, 'next');
    assert.strictEqual(repo.update(h.id, { hub_url: 'https://github.com/o/hub2.git' })!.hub_base, 'next');
    assert.throws(() => repo.update(s.id, { hub_base: 'x' }), /only applies/);
  });
});

describe('P5 second half', () => {
  function orchestrator() {
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential('ghp_faketoken1234567890abcdef', 'o');
    settings.setCredential('pi', '{"providers":{"x":{"apiKey":"SECRET"}}}', 'x');
    return new Orchestrator(
      new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)),
      new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'p5-unit', analysisCommand: null }),
      async () => {}, new FakeHcClient() as never
    );
  }
  const HUB = 'name = "h"\n[repos.a]\nurl = "https://github.com/o/a.git"\npath = "repos/a"\n[repos.b]\nurl = "https://github.com/o/b.git"\npath = "repos/b"\n';

  it('M-1: the hub agent runs before any team credential, with its own throwaway HOME', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git', agent: 'pi', model: 'x/m' });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'analyzing', container_name: 'c', hc_machine: 'bond-x' });
    const log: string[] = [];
    (o.dockerClient as unknown as Record<string, unknown>).injectStdin = async (_c: string, cmd: string[]) => {
      const last = cmd[cmd.length - 1];
      log.push(last.includes('gitSetupInContainer') ? 'git setup' : `write ${last}`);
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    (o as unknown as Record<string, unknown>).hubSessionOf = () => ({
      sync: async () => null,
      check: async () => ({ failures: [], warnings: [] }),
      readHubToml: async () => parseHubToml(HUB),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      missingAgents: async () => [],
      makePrivateDir: async (d: string) => { log.push(`mkdir ${d}`); },
      removeDir: async (d: string) => { log.push(`rm ${d}`); },
      runAgent: async (_argv: string[], _p: string, _t: number, home: string) => {
        log.push(`agent HOME=${home}`);
        return { stdout: '{"ready": true, "missing": [], "summary": "ok"}', stderr: '', exitCode: 0 };
      },
      launchTeam: async () => { log.push('team'); return 'bond-x/t1'; },
    });
    o.github.canReadRepo = async () => false;
    await (o as unknown as { startAnalysis(id: string): Promise<unknown> }).startAnalysis(run.id);
    const home = log.find((l) => l.startsWith('mkdir '))!.slice(6);
    assert.ok(home.startsWith('/tmp/bond-app-analysis-'), home);
    assert.deepStrictEqual(log, [
      `mkdir ${home}`,
      `write ${home}/.pi/agent/models.json`,
      `agent HOME=${home}`,
      `rm ${home}`,
      'write /home/runner/.pi/agent/models.json',
      // plan bond-app-azure-jira P0: the agent env arrives with the team, never before.
      'write /home/runner/.config/bond-app/agent-env.sh',
      'write /home/runner/.config/bond-app/via.sh',
      // Git with the person's identity and credentials: also with the team, after the analysis.
      'git setup',
      'team',
    ]);
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'running');
  });

  it('M-3: "not ready" with no repo named is a gap with the agent\'s reason', () => {
    const gaps = agentGaps({ ready: false, missing: [], summary: 'faltan los docs de la API' }, parseHubToml(HUB), 2);
    assert.strictEqual(gaps.length, 1);
    assert.strictEqual(gaps[0].kind, 'agent_not_ready');
    assert.match(gaps[0].message, /faltan los docs/);
    assert.deepStrictEqual(agentGaps({ ready: true, missing: [], summary: '' }, parseHubToml(HUB), 0), []);
  });

  it('M-4: an agentes failure matters only when it names the team agent of that repo', () => {
    const detail = 'no están instalados: claude, copilot, codex';
    assert.strictEqual(agentesFailureMatters(detail, 'pi'), false);
    assert.strictEqual(agentesFailureMatters(detail, 'codex'), true);
    assert.strictEqual(agentesFailureMatters('something else', 'pi'), true, 'unparseable: fail closed');
  });

  it('L-1: a hub repo path never lands on the hub\'s own files', () => {
    for (const p of ['.git', '.bond/x', 'hub.toml', 'docs']) assert.strictEqual(isSafeRepoPath(p), false, p);
    assert.strictEqual(isSafeRepoPath('front'), true);
  });

  it('per repo: only the run\'s repos, only its branch, never a repo\'s base', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    const t = repo.create({ title: 'h', id: 't9', hub_url: 'https://github.com/o/hub.git' });
    const urls = ['https://github.com/o/a.git', 'https://github.com/o/hub.git'];
    assert.doesNotThrow(() => assertHubPushTarget(t, urls, 'https://github.com/O/A', 'feat/t9', 'main'));
    assert.throws(() => assertHubPushTarget(t, urls, 'https://github.com/o/other.git', 'feat/t9', 'main'), PushNotAllowedError);
    assert.throws(() => assertHubPushTarget(t, urls, 'https://github.com/o/a.git', 'main', 'main'), PushNotAllowedError);
    assert.throws(() => assertHubPushTarget(t, urls, 'https://github.com/o/a.git', 'feat/other', 'main'), PushNotAllowedError);
    assert.throws(() => assertHubPushTarget(t, urls, 'https://gitlab.com/o/a.git', 'feat/t9', 'main'), PushNotAllowedError);
    const same = repo.create({ title: 'h2', id: 't8', hub_url: 'https://github.com/o/hub.git', target_branch: 'dev' });
    assert.throws(() => assertHubPushTarget(same, urls, 'https://github.com/o/a.git', 'dev', 'dev'), /base branch/);
  });

  it('delivery per repo: a failing repo blocks naming it; the retry does not push or open the others again', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ id: 'tk', title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    const analysis = {
      status: 'ready' as const, hub: 'h', created: false, warnings: [], agent_summary: null, checked_at: 'x', gaps: [],
      repos: parseHubToml(HUB).repos,
    };
    o.runRepo.update(run.id, { state: 'running', container_name: 'c', hub_analysis: analysis });
    const pushes: string[] = [];
    const prs: string[] = [];
    let bFails = true;
    const anyDocker = o.dockerClient as unknown as Record<string, unknown>;
    anyDocker.exec = async (_c: string, cmd: string[]) => {
      if (cmd[0] === 'sh' && cmd[3] === 'bond-commit') {
        const repoName = String(cmd[cmd.length - 2]).split('/').pop();
        return { stdout: `head=${(repoName === 'a' ? 'a' : 'b').repeat(40)}`, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    anyDocker.injectStdin = async (_c: string, cmd: string[]) => {
      const url = cmd[4];
      pushes.push(url);
      if (url.includes('/b.git') && bFails) return { stdout: 'runner-push: the branch changes .github/workflows: x.yml', stderr: '', exitCode: 8 };
      if (url.includes('/hub.git')) return { stdout: 'runner-push: nothing to deliver', stderr: '', exitCode: 7 };
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    };
    (o as unknown as Record<string, unknown>).hubSessionOf = () => ({
      worktreeOf: async (dir: string) => (dir === '/workspace/hub' ? null : `/wt/${dir.split('/').pop()}`),
      hasBranch: async () => true,
      bundleBranch: async () => 'c'.repeat(40),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    o.github.openPullRequest = async (_tok: string, url: string) => {
      prs.push(url);
      return { number: prs.length, url: `${url}/pull/${prs.length}`, created: true };
    };

    const first = await o.deliverRun(run.id);
    assert.strictEqual(first.state, 'blocked');
    assert.match(String(first.failure_reason), /delivery_failed: b: not pushed: .*workflows/);
    assert.strictEqual(first.repo_states!.a.status, 'pr_opened');
    assert.strictEqual(first.repo_states!.b.status, 'failed');
    assert.strictEqual(first.repo_states!._hub_.status, 'no_changes', 'the hub adds nothing: no PR');
    assert.deepStrictEqual(prs, ['https://github.com/o/a.git']);

    // The person fixes it (nudge stubbed to only move the run back) and delivers again.
    o.runRepo.update(run.id, { state: 'running' });
    bFails = false;
    pushes.length = 0;
    const second = await o.deliverRun(run.id);
    assert.strictEqual(second.state, 'finished');
    assert.deepStrictEqual(pushes, ['https://github.com/o/b.git'], 'a and the hub are not pushed again');
    assert.deepStrictEqual(prs, ['https://github.com/o/a.git', 'https://github.com/o/b.git']);
    assert.strictEqual(second.repo_states!.b.pr_number, 2);
    assert.strictEqual(o.ticketRepo.get(t.id)!.status, 'finished');
  });

  it('delivery: PR Ready only when every repo with changes has its PR (a PR failure leaves it pushed and blocks)', async () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ id: 'tk2', title: 'h', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git' }] });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, {
      state: 'running', container_name: 'c',
      hub_analysis: { status: 'ready', hub: 'h', created: true, warnings: [], agent_summary: null, checked_at: 'x', gaps: [], repos: parseHubToml(HUB).repos },
    });
    const anyDocker = o.dockerClient as unknown as Record<string, unknown>;
    anyDocker.exec = async () => ({ stdout: `head=${'d'.repeat(40)}`, stderr: '', exitCode: 0 });
    let pushCount = 0;
    anyDocker.injectStdin = async () => { pushCount++; return { stdout: '', stderr: '', exitCode: 0 }; };
    (o as unknown as Record<string, unknown>).hubSessionOf = () => ({
      worktreeOf: async (dir: string) => `/wt/${dir.split('/').pop()}`,
      hasBranch: async () => true,
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    });
    let prFails = true;
    o.github.openPullRequest = async (_t: string, url: string) => {
      if (url.includes('/b.git') && prFails) throw new Error('GitHub refused the pull request: HTTP 502');
      return { number: 7, url: `${url}/pull/7`, created: true };
    };
    const first = await o.deliverRun(run.id);
    assert.strictEqual(first.state, 'blocked');
    assert.strictEqual(first.repo_states!.b.status, 'pushed');
    assert.ok(!('_hub_' in first.repo_states!), 'a created hub has no remote to deliver');
    o.runRepo.update(run.id, { state: 'running' });
    prFails = false;
    const before = pushCount;
    const second = await o.deliverRun(run.id);
    assert.strictEqual(second.state, 'finished');
    assert.strictEqual(pushCount, before, 'b was already pushed: only its PR is opened');
  });
});

describe('P5 review L-2: a restart during the team launch', () => {
  const HUB2 = 'name = "h"\n[repos.a]\nurl = "https://github.com/o/a.git"\npath = "repos/a"\n';
  function setup(hcTerminal: string | null, teamIsOpen: boolean) {
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential('ghp_faketoken1234567890abcdef', 'o');
    const o = new Orchestrator(
      new TicketRepository(db), new RunRepository(db), settings, new EventBus(new EventRepository(db)),
      new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'p5-unit', analysisCommand: 'off' }),
      async () => {}, new FakeHcClient() as never
    );
    const t = o.ticketRepo.create({ title: 'h', hub_url: 'https://github.com/o/hub.git' });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'analyzing', container_name: 'c', hc_machine: 'bond-x', hc_terminal: hcTerminal });
    (o.dockerClient as unknown as Record<string, unknown>).injectStdin = async () => ({ stdout: '', stderr: '', exitCode: 0 });
    o.hcClient.getTerminal = async () => ({ state: 'live', status: null, exit_code: null });
    const launches: string[] = [];
    (o as unknown as Record<string, unknown>).hubSessionOf = () => ({
      sync: async () => null,
      check: async () => ({ failures: [], warnings: [] }),
      readHubToml: async () => parseHubToml(HUB2),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      missingAgents: async () => [],
      teamOpen: async () => teamIsOpen,
      launchTeam: async (_hc: unknown, _m: string, _t: unknown, _r: unknown, opts: { onTerminal?: (a: string) => void }) => {
        opts.onTerminal?.('bond-x/t2');
        launches.push('launch');
        return 'bond-x/t2';
      },
    });
    o.github.canReadRepo = async () => false;
    return { o, run, launches };
  }

  it('the team already open is kept, not launched again', async () => {
    const { o, run, launches } = setup('bond-x/t1', true);
    await (o as unknown as { startAnalysis(id: string): Promise<unknown> }).startAnalysis(run.id);
    assert.deepStrictEqual(launches, []);
    const after = o.runRepo.get(run.id)!;
    assert.strictEqual(after.state, 'running');
    assert.strictEqual(after.hc_terminal, 'bond-x/t1');
  });

  it('without an open team it launches, storing the terminal as soon as it exists', async () => {
    const { o, run, launches } = setup(null, false);
    await (o as unknown as { startAnalysis(id: string): Promise<unknown> }).startAnalysis(run.id);
    assert.deepStrictEqual(launches, ['launch']);
    assert.strictEqual(o.runRepo.get(run.id)!.hc_terminal, 'bond-x/t2');
  });
});

describe('M-2 (security): orchestrator prompt writing via literal stdin without heredoc injection', () => {
  it('writes the prompt file with exact story containing EOF and shell metacharacters without heredoc execution', async () => {
    const stdinCalls: Array<{ cmd: string[]; input: string; user?: string }> = [];
    const execCalls: Array<{ cmd: string[]; user?: string }> = [];

    const fakeDocker = {
      exec: async (_c: string, cmd: string[], user?: string) => {
        execCalls.push({ cmd, user });
        if (cmd.includes('herdr') && cmd.includes('pane') && cmd.includes('list')) {
          return { stdout: JSON.stringify({ result: { panes: [{ pane_id: 'w1:p1' }] } }), stderr: '', exitCode: 0 };
        }
        if (cmd.includes('cat') && cmd.some((a) => a.includes('bond.toml'))) {
          return { stdout: '[agent]\ndefault = "pi"', stderr: '', exitCode: 0 };
        }
        if (cmd.some((a) => a.includes('bond team status'))) {
          return { stdout: JSON.stringify([{ branch: 'feat/test-m2', agent: 'pi' }]), stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      injectStdin: async (_c: string, cmd: string[], input: string, user?: string) => {
        stdinCalls.push({ cmd, input, user });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    } as unknown as DockerClient;

    const fakeHc = {
      startTerminal: async () => 'bond-x/t1',
    };

    const session = new HubSession(fakeDocker, 'test-ctr');
    const maliciousStory = 'Line 1\nEOF\n; rm -rf /workspace\n`touch /tmp/injected`\n$(cat /etc/shadow)\nEOF\nLine 2';
    const ticket: Ticket = {
      id: 't-m2-sec',
      title: 'Security M-2 Test',
      story: maliciousStory,
      target_branch: 'feat/test-m2',
      agent: 'pi',
      mode: 'hub',
      repo_url: '',
      base_branch: '',
      repo_agents: {},
      budget_usd: 1,
      timeout_minutes: 20,
      status: 'ready',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      repos: [],
      verify_commands: [],
      bondify: true,
    };

    const terminal = await session.launchTeam(fakeHc as any, 'test-machine', ticket, [
      { name: 'repo-1', path: 'repos/repo-1', url: 'https://github.com/o/r1.git', base: 'main', link: 'symlink' },
    ], { pollMs: 10, waitMs: 50 });

    assert.strictEqual(terminal, 'bond-x/t1');

    // Verify injectStdin was used to write the prompt file literals
    const promptCall = stdinCalls.find((c) => c.cmd.some((a) => a.includes('orchestrator-prompt.txt')));
    assert.ok(promptCall, 'orchestrator-prompt.txt was written via injectStdin');
    assert.ok(promptCall.input.includes(maliciousStory), 'prompt file contains the exact malicious story verbatim');
    assert.strictEqual(promptCall.cmd.some((a) => a.includes('<<')), false, 'no heredoc syntax (<<) in write command');
    assert.strictEqual(promptCall.cmd.some((a) => a.includes('EOF')), false, 'no EOF marker in write command');

    // Verify no exec call evaluated the story as shell command
    const injectedExec = execCalls.find((c) => c.cmd.some((a) => a.includes('rm -rf /workspace') || a.includes('/tmp/injected')));
    assert.strictEqual(injectedExec, undefined, 'malicious story was never executed as shell command');
  });
});
