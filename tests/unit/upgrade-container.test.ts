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
import { Orchestrator, ValidationError } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { createServer } from '../../src/server/app.ts';
import type { DockerClient } from '../../src/runner/docker-client.ts';
import type { HcClient } from '../../src/runner/hc-client.ts';

function makeHarness(opts: {
  imagePresent?: boolean;
  failCopy?: boolean;
  healthy?: boolean;
  mounts?: Array<{ Type: string; Name: string }>;
  containerImageId?: string;
  targetImageId?: string;
} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-upgrade-unit-'));
  const db = initDatabase(':memory:');
  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const eventRepo = new EventRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const eventBus = new EventBus(eventRepo);
  const config = loadConfig({ dataDir: tempDir, dbPath: ':memory:', agentCommand: ['bash'] });

  const calls: string[] = [];
  const removedContainers: string[] = [];
  const removedMachines: string[] = [];

  const dockerClient = {
    async inspectRunnerImage() {
      return { present: opts.imagePresent ?? true, agents: ['pi'], tools: ['esenciales'] };
    },
    async inspectImageId() {
      return opts.targetImageId ?? 'sha256:target';
    },
    async inspectContainer(name: string) {
      return {
        Image: opts.containerImageId ?? 'sha256:target',
        NetworkSettings: { Networks: { [`bond-net-${name}`]: {} } },
        ...(opts.mounts ? { Mounts: opts.mounts } : {}),
      };
    },
    async stopContainer(name: string) {
      calls.push(`stopContainer:${name}`);
    },
    async startContainer(name: string) {
      calls.push(`startContainer:${name}`);
    },
    async readArchive(_ctr: string, p: string) {
      calls.push(`readArchive:${p}`);
      return p.includes('.pi') ? Buffer.from('tar') : null;
    },
    async writeArchive(_ctr: string, p: string) {
      calls.push(`writeArchive:${p}`);
    },
    async createNetwork(_runId: string, _instanceId?: string, netName?: string) {
      calls.push(`createNetwork:${netName}`);
      return netName || 'bond-net-new';
    },
    async createAndStartContainer(o: { containerName?: string; network?: string; workspaceVolume?: string }) {
      calls.push(`createContainer:${o.containerName}:vol=${o.workspaceVolume ?? 'none'}`);
      return { containerId: 'new-cid-123', containerName: o.containerName || 'new-ctr', networkName: o.network || 'new-net' };
    },
    async waitForHealthy() {
      return opts.healthy ?? true;
    },
    async copyPathBetweenContainers(_from: string, fromPath: string, _to: string, _toPath: string, o?: { optional?: boolean }) {
      calls.push(`copy:${fromPath}`);
      if (opts.failCopy && fromPath === '/workspace') throw new Error('tar copy exploded');
      return !o?.optional || fromPath.includes('sessions');
    },
    async exec(_ctr: string, cmd: string[]) {
      calls.push(`exec:${cmd.join(' ')}`);
      return { exitCode: 0, stdout: '[]', stderr: '' };
    },
    async injectStdin(_ctr: string, cmd: string[]) {
      calls.push(`inject:${cmd[0]}`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async stopAndRemoveContainer(name: string) {
      removedContainers.push(name);
      return 0;
    },
    async removeNetwork() {},
    async listManagedContainers() { return []; },
    async listManagedNetworks() { return []; },
  } as unknown as DockerClient;

  const hcClient = {
    async addMachine(machine: string) { calls.push(`addMachine:${machine}`); },
    async removeMachine(machine: string) { removedMachines.push(machine); },
    async startTerminal(machine: string) {
      calls.push(`startTerminal:${machine}`);
      return `${machine}/t1`;
    },
    async assertTerminalAlive() {},
    async getMachineTerminals() { return []; },
    async listMachines() { return []; },
  } as unknown as HcClient;

  const orchestrator = new Orchestrator(ticketRepo, runRepo, settingsRepo, eventBus, dockerClient, config, undefined, hcClient);
  const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
  return { orchestrator, ticketRepo, runRepo, config, calls, removedContainers, removedMachines, cleanup };
}

describe('Plan 2026-11-30 P1: upgradeRunContainer', () => {
  it('rejects runs not in waiting or blocked, and missing runner image', async () => {
    const h = makeHarness({ imagePresent: true });
    try {
      const t = h.ticketRepo.create({ title: 't', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const r = h.orchestrator.createRun(t.id);
      h.runRepo.update(r.id, { state: 'running', container_name: 'bond-app-old', hc_machine: 'm-old' });
      await assert.rejects(() => h.orchestrator.upgradeRunContainer(r.id), /Only a waiting or blocked run/);

      const hNoImg = makeHarness({ imagePresent: false });
      try {
        const t2 = hNoImg.ticketRepo.create({ title: 't2', repo_url: 'https://github.com/org/repo.git', bondify: false });
        const r2 = hNoImg.orchestrator.createRun(t2.id);
        hNoImg.runRepo.update(r2.id, { state: 'waiting', container_name: 'bond-app-old', hc_machine: 'm-old' });
        await assert.rejects(() => hNoImg.orchestrator.upgradeRunContainer(r2.id), ValidationError);
      } finally {
        hNoImg.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });

  it('migrates a waiting single-repo run, updates SQLite, and removes old container', async () => {
    const h = makeHarness();
    try {
      const t = h.ticketRepo.create({ title: 'upgrade me', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const r = h.orchestrator.createRun(t.id);
      h.runRepo.update(r.id, {
        state: 'waiting',
        failure_reason: 'Esperando respuesta: pi',
        container_id: 'old-cid',
        container_name: `bond-app-${r.id}`,
        hc_machine: 'm-old',
        hc_terminal: 'm-old/t1',
      });

      const updated = await h.orchestrator.upgradeRunContainer(r.id);
      assert.strictEqual(updated.state, 'running');
      assert.strictEqual(updated.failure_reason, undefined);
      assert.strictEqual(updated.container_id, 'new-cid-123');
      assert.notStrictEqual(updated.container_name, `bond-app-${r.id}`);
      assert.ok(updated.hc_terminal?.endsWith('/t1'));
      assert.deepStrictEqual(h.removedContainers, [`bond-app-${r.id}`]);
      assert.deepStrictEqual(h.removedMachines, ['m-old']);
      assert.ok(h.calls.includes('copy:/workspace'));
    } finally {
      h.cleanup();
    }
  });

  it('preserves blocked hub_incomplete state when upgrading a pre-team hub run', async () => {
    const h = makeHarness();
    try {
      const t = h.ticketRepo.create({ title: 'hub pre', hub_url: 'https://github.com/org/hub.git', bondify: false });
      const r = h.orchestrator.createRun(t.id);
      h.runRepo.update(r.id, {
        state: 'blocked',
        failure_reason: 'hub_incomplete',
        container_id: 'old-cid',
        container_name: `bond-app-${r.id}`,
        hc_machine: 'm-old',
      });

      const updated = await h.orchestrator.upgradeRunContainer(r.id);
      assert.strictEqual(updated.state, 'blocked');
      assert.strictEqual(updated.failure_reason, 'hub_incomplete');
      assert.strictEqual(updated.container_id, 'new-cid-123');
      assert.strictEqual(updated.hc_terminal, undefined);
      assert.deepStrictEqual(h.removedContainers, [`bond-app-${r.id}`]);
    } finally {
      h.cleanup();
    }
  });

  it('rolls back the new container and keeps the old one untouched on copy failure', async () => {
    const h = makeHarness({ failCopy: true });
    try {
      const t = h.ticketRepo.create({ title: 'rollback', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const r = h.orchestrator.createRun(t.id);
      h.runRepo.update(r.id, {
        state: 'waiting',
        container_id: 'old-cid',
        container_name: `bond-app-${r.id}`,
        hc_machine: 'm-old',
        hc_terminal: 'm-old/t1',
      });

      await assert.rejects(() => h.orchestrator.upgradeRunContainer(r.id), /tar copy exploded/);
      const current = h.runRepo.get(r.id)!;
      assert.strictEqual(current.container_id, 'old-cid');
      assert.strictEqual(current.container_name, `bond-app-${r.id}`);
      assert.strictEqual(current.hc_machine, 'm-old');
      assert.ok(!h.removedContainers.includes(`bond-app-${r.id}`), 'old container stays untouched');
      assert.strictEqual(h.removedContainers.length, 1, 'new container cleaned up');
    } finally {
      h.cleanup();
    }
  });

  it('exposes POST /api/v1/runs/:id/upgrade-container with 404/400/200', async () => {
    const h = makeHarness();
    const srv = createServer(h.orchestrator);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: `Bearer ${h.config.authToken}` };
    try {
      const r404 = await fetch(`${base}/api/v1/runs/no-such-run/upgrade-container`, { method: 'POST', headers });
      assert.strictEqual(r404.status, 404);

      const t = h.ticketRepo.create({ title: 'api', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const run = h.orchestrator.createRun(t.id);
      const r400 = await fetch(`${base}/api/v1/runs/${run.id}/upgrade-container`, { method: 'POST', headers });
      assert.strictEqual(r400.status, 400);

      h.runRepo.update(run.id, { state: 'waiting', container_id: 'old-cid', container_name: `bond-app-${run.id}`, hc_machine: 'm-old' });
      const r200 = await fetch(`${base}/api/v1/runs/${run.id}/upgrade-container`, { method: 'POST', headers });
      assert.strictEqual(r200.status, 200);
      const body = (await r200.json()) as { container_id: string };
      assert.strictEqual(body.container_id, 'new-cid-123');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      h.cleanup();
    }
  });

  it('P2: reuses exclusive bond-ws-<runId> volume without tar-copying /workspace, and rolls back on failure', async () => {
    const h = makeHarness();
    try {
      const t2 = h.ticketRepo.create({ title: 'vol', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const r2 = h.orchestrator.createRun(t2.id);
      const volName = `bond-ws-${r2.id}`;
      h.orchestrator['dockerClient'].inspectContainer = async (name: string) => ({
        NetworkSettings: { Networks: { [`bond-net-${name}`]: {} } },
        Mounts: [{ Type: 'volume', Name: volName }],
      });
      h.runRepo.update(r2.id, { state: 'waiting', container_id: 'old-cid', container_name: `bond-app-${r2.id}`, hc_machine: 'm-old' });
      const updated = await h.orchestrator.upgradeRunContainer(r2.id);
      assert.strictEqual(updated.container_id, 'new-cid-123');
      assert.ok(h.calls.includes(`stopContainer:bond-app-${r2.id}`));
      assert.ok(h.calls.some((c) => c.endsWith(`:vol=${volName}`)));
      assert.ok(!h.calls.includes('copy:/workspace'), 'does not tar-copy /workspace when volume is mounted');
      assert.ok(h.calls.includes('readArchive:/home/runner/.pi/agent/sessions'));
      assert.ok(h.calls.includes('writeArchive:/home/runner/.pi/agent/sessions'));
    } finally {
      h.cleanup();
    }

    const hFail = makeHarness({ healthy: false });
    try {
      const tf = hFail.ticketRepo.create({ title: 'vol-fail', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const rf = hFail.orchestrator.createRun(tf.id);
      hFail.orchestrator['dockerClient'].inspectContainer = async (name: string) => ({
        NetworkSettings: { Networks: { [`bond-net-${name}`]: {} } },
        Mounts: [{ Type: 'volume', Name: `bond-ws-${rf.id}` }],
      });
      hFail.runRepo.update(rf.id, { state: 'waiting', container_id: 'old-cid', container_name: `bond-app-${rf.id}`, hc_machine: 'm-old' });
      await assert.rejects(() => hFail.orchestrator.upgradeRunContainer(rf.id), /failed healthcheck/);
      assert.ok(hFail.calls.includes(`startContainer:bond-app-${rf.id}`), 'restarts old container on rollback');
    } finally {
      hFail.cleanup();
    }
  });

  it('P3: annotates GET /runs and GET /runs/:id with image_outdated without blocking', async () => {
    const h = makeHarness({ containerImageId: 'sha256:old-img', targetImageId: 'sha256:new-img' });
    const srv = createServer(h.orchestrator);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: `Bearer ${h.config.authToken}` };
    try {
      const t = h.ticketRepo.create({ title: 'outdated', repo_url: 'https://github.com/org/repo.git', bondify: false });
      const run = h.orchestrator.createRun(t.id);
      h.runRepo.update(run.id, { state: 'waiting', container_id: 'old-cid', container_name: `bond-app-${run.id}`, hc_machine: 'm-old' });

      // First call triggers background refresh without blocking; second call sees cached outdated=true.
      await fetch(`${base}/api/v1/runs/${run.id}`, { headers });
      await new Promise((r) => setTimeout(r, 30));
      const one = (await (await fetch(`${base}/api/v1/runs/${run.id}`, { headers })).json()) as { image_outdated?: boolean };
      const list = (await (await fetch(`${base}/api/v1/runs`, { headers })).json()) as Array<{ id: string; image_outdated?: boolean }>;
      assert.strictEqual(one.image_outdated, true);
      assert.strictEqual(list.find((x) => x.id === run.id)?.image_outdated, true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      h.cleanup();
    }
  });

  it('activates default/requested capabilities (host_browser, docker) on the ticket when upgrading', async () => {
    const h = makeHarness();
    try {
      const t = h.ticketRepo.create({
        title: 'old hub',
        hub_url: 'https://github.com/org/hub.git',
        host_browser: false,
        docker: false,
        bondify: false,
      });
      const r = h.orchestrator.createRun(t.id);
      h.runRepo.update(r.id, { state: 'waiting', container_id: 'old-cid', container_name: `bond-app-${r.id}`, hc_machine: 'm-old' });

      await h.orchestrator.upgradeRunContainer(r.id, { apply_defaults: true });
      const updatedTicket = h.ticketRepo.get(t.id)!;
      assert.strictEqual(updatedTicket.host_browser, true, 'hub defaults enable host_browser (Playwright MCP)');
      assert.strictEqual(updatedTicket.docker, false, 'docker stays off when runner image lacks docker group');
    } finally {
      h.cleanup();
    }
  });
});
