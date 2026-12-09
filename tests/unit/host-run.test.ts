/**
 * «Sin contenedor» (decision 2026-12-09, plan bond-ticket-sin-contenedor F1): a ticket whose
 * run happens on this computer. The run is real (git, the channel's FIFO, delivery and push
 * on this machine) against a local bare repo standing for GitHub; hc is the in-memory fake,
 * and HOME and the global git config point at a throwaway folder.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository, validateHostFields } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { HOST_PUSH_SCRIPT, PUSH_SCRIPT } from '../../src/core/delivery.ts';
import { hostViaCommand } from '../../src/runner/hc-client.ts';
import { hostRunLayout, hostViaScript } from '../../src/core/run-place.ts';
import { GitHubClient, type FetchLike } from '../../src/runner/github-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const TOKEN = 'gho_' + 'h'.repeat(36);
const REPO_URL = 'https://github.com/o/r.git';
const isWindows = process.platform === 'win32';

/** Any docker call is a bug in a run without a container. */
class NoDocker extends DockerClient {
  calls: string[] = [];
  override async exec(c: string): Promise<never> {
    this.calls.push(`exec ${c}`);
    throw new Error('docker must not be used');
  }
  override async injectStdin(c: string): Promise<never> {
    this.calls.push(`injectStdin ${c}`);
    throw new Error('docker must not be used');
  }
  override async createNetwork(): Promise<never> {
    this.calls.push('createNetwork');
    throw new Error('docker must not be used');
  }
  override async stopAndRemoveContainer(): Promise<number> {
    this.calls.push('stopAndRemoveContainer');
    return 0;
  }
  override async listManagedContainers() {
    return [];
  }
  override async listManagedNetworks() {
    return [];
  }
  override async listManagedVolumes() {
    return [];
  }
}

describe('host tickets: what goes with «Sin contenedor»', () => {
  it('rejects the options that only exist inside a container, hubs (F1) and Windows', () => {
    assert.doesNotThrow(() => validateHostFields({ host: true }, false, 'linux'));
    assert.throws(() => validateHostFields({ host: true, memory_gib: 8 }, false, 'linux'), /memory_gib/);
    assert.doesNotThrow(() => validateHostFields({ host: true, memory_gib: null }, false, 'linux'));
    assert.throws(() => validateHostFields({ host: true, host_path: '/tmp' }, false, 'linux'), /host_path/);
    assert.doesNotThrow(() => validateHostFields({ host: false, docker: true }, true, 'win32'));
    for (const k of ['docker', 'host_browser', 'compress_context', 'azure_login']) {
      assert.throws(() => validateHostFields({ host: true, [k]: true }, false, 'linux'), new RegExp(`'${k}' does not apply`));
    }
    assert.throws(() => validateHostFields({ host: true }, true, 'linux'), /hub ticket cannot run without a container/);
    assert.throws(() => validateHostFields({ host: true }, false, 'win32'), /not available on Windows/);
    assert.throws(() => validateHostFields({ host: 'yes' }, false, 'linux'), /'host' must be a boolean/);
  });

  it('keeps host on the ticket (create, update, read) and off by default', () => {
    const repo = new TicketRepository(initDatabase(':memory:'));
    assert.strictEqual(repo.create({ title: 'a', repo_url: REPO_URL }).host, false);
    if (isWindows) return;
    const t = repo.create({ title: 'b', repo_url: REPO_URL, host: true });
    assert.strictEqual(t.host, true);
    assert.strictEqual(repo.update(t.id, { title: 'b2' })!.host, true);
    assert.strictEqual(repo.update(t.id, { host: false })!.host, false);
    assert.throws(() => repo.update(t.id, { host: true, docker: true }), /'docker' does not apply/);
  });

  it('the host push reads the bundle as the person (no setpriv) and keeps every other guard', () => {
    assert.ok(PUSH_SCRIPT.includes('setpriv'));
    assert.ok(!HOST_PUSH_SCRIPT.includes('setpriv'));
    assert.strictEqual(HOST_PUSH_SCRIPT.length, PUSH_SCRIPT.length - 'setpriv --reuid=runner --regid=runner --clear-groups '.length);
    assert.ok(HOST_PUSH_SCRIPT.includes('.github/workflows'));
  });

  it('the hc --via of a host run is its script, quoted for sh; the script exports the run and runs the line', () => {
    assert.strictEqual(hostViaCommand("/home/a b/it's/via.sh"), `'/home/a b/it'\\''s/via.sh'`);
    assert.throws(() => hostViaCommand('via.sh'), /Invalid via script/);
    const layout = hostRunLayout('/data', 'run-1');
    const script = hostViaScript(layout, 'run-1', { PATH: '/usr/bin' });
    assert.match(script, /^export PATH='\/data\/runs\/run-1\/\.bond-app\/bin:\/usr\/bin'$/m);
    assert.match(script, /^export BOND_APP_RUN_DIR='\/data\/runs\/run-1\/\.bond-app\/run'$/m);
    assert.match(script, /^exec sh -c "\$1"$/m);
    assert.throws(() => hostRunLayout('/data', '../x'), /Invalid run id/);
  });
});

