import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  attachedContainerUri,
  ensureAttachedContainerRunnerConfig,
  vscodeNameConfigDir,
} from '../../src/core/vscode.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('VS Code Dev Containers helper', () => {
  it('encodes container name as hex in attached-container URI', () => {
    const hex = Buffer.from('bond-app-run-1', 'utf8').toString('hex');
    assert.strictEqual(attachedContainerUri('bond-app-run-1', '/workspace/repo'), `vscode-remote://attached-container+${hex}/workspace/repo`);
    assert.strictEqual(attachedContainerUri('bond-app-run-1', 'workspace/hub'), `vscode-remote://attached-container+${hex}/workspace/hub`);
  });

  it('resolves platform config dirs and writes remoteUser=runner safely', () => {
    assert.match(vscodeNameConfigDir('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/u'), /^\/cfg\/Code\/User\/globalStorage\/ms-vscode-remote\.remote-containers\/nameConfigs$/);
    assert.match(vscodeNameConfigDir('darwin', {}, '/Users/u'), /^\/Users\/u\/Library\/Application Support\/Code\/User\/globalStorage\/ms-vscode-remote\.remote-containers\/nameConfigs$/);
    assert.match(vscodeNameConfigDir('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u'), /Code/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-vscode-cfg-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = ensureAttachedContainerRunnerConfig('bond-app-run-1', dir);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { remoteUser: 'runner' });

    // Existing remoteUser is preserved.
    fs.writeFileSync(file, JSON.stringify({ remoteUser: 'custom', extensions: ['a.b'] }));
    ensureAttachedContainerRunnerConfig('bond-app-run-1', dir);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { remoteUser: 'custom', extensions: ['a.b'] });

    assert.throws(() => ensureAttachedContainerRunnerConfig('../evil', dir), /Invalid container name/);
  });

  it('exposes POST /api/v1/runs/:id/vscode for repo and hub runs', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-vscode-'));
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const db = initDatabase(':memory:');
    const token = 'tok-' + 'b'.repeat(32);
    const orch = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      loadConfig({ dataDir: tempDir, dbPath: ':memory:', authToken: token, reconcileIntervalMs: 0 }),
      undefined,
      new FakeHcClient()
    );
    const repoTk = orch.ticketRepo.create({ id: 'tk-vsc-repo', title: 'Repo', repo_url: 'https://github.com/o/r.git', agent: 'pi' });
    const repoRun = orch.createRun(repoTk.id);
    orch.runRepo.update(repoRun.id, { state: 'running', container_name: 'bond-app-vsc-repo' });

    const hubTk = orch.ticketRepo.create({ id: 'tk-vsc-hub', title: 'Hub', hub_url: 'https://github.com/o/hub.git', agent: 'pi' });
    const hubRun = orch.createRun(hubTk.id);
    orch.runRepo.update(hubRun.id, { state: 'running', container_name: 'bond-app-vsc-hub' });

    const noCtrRun = orch.createRun(orch.ticketRepo.create({ id: 'tk-vsc-none', title: 'None', repo_url: 'https://github.com/o/r2.git', agent: 'pi' }).id);

    const server = createServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    assert.strictEqual((await fetch(`${base}/api/v1/runs/${repoRun.id}/vscode`, { method: 'POST' })).status, 401);
    assert.strictEqual((await fetch(`${base}/api/v1/runs/missing/vscode`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 404);
    assert.strictEqual((await fetch(`${base}/api/v1/runs/${noCtrRun.id}/vscode`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status, 400);

    const r1 = await fetch(`${base}/api/v1/runs/${repoRun.id}/vscode`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(r1.status, 200);
    const b1 = (await r1.json()) as { uri: string; folder: string; container_name: string };
    assert.strictEqual(b1.folder, '/workspace/repo');
    assert.strictEqual(b1.container_name, 'bond-app-vsc-repo');
    assert.strictEqual(b1.uri, attachedContainerUri('bond-app-vsc-repo', '/workspace/repo'));

    const r2 = await fetch(`${base}/api/v1/runs/${hubRun.id}/vscode`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.strictEqual(r2.status, 200);
    const b2 = (await r2.json()) as { uri: string; folder: string };
    assert.strictEqual(b2.folder, '/workspace/hub');
    assert.strictEqual(b2.uri, attachedContainerUri('bond-app-vsc-hub', '/workspace/hub'));
  });
});
