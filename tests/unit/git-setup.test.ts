// Decision 2026-11-25 (git en el run): the agents of a run commit with the person's identity,
// reach the remote with the run's token (0600 file behind a credential helper, by stdin) and
// push as the person would (no bond-app hook since 2026-11-27). Here: what bond-app sends into the container.
import { describe, it } from 'node:test';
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
import { GIT_SETUP_COMMAND } from '../../src/core/delivery.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const PAT = 'p'.repeat(52);
const GH = 'ghp_' + 'g'.repeat(36);

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-gitsetup-test-'));
  const db = initDatabase(':memory:');
  const settingsRepo = new SettingsRepository(db);
  const tickets = new TicketRepository(db);
  const orch = new Orchestrator(tickets, new RunRepository(db), settingsRepo, new EventBus(new EventRepository(db)),
    new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: 'tok-123456789012345678' }), async () => {}, new FakeHcClient() as any);
  const calls: Array<{ cmd: string[]; input: string; user?: string }> = [];
  (orch.dockerClient as unknown as Record<string, unknown>).injectStdin = async (_c: string, cmd: string[], input: string, user?: string) => {
    calls.push({ cmd, input, user });
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  return { tempDir, settingsRepo, tickets, orch, calls };
}

describe('git en el run (decisión 2026-11-25)', () => {
  it('Azure: identidad de la cuenta del PAT, su token y el de GitHub solo por stdin, rama y base del run', async () => {
    const h = harness();
    try {
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Jose Corral <j@acme.com>', true);
      h.settingsRepo.setGitHubCredential(GH, 'octo');
      const t = h.tickets.create({ title: 'a', repo_url: 'https://dev.azure.com/acme/P/_git/api', base_branch: 'develop' });
      await h.orch.prepareGit('c', t, { repos: [{ dir: '/workspace/repo', base: 'develop' }], withCredentials: true });
      assert.strictEqual(h.calls.length, 1);
      const { cmd, input, user } = h.calls[0];
      assert.deepStrictEqual(cmd, GIT_SETUP_COMMAND);
      assert.strictEqual(user, 'runner');
      assert.ok(!cmd.join(' ').includes(PAT) && !cmd.join(' ').includes(GH), 'ningún token en los argumentos');
      const cfg = JSON.parse(input);
      assert.deepStrictEqual([cfg.name, cfg.email, cfg.branch], ['Jose Corral', 'j@acme.com', t.target_branch]);
      assert.deepStrictEqual(cfg.repos, [{ dir: '/workspace/repo', base: 'develop' }]);
      assert.deepStrictEqual(cfg.creds, [{ host: 'dev.azure.com', token: PAT }, { host: 'github.com', token: GH }]);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('GitHub: login con su noreply; un PAT de otra organización no entra; sin credenciales, solo identidad', async () => {
    const h = harness();
    try {
      h.settingsRepo.setGitHubCredential(GH, 'octo');
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/otra', PAT, 'X <x@otra.com>', true);
      const t = h.tickets.create({ title: 'a', repo_url: 'https://github.com/octo/api.git' });
      await h.orch.prepareGit('c', t, { repos: [], withCredentials: true });
      const cfg = JSON.parse(h.calls[0].input);
      assert.deepStrictEqual([cfg.name, cfg.email], ['octo', 'octo@users.noreply.github.com']);
      assert.deepStrictEqual(cfg.creds, [{ host: 'github.com', token: GH }]);
      await h.orch.prepareGit('c', t, { repos: [], withCredentials: false });
      assert.deepStrictEqual(JSON.parse(h.calls[1].input).creds, []);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('un fallo dentro del contenedor no filtra el token en el error', async () => {
    const h = harness();
    try {
      h.settingsRepo.setGitHubCredential(GH, 'octo');
      (h.orch.dockerClient as unknown as Record<string, unknown>).injectStdin = async () => ({ stdout: '', stderr: `boom ${GH}`, exitCode: 1 });
      const t = h.tickets.create({ title: 'a', repo_url: 'https://github.com/octo/api.git' });
      await assert.rejects(() => h.orch.prepareGit('c', t, { repos: [], withCredentials: true }), (e: Error) => !e.message.includes(GH) && e.message.includes('***'));
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('el código del contenedor es JS sin tipos (se serializa con toString)', () => {
    const js = GIT_SETUP_COMMAND[GIT_SETUP_COMMAND.length - 1];
    assert.ok(!/:\s*string\[\]/.test(js));
    assert.doesNotThrow(() => new Function(`return ${js.replace(/\(\)$/, '')}`));
  });

  it('bond sync antes del agente: su commit aparte y su evento; con bondify=false o sin launcher bond no se toca', async () => {
    const h = harness();
    try {
      const t = h.tickets.create({ title: 'a', repo_url: 'https://github.com/octo/api.git' });
      const run = h.orch.createRun(t.id);
      const execs: string[][] = [];
      (h.orch.dockerClient as unknown as Record<string, unknown>).exec = async (_c: string, cmd: string[]) => {
        execs.push(cmd);
        return { stdout: 'committed\nmessage=chore: bond sync (bond 1.16.8)\n', stderr: '', exitCode: 0 };
      };
      (h.orch as unknown as { config: { runnerLauncher: string } }).config.runnerLauncher = 'bond';
      assert.strictEqual(await h.orch.syncBondRepo('c', t, run.id), true);
      assert.ok(execs[0].join(' ').includes('bond sync'), 'ejecuta bond sync');
      assert.ok(execs[0].join(' ').includes('git status --porcelain'), 'solo con el árbol limpio');
      const off = h.tickets.create({ title: 'b', repo_url: 'https://github.com/octo/api2.git', bondify: false });
      assert.strictEqual(await h.orch.syncBondRepo('c', off, run.id), false);
      assert.strictEqual(execs.length, 1, 'bondify=false no sincroniza');
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('no push restrictions from bond-app inside the run (decision 2026-11-27)', () => {
  it('no pre-push hook nor core.hooksPath; an older run loses both, and the repos’ own hooks work again', async () => {
    const { GIT_SETUP_COMMAND } = await import('../../src/core/delivery.ts');
    const { spawnSync } = await import('node:child_process');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-git-nohook-'));
    const hookDir = path.join(home, '.config', 'bond-app', 'git-hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: path.join(home, '.config') };
    spawnSync('git', ['config', '--global', 'core.hooksPath', hookDir], { env });
    const run = spawnSync(GIT_SETUP_COMMAND[0], GIT_SETUP_COMMAND.slice(1), {
      env, input: JSON.stringify({ name: 'Ana', email: 'ana@x.test', branch: 'feat/x', repos: [], creds: [] }), encoding: 'utf8',
    });
    assert.strictEqual(run.status, 0, run.stderr);
    const hooksPath = spawnSync('git', ['config', '--global', '--get', 'core.hooksPath'], { env, encoding: 'utf8' });
    assert.strictEqual(hooksPath.stdout.trim(), '', 'core.hooksPath unset');
    assert.ok(!fs.existsSync(path.join(hookDir, 'pre-push')), 'the old hook is gone');
    assert.strictEqual(spawnSync('git', ['config', '--global', '--get', 'user.email'], { env, encoding: 'utf8' }).stdout.trim(), 'ana@x.test');
    fs.rmSync(home, { recursive: true, force: true });
  });
});