describe("host tickets: pi's model is the host's", () => {
  it("never applies Bond's default model (its container's providers); the ticket's own model still goes", async () => {
    const orch = Object.create(Orchestrator.prototype) as any;
    orch.config = loadConfig({ dataDir: ':memory:', runnerLauncher: 'pi', agentCommand: null });
    orch.settingsRepo = { getSetupSelection: () => ({ default_model: 'halo/gufo-qwen4' }) };
    const t = { agent: 'pi', prompt: 'hola', host: true } as any;
    assert.deepStrictEqual(await orch.resolveAgentCommand(null, t), ['pi', 'hola']);
    assert.deepStrictEqual(await orch.resolveAgentCommand(null, { ...t, model: 'llamaswap/gufo-qwen4' }), ['pi', '--model', 'llamaswap/gufo-qwen4', 'hola']);
    assert.deepStrictEqual(await orch.resolveAgentCommand(null, { ...t, host: false }), ['pi', '--model', 'halo/gufo-qwen4', 'hola']);
  });
});

describe('host run end to end (real git, fake hc)', { skip: isWindows ? 'no host runs on Windows yet' : false }, () => {
  let root: string;
  let bare: string;
  const saved: Record<string, string | undefined> = {};

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-host-run-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    for (const k of ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'PATH']) saved[k] = process.env[k];
    process.env.HOME = home;
    process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Person\n\temail = person@example.test\n');

    // "GitHub": a bare repo with main. A git wrapper first on PATH sends the repo's URL there
    // (the push script ignores global config on purpose, so insteadOf cannot).
    bare = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['init', '-q', '-b', 'main', seed]);
    fs.writeFileSync(path.join(seed, 'README.md'), '# r\n');
    execFileSync('git', ['-C', seed, 'add', '.']);
    execFileSync('git', ['-C', seed, 'commit', '-q', '-m', 'init']);
    execFileSync('git', ['-C', seed, 'push', '-q', bare, 'main']);
    const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), [
      '#!/bin/sh',
      'n=$#; i=0',
      'while [ $i -lt $n ]; do a="$1"; shift; [ "$a" = "' + REPO_URL + '" ] && a="' + bare + '"; set -- "$@" "$a"; i=$((i+1)); done',
      `exec ${realGit} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  });

  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential(TOKEN, 'octo');
    const docker = new NoDocker();
    const hc = new FakeHcClient();
    const prCalls: Array<{ url: string; auth: string; body: unknown }> = [];
    const fetch: FetchLike = async (url, init) => {
      prCalls.push({ url, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 201, text: async () => JSON.stringify({ number: 9, html_url: 'https://github.com/o/r/pull/9' }) };
    };
    const orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      settings,
      new EventBus(new EventRepository(db)),
      docker,
      loadConfig({ dataDir, dbPath: ':memory:', reconcileIntervalMs: 0, runnerLauncher: 'pi', agentCommand: ['sh', '-c', 'sleep 1'] }),
      undefined,
      hc,
      new GitHubClient(fetch, 'https://api.example.test')
    );
    return { orchestrator, docker, hc, dataDir, prCalls };
  }

  it('starts in its own folder: clone on the run branch, git only in the clone, channel, CLI, hc machine', async () => {
    const { orchestrator: o, docker, hc, dataDir } = setup();
    const ticket = o.ticketRepo.create({ id: 'th1', title: 'Say hello', repo_url: REPO_URL, host: true, verify_commands: ['test -f hello.txt'] });
    const run = o.createRun(ticket.id);
    try {
      const started = await o.startRun(run.id);
      assert.strictEqual(started.state, 'running', String(started.failure_reason));
      assert.deepStrictEqual(docker.calls, [], 'no docker at all');

      const layout = hostRunLayout(dataDir, run.id);
      const git = (...a: string[]) => execFileSync('git', ['-C', layout.repo, ...a]).toString().trim();
      assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'feat/th1');
      assert.strictEqual(git('config', '--local', 'bondapp.base'), 'main');
      assert.match(git('config', '--local', '--get-all', 'credential.helper'), /git-credential/);
      assert.strictEqual(fs.readFileSync(path.join(layout.credDir, 'github.com'), 'utf8'), TOKEN);
      assert.strictEqual(fs.statSync(layout.credDir).mode & 0o777, 0o700);
      assert.ok(!fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!, 'utf8').includes('bond'), 'the person\'s global git is untouched');
      assert.ok(!git('remote', 'get-url', 'origin').includes(TOKEN), 'no token in the remote');

      // The channel: pr.env 0600 and a FIFO the orchestrator reads.
      assert.strictEqual(fs.statSync(path.join(layout.chan, 'pr.env')).mode & 0o777, 0o600);
      for (let i = 0; i < 50 && !fs.existsSync(path.join(layout.chan, 'pr.fifo')); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(fs.statSync(path.join(layout.chan, 'pr.fifo')).isFIFO());
      const cli = fs.readFileSync(path.join(layout.bin, 'bond-app'), 'utf8');
      assert.ok(cli.includes(layout.chan), 'the CLI knows its channel without the environment');

      // hc: a host machine with its own session, the agent in the clone.
      assert.deepStrictEqual(hc.added, [`bond-${run.id}`.toLowerCase()]);
      assert.ok(hc.machineTargets.get(`bond-${run.id}`.toLowerCase())!.includes(layout.via));
      assert.strictEqual(hc.terminals[0].cwd, layout.repo);
      assert.ok(fs.readFileSync(layout.via, 'utf8').includes(`BOND_APP_RUN_DIR='${layout.chan}'`));

      // The API shows where it lives.
      assert.strictEqual((o.annotateRun(o.runRepo.get(run.id)!) as { host_dir?: string }).host_dir, layout.root);
    } finally {
      await o.stop();
    }
  });

  it('delivers like a container run: verify, commit, push the run branch, open the PR; teardown leaves nothing', async () => {
    const { orchestrator: o, hc, dataDir, prCalls } = setup();
    const ticket = o.ticketRepo.create({ id: 'th2', title: 'Say hello', repo_url: REPO_URL, host: true, verify_commands: ['test -f hello.txt'] });
    const run = o.createRun(ticket.id);
    try {
      await o.startRun(run.id);
      const layout = hostRunLayout(dataDir, run.id);
      // The "agent" works in the clone.
      fs.writeFileSync(path.join(layout.repo, 'hello.txt'), 'hola\n');

      const delivered = await o.deliverRun(run.id);
      assert.strictEqual(delivered.state, 'finished', String(delivered.failure_reason));
      assert.strictEqual(delivered.pr_url, 'https://github.com/o/r/pull/9');
      const pushed = execFileSync('git', ['--git-dir', bare, 'show', 'feat/th2:hello.txt']).toString();
      assert.strictEqual(pushed, 'hola\n');
      assert.strictEqual(prCalls.length, 1);

      // Cancel/delete: the run's session stops, its machine goes, its folder too.
      await o.deleteTicket(ticket.id, { force: true });
      const machine = `bond-${run.id}`.toLowerCase();
      assert.deepStrictEqual(hc.stoppedSessions, [machine]);
      assert.ok(hc.removed.includes(machine));
      assert.ok(!fs.existsSync(layout.root), 'the run folder is removed');
    } finally {
      await o.stop();
    }
  });

  it('a failing verify blocks without pushing (the same rule as in a container)', async () => {
    const { orchestrator: o, prCalls } = setup();
    const ticket = o.ticketRepo.create({ id: 'th3', title: 'Nope', repo_url: REPO_URL, host: true, verify_commands: ['test -f missing.txt'] });
    const run = o.createRun(ticket.id);
    try {
      await o.startRun(run.id);
      const after = await o.deliverRun(run.id);
      assert.notStrictEqual(after.state, 'finished');
      assert.strictEqual(prCalls.length, 0);
      assert.throws(() => execFileSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/th3'], { stdio: 'pipe' }));
    } finally {
      await o.stop();
    }
  });

  it('blocks before starting when this computer lacks a tool, and leaves no folder', async () => {
    const { orchestrator: o, dataDir, hc } = setup();
    (o as unknown as { config: { agentCommand: string[] | null } }).config.agentCommand = null;
    const ticket = o.ticketRepo.create({ id: 'th4', title: 'x', repo_url: REPO_URL, host: true, agent: 'agy' });
    const run = o.createRun(ticket.id);
    const oldPath = process.env.PATH;
    process.env.PATH = `${path.join(root, 'bin')}${path.delimiter}/usr/bin${path.delimiter}/bin`;
    try {
      const r = await o.startRun(run.id);
      assert.strictEqual(r.state, 'blocked');
      assert.match(String(r.failure_reason), /^host_tools_missing: .*agy/);
      assert.ok(!fs.existsSync(hostRunLayout(dataDir, run.id).root));
      assert.deepStrictEqual(hc.added, []);
    } finally {
      process.env.PATH = oldPath;
      await o.stop();
    }
  });
});
