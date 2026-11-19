import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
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
import { buildSetupState, parseRunnerManifest } from '../../src/core/setup.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { SETUP_AGENTS, type RunnerImageInfo } from '../../src/types.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

/**
 * Plan bond-app-wizard-configuracion (W-P1): the aggregated setup state in the
 * orchestrator — GET/PUT /api/v1/setup, the calculation of `complete` and the
 * agents_selected/setup_done store. The runner image is probed through the injected
 * DockerClient; no unit test touches docker.
 */

class ProbeDockerClient extends DockerClient {
  public image: RunnerImageInfo = { present: false };
  override async inspectRunnerImage(_image: string): Promise<RunnerImageInfo> {
    return this.image;
  }
}

function makeHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-setup-test-'));
  const db = initDatabase(':memory:');
  const settingsRepo = new SettingsRepository(db);
  const eventBus = new EventBus(new EventRepository(db));
  const docker = new ProbeDockerClient();
  const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });
  const orchestrator = new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settingsRepo,
    eventBus,
    docker,
    config,
    undefined,
    new FakeHcClient()
  );
  const server = createServer(orchestrator);
  return { tempDir, db, settingsRepo, docker, orchestrator, server };
}

type Harness = ReturnType<typeof makeHarness>;

async function start(h: Harness): Promise<{ port: number; baseUrl: string }> {
  await new Promise<void>((resolve) => {
    h.server.listen(0, '127.0.0.1', () => {
      const addr = h.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });
  const addr = h.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { port, baseUrl: `http://127.0.0.1:${port}` };
}

function makeRequest(h: Harness, port: number) {
  return async (
    urlPath: string,
    options: { method?: string; body?: unknown; token?: string | null } = {}
  ): Promise<{ status: number; body: any }> => {
    return new Promise((resolve, reject) => {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
      };
      if (options.token !== null) {
        reqHeaders['Authorization'] = `Bearer ${options.token ?? h.orchestrator.config.authToken}`;
      }
      const req = http.request(
        new URL(urlPath, `http://127.0.0.1:${port}`),
        { method: options.method || 'GET', headers: reqHeaders },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c.toString()));
          res.on('end', () => {
            let body: any = null;
            try {
              body = JSON.parse(raw);
            } catch {
              /* keep null */
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
        }
      );
      req.on('error', reject);
      if (options.body !== undefined) req.write(JSON.stringify(options.body));
      req.end();
    });
  };
}

describe('buildSetupState: each gap makes complete false', () => {
  const cred = (agent: string, configured: boolean) => ({ agent, configured });
  const full = {
    setup_done: false,
    agents_selected: ['pi'],
    credentials: [cred('pi', true)],
    github: { configured: true, login: 'jose' },
    image: { present: true, agents: ['pi'] },
  };

  it('everything in place: complete true, github login and image agents pass through', () => {
    const s = buildSetupState(full);
    assert.strictEqual(s.complete, true);
    assert.strictEqual(s.github.login, 'jose');
    assert.deepStrictEqual(s.image, { present: true, agents: ['pi'] });
    assert.deepStrictEqual(s.agents_selected, ['pi']);
  });

  it('gap: no GitHub credential', () => {
    const s = buildSetupState({ ...full, github: { configured: false } });
    assert.strictEqual(s.complete, false);
  });

  it('gap: zero agents with credential', () => {
    const s = buildSetupState({ ...full, credentials: [cred('pi', false), cred('agy', false)] });
    assert.strictEqual(s.complete, false);
    assert.ok(s.agents.every((a) => a.configured === false));
  });

  it('gap: runner image absent', () => {
    const s = buildSetupState({ ...full, image: { present: false } });
    assert.strictEqual(s.complete, false);
  });

  it('the aggregate lists the five wizard agents; setup_done never makes complete true', () => {
    const s = buildSetupState({ ...full, setup_done: true, credentials: [], github: { configured: false } });
    assert.deepStrictEqual(s.agents.map((a) => a.agent), [...SETUP_AGENTS]);
    assert.strictEqual(s.setup_done, true);
    assert.strictEqual(s.complete, false);
  });
});

describe('parseRunnerManifest', () => {
  it('reads agent names in order, skipping comments and blank lines', () => {
    const manifest = [
      '# runner-agents — generado por runner/setup.sh (no editar).',
      '# agent=<nombre> version=<v> config_sha256=<sha256|none> credentials=<yes|no>',
      'agent=pi version=0.1.2 config_sha256=aaa credentials=yes',
      '',
      'agent=claude version=1.0.0 config_sha256=none credentials=no',
      'agent=agy version=2 config_sha256=bbb credentials=no',
    ].join('\n');
    assert.deepStrictEqual(parseRunnerManifest(manifest), ['pi', 'claude', 'agy']);
  });

  it('empty or garbage text yields no agents', () => {
    assert.deepStrictEqual(parseRunnerManifest(''), []);
    assert.deepStrictEqual(parseRunnerManifest('hola\nadeu'), []);
  });
});

describe('SettingsRepository setup store (app_settings)', () => {
  it('unset reads as no selection and setup_done false; only given fields change', () => {
    const db = initDatabase(':memory:');
    const repo = new SettingsRepository(db);
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: false, agents_selected: [] });

    repo.saveSetupSelection({ agents_selected: ['pi', 'agy'] });
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: false, agents_selected: ['pi', 'agy'] });

    repo.saveSetupSelection({ setup_done: true });
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: true, agents_selected: ['pi', 'agy'] });

    repo.saveSetupSelection({ setup_done: false });
    assert.strictEqual(repo.getSetupSelection().setup_done, false);

    // a corrupted agents_selected reads as empty instead of throwing
    repo.setSetting('agents_selected', 'no-es-json');
    assert.deepStrictEqual(repo.getSetupSelection().agents_selected, []);
  });
});

