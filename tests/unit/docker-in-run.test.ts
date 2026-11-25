// Plan bond-app-ajustes-imagen P4: «Docker en el run». The ticket field, the block when the
// image does not carry the docker group, and the container options the run asks for.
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
import { DockerClient, type ContainerStartOptions, type ContainerInfo } from '../../src/runner/docker-client.ts';
import { Orchestrator, DOCKER_REQUIRED } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import type { RunnerImageInfo } from '../../src/types.ts';

class ProbeDocker extends DockerClient {
  public image: RunnerImageInfo = { present: true, tools: [] };
  public started: ContainerStartOptions[] = [];
  override async inspectRunnerImage(): Promise<RunnerImageInfo> { return this.image; }
  override async createNetwork(): Promise<string> { return 'net'; }
  override async createAndStartContainer(o: ContainerStartOptions): Promise<ContainerInfo> {
    this.started.push(o);
    throw new Error('stop here: only the options matter');
  }
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-dind-test-'));
  const db = initDatabase(':memory:');
  const tickets = new TicketRepository(db);
  const docker = new ProbeDocker();
  const orch = new Orchestrator(tickets, new RunRepository(db), new SettingsRepository(db), new EventBus(new EventRepository(db)),
    docker, loadConfig({ dbPath: ':memory:', dataDir: tempDir }), async () => {}, new FakeHcClient() as any);
  return { tempDir, tickets, docker, orch };
}

describe('Docker en el run (plan bond-app-ajustes-imagen P4)', () => {
  it('el ticket guarda docker (por defecto no) y valida el tipo', () => {
    const { tickets, tempDir } = harness();
    try {
      const plain = tickets.create({ title: 'a', repo_url: 'https://github.com/o/r.git' });
      assert.strictEqual(plain.docker, false);
      const withDocker = tickets.create({ title: 'b', repo_url: 'https://github.com/o/r.git', docker: true });
      assert.strictEqual(withDocker.docker, true);
      assert.strictEqual(tickets.update(withDocker.id, { docker: false })!.docker, false);
      assert.throws(() => tickets.create({ title: 'c', repo_url: 'https://github.com/o/r.git', docker: 'sí' as unknown as boolean }), /'docker' must be a boolean/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('sin el grupo docker en la imagen, el run queda bloqueado con el aviso; con él, el contenedor lo pide', async () => {
    const { tickets, docker, orch, tempDir } = harness();
    try {
      const t = tickets.create({ title: 'dind', repo_url: 'https://github.com/o/r.git', docker: true });
      const r1 = orch.createRun(t.id);
      const blocked = await orch.startRunForTest(r1.id, { skipClone: true });
      assert.strictEqual(blocked.state, 'blocked');
      assert.strictEqual(blocked.failure_reason, DOCKER_REQUIRED);
      assert.strictEqual(docker.started.length, 0, 'ni siquiera se crea el contenedor');

      docker.image = { present: true, tools: ['esenciales', 'docker'] };
      orch.runRepo.update(r1.id, { state: 'failed' } as never);
      const r2 = orch.createRun(t.id);
      await orch.startRunForTest(r2.id, { skipClone: true }).catch(() => {});
      assert.strictEqual(docker.started.at(-1)?.docker, true);

      const plain = tickets.create({ title: 'sin', repo_url: 'https://github.com/o/r.git' });
      const r3 = orch.createRun(plain.id);
      await orch.startRunForTest(r3.id, { skipClone: true }).catch(() => {});
      assert.strictEqual(docker.started.at(-1)?.docker, false, 'sin el check, sin privilegios');
    } finally {
      await orch.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('el alta manda docker siempre: activado salvo que se desmarque (decisión 2026-11-25)', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    const form = { title: 't', agent: 'pi', base: 'main', budget: '1', timeout: '20', mode: 'repo', repo: 'https://github.com/o/r.git' };
    assert.strictEqual(board.validateNewTicket({ ...form, docker: true }).body.docker, true);
    assert.strictEqual(board.validateNewTicket({ ...form, docker: false }).body.docker, false);
    assert.strictEqual(board.validateNewTicket(form).body.docker, true, 'sin tocar: activado');
  });

  it('hasDevcontainer: .devcontainer/ o .devcontainer.json en la rama pedida; nombres raros, false sin llamar', async () => {
    const { GitHubClient } = await import('../../src/runner/github-client.ts');
    const calls: string[] = [];
    const gh = new GitHubClient() as unknown as { call: (t: string, m: string, p: string) => Promise<{ status: number; data: unknown }>; hasDevcontainer: (t: string, o: string, r: string, ref?: string) => Promise<boolean> };
    gh.call = async (_t, _m, p) => { calls.push(p); return { status: p.includes('.devcontainer.json') ? 200 : 404, data: null }; };
    assert.strictEqual(await gh.hasDevcontainer('tok', 'o', 'r', 'feat/x'), true);
    assert.deepStrictEqual(calls, ['/repos/o/r/contents/.devcontainer?ref=feat%2Fx', '/repos/o/r/contents/.devcontainer.json?ref=feat%2Fx']);
    gh.call = async () => ({ status: 404, data: null });
    assert.strictEqual(await gh.hasDevcontainer('tok', 'o', 'r'), false);
    calls.length = 0;
    gh.call = async (_t, _m, p) => { calls.push(p); return { status: 200, data: null }; };
    assert.strictEqual(await gh.hasDevcontainer('tok', '../etc', 'r'), false);
    assert.strictEqual(calls.length, 0);
  });

  it('isHub: hub.toml en la raíz (en la rama pedida); nombres raros, false sin llamar', async () => {
    const { GitHubClient } = await import('../../src/runner/github-client.ts');
    const calls: string[] = [];
    const gh = new GitHubClient() as unknown as { call: (t: string, m: string, p: string) => Promise<{ status: number; data: unknown }>; isHub: (t: string, o: string, r: string, ref?: string) => Promise<boolean> };
    gh.call = async (_t, _m, p) => { calls.push(p); return { status: p.endsWith('hub.toml?ref=dev') ? 200 : 404, data: null }; };
    assert.strictEqual(await gh.isHub('tok', 'org', 'hub', 'dev'), true);
    assert.strictEqual(await gh.isHub('tok', 'org', 'hub'), false);
    assert.deepStrictEqual(calls, ['/repos/org/hub/contents/hub.toml?ref=dev', '/repos/org/hub/contents/hub.toml']);
    calls.length = 0;
    assert.strictEqual(await gh.isHub('tok', 'org', '../x'), false);
    assert.strictEqual(calls.length, 0);
  });
});
