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
import {
  agentGaps,
  buildHubLocalToml,
  fixedGaps,
  isSafeRepoPath,
  parseAgentAnswer,
  parseHubToml,
  setRepoUrlInHubToml,
  HubTomlError,
  type HubProbe,
} from '../../src/core/hub.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The hub.toml of bond-hub (P5's real example): two symlinked repos with url.
const BOND_HUB = `name = "bond-hub"
base = "main"

[repos.bond]
url   = "https://github.com/jmanuelcorral/bond.git"
path  = "repos/bond"
base  = "main"
link  = "symlink"

[repos.bond-app]
url   = "https://github.com/jmanuelcorral/bond-app.git"
path  = "repos/bond-app"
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
      ['bond', 'repos/bond', 'https://github.com/jmanuelcorral/bond.git', 'symlink'],
      ['bond-app', 'repos/bond-app', 'https://github.com/jmanuelcorral/bond-app.git', 'symlink'],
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

    const list = repo.create({ title: 'l2', agent: 'claude', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git', agent: 'claude' }] });
    assert.strictEqual(list.mode, 'hub');
    assert.strictEqual(list.repos[1].agent, 'claude');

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

  it('a hub run cannot be delivered yet (delivery per repo is the second half of P5)', () => {
    const o = orchestrator();
    const t = o.ticketRepo.create({ title: 'h', repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git' }] });
    const run = o.createRun(t.id);
    o.runRepo.update(run.id, { state: 'running' });
    assert.throws(() => o.deliverRun(run.id), ValidationError);
    assert.strictEqual(o.runRepo.get(run.id)!.state, 'running');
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

  it('M3/M4: ticket repos need distinct derivable names and one agent for the team', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o1/api.git' }, { url: 'https://github.com/o2/api' }] }), /twice/);
    assert.throws(() => repo.create({ title: 'x', repos: [{ url: 'https://github.com/o/.github' }, { url: 'https://github.com/o/b' }] }), /cannot name/);
    assert.throws(() => repo.create({ title: 'x', agent: 'pi', repos: [{ url: 'https://github.com/o/a' }, { url: 'https://github.com/o/b', agent: 'claude' }] }), /not supported yet/);
    const same = repo.create({ title: 'x', agent: 'claude', repos: [{ url: 'https://github.com/o/a' }, { url: 'https://github.com/o/b', agent: 'claude' }] });
    assert.strictEqual(same.mode, 'hub');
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
