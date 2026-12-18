/**
 * Issue bond-hub#12: los agentes de `bond team` en un hub sin contenedor trabajan en
 * worktrees de los repositorios enlazados (otros repositorios git), no del hub. El panel
 * Agentes debe reconocer esas raíces y listarlos junto al líder, en /team-status y en
 * /terminals, sin arrastrar terminales de otras ejecutions ni duplicados — incluso cuando
 * el listado inicial (`hc ls`) omite las etiquetas.
 */
import { it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { HcClient } from '../../src/runner/hc-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const GIT_ID = ['-c', 'user.email=test@test', '-c', 'user.name=test'];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...GIT_ID, '-C', cwd, ...args], { stdio: 'pipe' });

/** Un repositorio git con un commit, para poder crear worktrees de ramas. */
function makeRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'repo\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

/** Un worktree de una rama nueva, fuera de la carpeta del repo (como los de `bond team`). */
function addWorktree(repoDir: string, worktreeDir: string, branch: string): string {
  git(repoDir, 'worktree', 'add', '-q', '-b', branch, worktreeDir);
  return worktreeDir;
}

it('hub sin contenedor: /team-status y /terminals muestran al líder y a los agentes de bond team en worktrees de los repos enlazados', async () => {
  // Real paths: under a symlinked tmpdir the cwd strings would not match the git roots.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub12-')));
  const db = initDatabase(':memory:');
  try {
    // Two repos, cloned apart, symlinked into the hub as hub.toml says.
    const cloneA = makeRepo(path.join(tmp, 'clones', 'a'));
    const cloneB = makeRepo(path.join(tmp, 'clones', 'b'));
    const hub = path.join(tmp, 'hub');
    fs.mkdirSync(path.join(hub, 'repos'), { recursive: true });
    fs.symlinkSync(cloneA, path.join(hub, 'repos', 'a'));
    fs.symlinkSync(cloneB, path.join(hub, 'repos', 'b'));
    fs.writeFileSync(
      path.join(hub, 'hub.toml'),
      [
        'name = "demo"',
        'base = "main"',
        '',
        '[repos.a]',
        'url  = "https://example.com/a.git"',
        'path = "repos/a"',
        'base = "main"',
        'link = "symlink"',
        '',
        '[repos.b]',
        'url  = "https://example.com/b.git"',
        'path = "repos/b"',
        'base = "main"',
        'link = "symlink"',
        '',
      ].join('\n')
    );
    git(hub, 'init', '-q', '-b', 'main');
    git(hub, 'add', 'hub.toml', 'repos/a', 'repos/b');
    git(hub, 'commit', '-qm', 'hub');

    // bond team worktrees: of repo b's git, outside the hub — the case the old roots missed.
    const wtA = addWorktree(cloneA, path.join(tmp, 'herdr', 'worktrees', 'demo-1234567', 'repos-a', 'feat-rama'), 'feat/rama-a');
    const wtB = addWorktree(cloneB, path.join(tmp, 'herdr', 'worktrees', 'demo-1234567', 'repos-b', 'feat-rama'), 'feat/rama-b');

    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const hcClient = new FakeHcClient();
    const config = loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'test-hub12' });
    const orchestrator = new Orchestrator(
      ticketRepo, runRepo, new SettingsRepository(db), new EventBus(new EventRepository(db)),
      new DockerClient(), config, async () => {}, hcClient as unknown as HcClient
    );

    // A Dockerless ticket: the folder on this machine (a hub with two linked repos on disk).
    const ticket = ticketRepo.create({ title: 'Hub sin contenedor', host_path: hub, story: 'Test' });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, { state: 'running', hc_terminal: 'core/t1' });

    // The listing (hc ls) carries no labels; only the details (hc get) do.
    hcClient.terminals.push(
      { machine: 'core', argv: ['pi'], cwd: hub, address: 'core/t1', name: 'gru' },
      { machine: 'core', argv: ['pi'], cwd: wtA, address: 'core/t5', name: 'kevin' },
      { machine: 'core', argv: ['pi'], cwd: wtB, address: 'core/t6', name: 'stuart' },
      // Another run's leader: inside the hub folder, its bond.run label only in the details.
      { machine: 'core', argv: ['pi'], cwd: hub, address: 'core/t7', name: 'otra' },
      // Another run somewhere unrelated: out by cwd.
      { machine: 'core', argv: ['pi'], cwd: path.join(tmp, 'ajeno'), address: 'core/t8', name: 'ajena' }
    );
    hcClient.terminalStates.set('core/t1', {
      state: 'live', status: 'working', turn: 1, name: 'gru', cwd: hub,
      labels: { 'bond.run': run.id },
    });
    hcClient.terminalStates.set('core/t7', {
      state: 'live', status: 'working', turn: 1,
      labels: { 'bond.run': 'run-otra-ejecucion' },
    });

    const rows = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(rows.length, 3, JSON.stringify(rows));
    // The leader row (the run's own terminal, in the hub folder) plus one row per bond team
    // agent, each in its repo's worktree.
    assert.strictEqual(rows[0].agent?.pane, 'core/t1');
    assert.strictEqual(rows[0].path, hub);
    const subPaths = rows.slice(1).map((r) => r.path).sort();
    assert.deepEqual(subPaths, [wtA, wtB].sort());
    assert.ok(!rows.some((r) => r.agent?.pane === 'core/t7'), 'other run terminal leaked into team-status');

    const terminals = await orchestrator.getRunTerminals(run.id);
    assert.deepEqual(terminals.map((t) => t.address).sort(), ['core/t1', 'core/t5', 'core/t6']);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});