describe('GET/PUT /api/v1/setup', () => {
  let h: Harness;
  let port: number;
  let req: ReturnType<typeof makeRequest>;

  before(async () => {
    const started = await start(h = makeHarness());
    port = started.port;
    req = makeRequest(h, port);
  });

  after(async () => {
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tempDir, { recursive: true, force: true });
  });

  it('empty database: complete false, setup_done false, every wizard agent unconfigured, image absent', async () => {
    const { status, body } = await req('/api/v1/setup');
    assert.strictEqual(status, 200);
    assert.strictEqual(body.complete, false);
    assert.strictEqual(body.setup_done, false);
    assert.deepStrictEqual(body.agents_selected, []);
    assert.deepStrictEqual(body.agents.map((a: { agent: string }) => a.agent), [...SETUP_AGENTS]);
    assert.ok(body.agents.every((a: { configured: boolean }) => a.configured === false));
    assert.strictEqual(body.github.configured, false);
    assert.strictEqual(body.image.present, false);
    assert.strictEqual(body.image.agents, undefined);
  });

  it('requires the bearer token (deny-by-default)', async () => {
    const { status } = await req('/api/v1/setup', { token: null });
    assert.strictEqual(status, 401);
  });

  it('PUT validates agents_selected: unknown agent, wrong types and non-boolean setup_done are 400', async () => {
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { agents_selected: ['opencode'] } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { agents_selected: 'pi' } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { agents_selected: ['pi', 7] } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { setup_done: 'yes' } })).status, 400);
    // nothing was persisted by the rejected writes
    const { body } = await req('/api/v1/setup');
    assert.deepStrictEqual(body.agents_selected, []);
    assert.strictEqual(body.setup_done, false);
  });

  it('PUT persists the selection (deduped) and setup_done only when given explicitly', async () => {
    const put = await req('/api/v1/setup', { method: 'PUT', body: { agents_selected: ['pi', 'agy', 'pi'] } });
    assert.strictEqual(put.status, 200);
    assert.deepStrictEqual(put.body.agents_selected, ['pi', 'agy']);
    assert.strictEqual(put.body.setup_done, false);

    const put2 = await req('/api/v1/setup', { method: 'PUT', body: { setup_done: true } });
    assert.strictEqual(put2.body.setup_done, true);
    assert.deepStrictEqual(put2.body.agents_selected, ['pi', 'agy']);

    const put3 = await req('/api/v1/setup', { method: 'PUT', body: { agents_selected: ['claude'] } });
    assert.deepStrictEqual(put3.body.agents_selected, ['claude']);
    assert.strictEqual(put3.body.setup_done, true);
  });

  it('the aggregate reflects credentials saved through the existing endpoints, without a restart', async () => {
    // with the image absent it is still not complete, whatever else is configured
    const cred = await req('/api/v1/settings/credentials/pi', {
      method: 'PUT',
      body: { config_json: '{"token":"x"}' },
    });
    assert.strictEqual(cred.status, 200);
    let setup = (await req('/api/v1/setup')).body;
    assert.strictEqual(setup.complete, false);
    assert.strictEqual(setup.agents.find((a: { agent: string }) => a.agent === 'pi').configured, true);
    assert.strictEqual(setup.github.configured, false);

    const gh = await req('/api/v1/settings/github', { method: 'PUT', body: { token: 'ghp_'.padEnd(40, 'a'), login: 'jose' } });
    assert.strictEqual(gh.status, 200);
    setup = (await req('/api/v1/setup')).body;
    assert.strictEqual(setup.complete, false); // image still absent
    assert.strictEqual(setup.github.configured, true);
    assert.strictEqual(setup.github.login, 'jose');

    // the image shows up (probe), nothing restarted: complete
    h.docker.image = { present: true, agents: ['pi', 'agy'] };
    setup = (await req('/api/v1/setup')).body;
    assert.strictEqual(setup.complete, true);
    assert.deepStrictEqual(setup.image.agents, ['pi', 'agy']);
  });

  it('PUT {} is a no-op that returns the aggregate', async () => {
    const before = (await req('/api/v1/setup')).body;
    const { status, body } = await req('/api/v1/setup', { method: 'PUT', body: {} });
    assert.strictEqual(status, 200);
    assert.strictEqual(body.setup_done, before.setup_done);
    assert.deepStrictEqual(body.agents_selected, before.agents_selected);
  });
});
