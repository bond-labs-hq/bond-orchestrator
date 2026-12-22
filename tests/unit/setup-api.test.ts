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
import {
  buildSetupState,
  parseRunnerManifest,
  parseRunnerManifestTools,
  imageDrift,
  listProviderModels,
  normalizeProviderBase,
  sanitizeModelIds,
  ProviderModelsError,
} from '../../src/core/setup.ts';
import { createServer, type ServerHooks } from '../../src/server/app.ts';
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

function makeHarness(hooks: ServerHooks = {}) {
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
  const server = createServer(orchestrator, hooks);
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
    options: { method?: string; body?: unknown; token?: string | null; lang?: string } = {}
  ): Promise<{ status: number; body: any }> => {
    return new Promise((resolve, reject) => {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
        ...(options.lang ? { 'Accept-Language': options.lang } : {}),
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
    assert.deepStrictEqual(s.image, { present: true, agents: ['pi'], stale: false, missing_agents: [], missing_tools: [], extra_tools: [], apt_changed: false, recipe_changed: false });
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
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: false, agents_selected: [], suggestions_model: null, default_model: null, models: [], tools_selected: ['esenciales', 'busqueda', 'shell'], apt_extra: [] });

    repo.saveSetupSelection({ agents_selected: ['pi', 'agy'] });
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: false, agents_selected: ['pi', 'agy'], suggestions_model: null, default_model: null, models: [], tools_selected: ['esenciales', 'busqueda', 'shell'], apt_extra: [] });

    repo.saveSetupSelection({ setup_done: true });
    assert.deepStrictEqual(repo.getSetupSelection(), { setup_done: true, agents_selected: ['pi', 'agy'], suggestions_model: null, default_model: null, models: [], tools_selected: ['esenciales', 'busqueda', 'shell'], apt_extra: [] });

    repo.saveSetupSelection({ setup_done: false });
    assert.strictEqual(repo.getSetupSelection().setup_done, false);

    // a corrupted agents_selected reads as empty instead of throwing
    repo.setSetting('agents_selected', 'no-es-json');
    assert.deepStrictEqual(repo.getSetupSelection().agents_selected, []);
  });

  it('W-P4: suggestions_model stores a string or null and only changes when given', () => {
    const db = initDatabase(':memory:');
    const repo = new SettingsRepository(db);
    repo.saveSetupSelection({ agents_selected: ['pi'] });

    repo.saveSetupSelection({ suggestions_model: 'llama-3b-free' });
    assert.strictEqual(repo.getSetupSelection().suggestions_model, 'llama-3b-free');
    assert.deepStrictEqual(repo.getSetupSelection().agents_selected, ['pi']);

    repo.saveSetupSelection({ suggestions_model: null }); // «sin sugerencias»
    assert.strictEqual(repo.getSetupSelection().suggestions_model, null);

    // a corrupted value reads as null instead of throwing; PUT overwrites it
    repo.setSetting('suggestions_model', 'no-es-json');
    assert.strictEqual(repo.getSetupSelection().suggestions_model, null);
  });

  it('D-M1: default_model stores a string or null and only changes when given', () => {
    const db = initDatabase(':memory:');
    const repo = new SettingsRepository(db);
    repo.saveSetupSelection({ agents_selected: ['pi'] });

    repo.saveSetupSelection({ default_model: 'llamaswap/flash-halogen' });
    assert.strictEqual(repo.getSetupSelection().default_model, 'llamaswap/flash-halogen');
    assert.deepStrictEqual(repo.getSetupSelection().agents_selected, ['pi']);

    repo.saveSetupSelection({ default_model: null });
    assert.strictEqual(repo.getSetupSelection().default_model, null);

    repo.setSetting('default_model', 'no-es-json');
    assert.strictEqual(repo.getSetupSelection().default_model, null);
  });

  it('P3: pi_models stores a JSON string array and tolerates corrupt data', () => {
    const db = initDatabase(':memory:');
    const repo = new SettingsRepository(db);
    assert.deepStrictEqual(repo.getSetupSelection().models, []);

    repo.saveSetupSelection({ models: ['llamaswap/flash-halogen', 'ollama/qwen2.5'] });
    assert.deepStrictEqual(repo.getSetupSelection().models, ['llamaswap/flash-halogen', 'ollama/qwen2.5']);

    repo.setSetting('pi_models', 'no-es-json');
    assert.deepStrictEqual(repo.getSetupSelection().models, []);

    repo.setSetting('pi_models', JSON.stringify({ not: 'an array' }));
    assert.deepStrictEqual(repo.getSetupSelection().models, []);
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

  it('W-P4: PUT suggestions_model persists a string or null (lax: no provider check)', async () => {
    const put = await req('/api/v1/setup', { method: 'PUT', body: { suggestions_model: 'llama-3b:free' } });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.suggestions_model, 'llama-3b:free');
    assert.strictEqual((await req('/api/v1/setup')).body.suggestions_model, 'llama-3b:free');

    // «sin sugerencias» saves null; surrounding fields keep their value
    const off = await req('/api/v1/setup', { method: 'PUT', body: { suggestions_model: null } });
    assert.strictEqual(off.body.suggestions_model, null);

    // empty string reads as «sin sugerencias»; a non-string is rejected without saving
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { suggestions_model: '  ' } })).body.suggestions_model, null);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { suggestions_model: 42 } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup')).body.suggestions_model, null);
  });

  it('D-M1: PUT default_model persists a string or null (lax: no provider check)', async () => {
    const put = await req('/api/v1/setup', { method: 'PUT', body: { default_model: 'llamaswap/flash-halogen' } });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.default_model, 'llamaswap/flash-halogen');
    assert.strictEqual((await req('/api/v1/setup')).body.default_model, 'llamaswap/flash-halogen');

    // null removes the default; surrounding fields keep their value
    const off = await req('/api/v1/setup', { method: 'PUT', body: { default_model: null } });
    assert.strictEqual(off.body.default_model, null);

    // empty string reads as null; a non-string is rejected without saving
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { default_model: '  ' } })).body.default_model, null);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { default_model: 42 } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup')).body.default_model, null);
  });

  it('P3: PUT models accepts a sanitized list of strings and GET /setup returns it', async () => {
    const initRes = await req('/api/v1/setup');
    assert.deepStrictEqual(initRes.body.models, []);

    const put = await req('/api/v1/setup', {
      method: 'PUT',
      body: {
        models: ['  llamaswap/flash-halogen  ', 'ollama/qwen2.5', '', '  ', 'ollama/qwen2.5'],
      },
    });
    assert.strictEqual(put.status, 200);
    assert.deepStrictEqual(put.body.models, ['llamaswap/flash-halogen', 'ollama/qwen2.5']);

    const get = await req('/api/v1/setup');
    assert.deepStrictEqual(get.body.models, ['llamaswap/flash-halogen', 'ollama/qwen2.5']);

    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { models: 'not-an-array' } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { models: [123] } })).status, 400);
  });
});

// --- W-P4: provider model list proxy and supi injection -----------------------------------

/** Stub of an OpenAI-compatible /models endpoint; also records the Authorization seen. */
function startStubProvider(): Promise<{ port: number; auth: Array<string | undefined>; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const auth: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      auth.push(req.headers.authorization as string | undefined);
      const path = req.url ?? '';
      if (path === '/v1/models' || path === '/bare/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: ' llama-3b:free ' }, { id: 'gpt-4o' }, { id: 'llama-3b:free' }, 7, { id: '' }, { name: 'qwen-flash' }],
          })
        );
      } else if (path === '/nojson/models') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('no soy JSON');
      } else if (path === '/empty/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [] }));
      } else if (path === '/boom/models') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('kaput');
      } else if (path === '/hang/models') {
        // never answers: the timeout must fire
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        auth,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

describe('listProviderModels / normalizeProviderBase / sanitizeModelIds (W-P4)', () => {
  let stub: Awaited<ReturnType<typeof startStubProvider>>;
  before(async () => {
    stub = await startStubProvider();
  });
  after(() => stub.close());

  it('normalizeProviderBase mirrors the builder: /v1 suggested, trailing slash trimmed, non-http rejected', () => {
    assert.strictEqual(normalizeProviderBase('http://192.168.1.20:11434'), 'http://192.168.1.20:11434/v1');
    assert.strictEqual(normalizeProviderBase('https://api.example.com/'), 'https://api.example.com/v1');
    assert.strictEqual(normalizeProviderBase('https://lan.local/custom/v1'), 'https://lan.local/custom/v1');
    assert.strictEqual(normalizeProviderBase('ftp://nope'), null);
    assert.strictEqual(normalizeProviderBase(''), null);
  });

  it('sanitizeModelIds: deduped non-empty ids from data[], models[] or a bare array', () => {
    assert.deepStrictEqual(sanitizeModelIds({ data: [{ id: 'a' }, 'b', { name: 'c' }, 7, { id: ' ' }] }), ['a', 'b', 'c']);
    assert.deepStrictEqual(sanitizeModelIds({ models: ['x', 'x', 'y'] }), ['x', 'y']);
    assert.deepStrictEqual(sanitizeModelIds(['p', { id: 'q' }]), ['p', 'q']);
    assert.deepStrictEqual(sanitizeModelIds(null), []);
    assert.deepStrictEqual(sanitizeModelIds({}), []);
  });

  it('GET {base}/models with the key as Bearer header; ids sanitized (trimmed, deduped)', async () => {
    const models = await listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}`, apiKey: ' sk-test ' });
    assert.deepStrictEqual(models, ['llama-3b:free', 'gpt-4o', 'qwen-flash']);
    assert.strictEqual(stub.auth.at(-1), 'Bearer sk-test');
    await listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}/bare` });
    assert.strictEqual(stub.auth.at(-1), undefined, 'without a key no Authorization header');
  });

  it('unreachable, timeout, non-JSON, HTTP error and empty answers all throw ProviderModelsError without echoing the key', async () => {
    await assert.rejects(listProviderModels({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sekret' }), (err: Error) =>
      err instanceof ProviderModelsError && !err.message.includes('sekret'));
    await assert.rejects(
      listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}/hang`, timeoutMs: 150 }),
      (err: Error) => err instanceof ProviderModelsError && /timed out/.test(err.message)
    );
    await assert.rejects(listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}/boom` }), ProviderModelsError);
    await assert.rejects(listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}/nojson` }), /not JSON/);
    await assert.rejects(listProviderModels({ baseUrl: `http://127.0.0.1:${stub.port}/empty` }), /no models/);
    await assert.rejects(listProviderModels({ baseUrl: 'no-es-url' }), /base_url/);
  });
});

describe('POST /api/v1/setup/models', () => {
  let h: Harness;
  let port: number;
  let req: ReturnType<typeof makeRequest>;
  let stub: Awaited<ReturnType<typeof startStubProvider>>;

  before(async () => {
    const started = await start((h = makeHarness()));
    port = started.port;
    req = makeRequest(h, port);
    stub = await startStubProvider();
  });

  after(async () => {
    await stub.close();
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    fs.rmSync(h.tempDir, { recursive: true, force: true });
  });

  it('requires the bearer token like every endpoint (N6)', async () => {
    const { status } = await req('/api/v1/setup/models', { method: 'POST', body: { base_url: 'http://127.0.0.1:9/v1' }, token: null });
    assert.strictEqual(status, 401);
  });

  it('bad base_url is a 400 before touching the network', async () => {
    assert.strictEqual((await req('/api/v1/setup/models', { method: 'POST', body: {} })).status, 400);
    assert.strictEqual((await req('/api/v1/setup/models', { method: 'POST', body: { base_url: 'ftp://x/v1' } })).status, 400);
    assert.strictEqual((await req('/api/v1/setup/models', { method: 'POST', body: { base_url: 42 } })).status, 400);
  });

  it('criterio 1: reachable provider → { models } sanitized; the key reaches the provider, never the response', async () => {
    const { status, body } = await req('/api/v1/setup/models', {
      method: 'POST',
      body: { base_url: `http://127.0.0.1:${stub.port}/v1`, api_key: 'sk-never-log' },
    });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body.models, ['llama-3b:free', 'gpt-4o', 'qwen-flash']);
    assert.ok(!JSON.stringify(body).includes('sk-never-log'), 'the key never comes back');
    assert.ok(stub.auth.includes('Bearer sk-never-log'), 'the provider got the key as Bearer');
  });

  it('unreachable or broken provider → 502 with a short message, no key echo (manual entry keeps working)', async () => {
    const res = await req('/api/v1/setup/models', { method: 'POST', body: { base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-quiet' } });
    assert.strictEqual(res.status, 502);
    assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
    assert.ok(!JSON.stringify(res.body).includes('sk-quiet'));
    const boom = await req('/api/v1/setup/models', { method: 'POST', body: { base_url: `http://127.0.0.1:${stub.port}/boom` } });
    assert.strictEqual(boom.status, 502);
  });
});

describe('supi suggestions config injected per run (W-P4)', () => {
  it('writes ~/.pi/agent/supi/config.json with the stored model, next to models.json and honoring home', async () => {
    const h = makeHarness();
    try {
      h.settingsRepo.setCredential('pi', '{"providers":{"lan":{}}');
      h.settingsRepo.saveSetupSelection({ suggestions_model: 'llama-3b:free' });
      const calls: Array<{ command: string[]; input: string }> = [];
      (h.orchestrator.dockerClient as unknown as Record<string, unknown>).injectStdin = async (
        _c: string,
        command: string[],
        input: string
      ) => {
        calls.push({ command, input });
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const written = await h.orchestrator.injectCredentials('ctr', ['pi']);
      const models = calls.find((c) => c.command.some((x) => x.endsWith('.pi/agent/models.json')));
      const supi = calls.find((c) => c.command.some((x) => x.endsWith('.pi/agent/supi/config.json')));
      assert.ok(models, 'models.json still written as before');
      assert.ok(supi, 'supi config written when a suggestions model is stored');
      assert.strictEqual(JSON.parse(supi!.input).promptSuggestions.model, 'llama-3b:free');
      assert.ok(written.some((p) => p.endsWith('/.pi/agent/supi/config.json')));

      // «sin sugerencias» (null) writes nothing beyond the credential itself.
      calls.length = 0;
      h.settingsRepo.saveSetupSelection({ suggestions_model: null });
      await h.orchestrator.injectCredentials('ctr', ['pi']);
      assert.ok(!calls.some((c) => c.command.join(' ').includes('supi')), 'no supi config with null');

      // A stored model only matters for runs that involve pi.
      calls.length = 0;
      h.settingsRepo.saveSetupSelection({ suggestions_model: 'm' });
      await h.orchestrator.injectCredentials('ctr', ['claude']);
      assert.strictEqual(calls.length, 0, 'claude-only run injects nothing (no credential, no supi)');

      // the hub agent's throwaway home gets its own copy next to its models.json.
      calls.length = 0;
      await h.orchestrator.injectCredentials('ctr', ['pi'], '/tmp/hub-home');
      assert.ok(calls.some((c) => c.command.includes('/tmp/hub-home/.pi/agent/supi/config.json')));
    } finally {
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('LOOP P1: «Modo loop» through the API', () => {
  it('POST /tickets takes loop on a hub (400 on a single repo); GET/PUT /settings/loop; loop is pinned while a run is active', async () => {
    const h = makeHarness();
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      assert.deepStrictEqual((await req('/api/v1/settings/loop')).body, { max_iterations: 10, stall_iterations: 3 });
      assert.strictEqual((await req('/api/v1/settings/loop', { method: 'PUT', body: { max_iterations: 0 } })).status, 400);
      assert.deepStrictEqual((await req('/api/v1/settings/loop', { method: 'PUT', body: { max_iterations: 15 } })).body, { max_iterations: 15, stall_iterations: 3 });

      const route = '/api/v1/settings/loop/team';
      assert.equal((await req(route)).body.max_reviews, 3);
      const lead = { agent: 'pi', model: 'local/demo' };
      assert.equal((await req(route, { method: 'PUT', body: { lead, max_reviews: 2 } })).status, 200);
      assert.equal((await req(route, { method: 'PUT', body: { reviewer: { agent: 'unknown' } } })).status, 400);
      assert.deepEqual((await req(route)).body.lead, lead);
      const hub = await req('/api/v1/tickets', { method: 'POST', body: { title: 'h', hub_url: 'https://github.com/o/hub.git', target_branch: 'feat/x', loop: { enabled: true } } });
      assert.strictEqual(hub.status, 201, JSON.stringify(hub.body));
      assert.deepStrictEqual(hub.body.loop, { enabled: true, max_iterations: 15 });
      assert.equal(hub.body.model, lead.model);
      const single = await req('/api/v1/tickets', { method: 'POST', lang: 'es-ES,es;q=0.9,en;q=0.8', body: { title: 's', repo_url: 'https://github.com/o/r.git', loop: { enabled: true } } });
      assert.strictEqual(single.status, 400);
      assert.match(String(single.body.error), /tickets de hub/);

      const run = h.orchestrator.runRepo.create(hub.body.id);
      h.orchestrator.runRepo.update(run.id, { state: 'running' });
      const patched = await req(`/api/v1/tickets/${hub.body.id}`, { method: 'PATCH', body: { loop: { enabled: false } } });
      assert.strictEqual(patched.status, 409, `pinned while ${run.id} is active`);
      // A finished run still holds its container (active); a failed one frees the ticket.
      h.orchestrator.runRepo.update(run.id, { state: 'failed' });
      const free = await req(`/api/v1/tickets/${hub.body.id}`, { method: 'PATCH', body: { loop: { enabled: true, max_iterations: null } } });
      assert.strictEqual(free.status, 200, JSON.stringify(free.body));
      assert.deepStrictEqual(free.body.loop, { enabled: true, max_iterations: null });
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('pi compaction tuned per run (bond#92)', () => {
  it('sends the small-window overrides (never the models.json keys) to the run’s settings.json, honoring home', async () => {
    const h = makeHarness();
    try {
      h.settingsRepo.setCredential('pi', JSON.stringify({
        providers: { llamaswap: { apiKey: 'sk-never-in-settings', models: [{ id: 'flash-halogen', contextWindow: 131072 }, { id: 'big', contextWindow: 1_000_000 }] } },
      }));
      const calls: Array<{ command: string[]; input: string }> = [];
      (h.orchestrator.dockerClient as unknown as Record<string, unknown>).injectStdin = async (_c: string, command: string[], input: string) => {
        calls.push({ command, input });
        return { stdout: 'added=1\n', stderr: '', exitCode: 0 };
      };
      const written = await h.orchestrator.injectCredentials('ctr', ['pi'], '/tmp/hub-home');
      const tune = calls.find((c) => c.command.includes('bond-pi-compaction'));
      assert.ok(tune, 'compaction merge ran');
      assert.strictEqual(tune!.command.at(-1), '/tmp/hub-home/.pi/agent/settings.json');
      assert.deepStrictEqual(JSON.parse(tune!.input), { 'llamaswap/flash-halogen': { reserveTokens: 32768, keepRecentTokens: 15728 } });
      assert.ok(!tune!.input.includes('sk-never'), 'the provider key never goes to settings.json');
      assert.ok(written.includes('/tmp/hub-home/.pi/agent/settings.json'));

      // Only large models: no merge at all; a failing merge never blocks the run.
      calls.length = 0;
      h.settingsRepo.setCredential('pi', JSON.stringify({ providers: { p: { models: [{ id: 'm', contextWindow: 1_000_000 }] } } }));
      await h.orchestrator.injectCredentials('ctr', ['pi']);
      assert.ok(!calls.some((c) => c.command.includes('bond-pi-compaction')));
      h.settingsRepo.setCredential('pi', JSON.stringify({ providers: { p: { models: [{ id: 'm', contextWindow: 65536 }] } } }));
      (h.orchestrator.dockerClient as unknown as Record<string, unknown>).injectStdin = async (_c: string, command: string[]) =>
        command.includes('bond-pi-compaction') ? { stdout: '', stderr: 'no node', exitCode: 127 } : { stdout: '', stderr: '', exitCode: 0 };
      const w2 = await h.orchestrator.injectCredentials('ctr', ['pi']);
      assert.ok(!w2.some((p) => p.endsWith('settings.json')));
    } finally {
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('POST /system/rebuild: agent list and options (image plan P2)', () => {
  it('rejects bad agent lists with 400 before docker is ever invoked', async () => {
    const h = makeHarness();
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      // endpoint shape check
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: { agents: [] } })).status, 400);
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: { agents: 'pi' } })).status, 400);
      // builder validation (unknown/duplicate agents): fails before any docker call
      const bad = await req('/api/v1/system/rebuild', { method: 'POST', body: { agents: ['nope'] } });
      assert.strictEqual(bad.status, 400);
      assert.match(String(bad.body.error), /unsupported agent/);
      const dup = await req('/api/v1/system/rebuild', { method: 'POST', body: { agents: ['pi', 'pi'] } });
      assert.strictEqual(dup.status, 400);
      // staged paths need a data dir context; outside paths are refused (400, no build)
      const outside = await req('/api/v1/system/rebuild', {
        method: 'POST',
        body: { agents: ['pi'], config_dir: '/etc' },
      });
      assert.strictEqual(outside.status, 400);
      assert.match(String(outside.body.error), /data dir/);
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('without an agent list, keeps the wizard selection (Ajustes «Rebuild…» used to drop to pi only)', async () => {
    const h = makeHarness();
    const seen: Array<string[] | undefined> = [];
    (h.orchestrator as unknown as { rebuildImpl: (i: string, o?: { agents?: string[] }) => Promise<void> }).rebuildImpl =
      async (_image, options) => { seen.push(options?.agents); };
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      // nothing chosen: setup.sh's own default (no --agents)
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: {} })).status, 200);
      h.settingsRepo.saveSetupSelection({ agents_selected: ['pi', 'agy', 'claude'] });
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: {} })).status, 200);
      // an explicit list still wins
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: { agents: ['pi'] } })).status, 200);
      assert.deepStrictEqual(seen, [undefined, ['pi', 'agy', 'claude'], ['pi']]);
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('POST /system/restart («Reiniciar orquestador» en Ajustes)', () => {
  it('answers 202 and only then asks the process to restart', async () => {
    let restarts = 0;
    const h = makeHarness({ onRestart: () => { restarts++; } });
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const res = await req('/api/v1/system/restart', { method: 'POST' });
      assert.strictEqual(res.status, 202);
      assert.deepStrictEqual(res.body, { restarting: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(restarts, 1);
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('needs the token (D13) and is 501 when the process cannot restart', async () => {
    let restarts = 0;
    const withHook = makeHarness({ onRestart: () => { restarts++; } });
    const bare = makeHarness();
    const a = await start(withHook);
    const b = await start(bare);
    try {
      assert.strictEqual((await makeRequest(withHook, a.port)('/api/v1/system/restart', { method: 'POST', token: null })).status, 401);
      assert.strictEqual((await makeRequest(bare, b.port)('/api/v1/system/restart', { method: 'POST' })).status, 501);
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(restarts, 0);
    } finally {
      withHook.server.close();
      bare.server.close();
      fs.rmSync(withHook.tempDir, { recursive: true, force: true });
      fs.rmSync(bare.tempDir, { recursive: true, force: true });
    }
  });
});

describe('herramientas de la imagen (plan bond-app-ajustes-imagen P2)', () => {
  it('parseRunnerManifestTools lee los grupos y los paquetes extra; una imagen vieja no trae ninguno', () => {
    const manifest = '# runner-agents\nagent=pi version=1 config_sha256=none credentials=no\ngroup=esenciales installed=yes\ngroup=shell installed=yes\napt_extra=graphviz,tmux\ntool=gh installed=yes\n';
    assert.deepStrictEqual(parseRunnerManifestTools(manifest), { tools: ['esenciales', 'shell'], apt_extra: ['graphviz', 'tmux'] });
    assert.deepStrictEqual(parseRunnerManifestTools('agent=pi version=1\n'), { tools: [], apt_extra: [] });
  });

  it('imageDrift: faltan agentes o grupos, sobran grupos o cambian los paquetes → desfasada', () => {
    const sel = { agents_selected: ['pi', 'claude'], tools_selected: ['esenciales', 'shell'], apt_extra: ['tmux'] };
    const same = imageDrift({ present: true, agents: ['pi', 'claude'], tools: ['esenciales', 'shell'], apt_extra: ['tmux'] }, sel);
    assert.strictEqual(same.stale, false);
    const d = imageDrift({ present: true, agents: ['pi'], tools: ['esenciales', 'go'], apt_extra: [] }, sel);
    assert.deepStrictEqual(d, { stale: true, missing_agents: ['claude'], missing_tools: ['shell'], extra_tools: ['go'], apt_changed: true, recipe_changed: false });
    // La receta: misma huella → al día; otra o ninguna (imagen anterior a la etiqueta) → desfasada.
    const img = { present: true, agents: ['pi', 'claude'], tools: ['esenciales', 'shell'], apt_extra: ['tmux'] };
    assert.strictEqual(imageDrift({ ...img, recipe: 'abc' }, sel, 'abc').stale, false);
    assert.deepStrictEqual([imageDrift({ ...img, recipe: 'abc' }, sel, 'def').stale, imageDrift({ ...img, recipe: 'abc' }, sel, 'def').recipe_changed], [true, true]);
    assert.strictEqual(imageDrift(img, sel, 'def').recipe_changed, true, 'sin etiqueta: desfasada');
    assert.strictEqual(imageDrift(img, sel).recipe_changed, false, 'sin receta actual conocida no se marca');
    assert.strictEqual(imageDrift({ present: false }, sel).stale, false, 'sin imagen no hay desfase: hay que construirla');
    // an image built before the catalog: every chosen group is missing
    assert.deepStrictEqual(imageDrift({ present: true, agents: ['pi', 'claude'] }, { ...sel, apt_extra: [] }).missing_tools, ['esenciales', 'shell']);
  });

  it('GET/PUT /setup: catálogo, selección por defecto, validación y rebuild con la selección', async () => {
    const h = makeHarness();
    const { runnerRecipeHash } = await import('../../src/runner/image-builder.ts');
    h.docker.image = { present: true, agents: ['pi'], tools: ['esenciales', 'busqueda', 'shell'], apt_extra: [], recipe: runnerRecipeHash() };
    const builds: Array<Record<string, unknown> | undefined> = [];
    (h.orchestrator as unknown as { rebuildImpl: (i: string, o?: Record<string, unknown>) => Promise<void> }).rebuildImpl =
      async (_image, options) => { builds.push(options); };
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const first = await req('/api/v1/setup');
      assert.deepStrictEqual(first.body.tools_selected, ['esenciales', 'busqueda', 'shell'], 'por defecto, los del catálogo');
      assert.deepStrictEqual(first.body.apt_extra, []);
      assert.strictEqual(first.body.image.stale, false);
      const ids = (first.body.catalog as Array<{ id: string; default: boolean; size_mb: number }>).map((g) => g.id);
      assert.deepStrictEqual(ids.slice(0, 3), ['esenciales', 'busqueda', 'shell']);
      assert.ok((first.body.catalog as Array<{ size_mb: number }>).every((g) => g.size_mb > 0));

      const put = await req('/api/v1/setup', { method: 'PUT', body: { tools_selected: ['go', 'shell'], apt_extra: ['tmux'] } });
      assert.strictEqual(put.status, 200);
      assert.deepStrictEqual(put.body.tools_selected, ['shell', 'go'], 'en el orden del catálogo');
      assert.deepStrictEqual(put.body.apt_extra, ['tmux']);
      assert.strictEqual(put.body.image.stale, true);
      assert.deepStrictEqual(put.body.image.missing_tools, ['go']);
      assert.deepStrictEqual(put.body.image.extra_tools, ['esenciales', 'busqueda']);

      assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { tools_selected: ['cobol'] } })).status, 400);
      assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { apt_extra: ['--yes'] } })).status, 400);
      assert.strictEqual((await req('/api/v1/setup', { method: 'PUT', body: { tools_selected: 'shell' } })).status, 400);

      // «Reconstruir» sin lista: la selección guardada; con lista: la suya.
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: {} })).status, 200);
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: { tools: [], apt_extra: [] } })).status, 200);
      assert.deepStrictEqual([builds[0]?.tools, builds[0]?.apt_extra], [['shell', 'go'], ['tmux']]);
      assert.deepStrictEqual([builds[1]?.tools, builds[1]?.apt_extra], [[], []]);
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('GET /system/rebuild: progreso del build', () => {
  it('idle al empezar; mientras corre, paso y detalle; al acabar, ok o el error', async () => {
    const h = makeHarness();
    let release: () => void = () => {};
    let fail = false;
    (h.orchestrator as unknown as { rebuildImpl: (i: string, o?: { on_progress?: (p: { step: number; total: number; detail: string }) => void }) => Promise<void> }).rebuildImpl =
      async (_image, options) => {
        options?.on_progress?.({ step: 7, total: 27, detail: 'agente instalado: pi@1.5.1' });
        await new Promise<void>((r) => { release = r; });
        if (fail) throw new Error('boom');
      };
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const idle = await req('/api/v1/system/rebuild');
      assert.strictEqual(idle.status, 200);
      assert.strictEqual(idle.body.running, false);
      const pending = req('/api/v1/system/rebuild', { method: 'POST', body: {} });
      await new Promise((r) => setTimeout(r, 30));
      const mid = await req('/api/v1/system/rebuild');
      assert.deepStrictEqual([mid.body.running, mid.body.step, mid.body.total, mid.body.detail], [true, 7, 27, 'agente instalado: pi@1.5.1']);
      assert.ok(mid.body.started_at);
      release();
      assert.strictEqual((await pending).status, 200);
      const done = await req('/api/v1/system/rebuild');
      assert.deepStrictEqual([done.body.running, done.body.ok, done.body.error], [false, true, null]);
      fail = true;
      const failing = req('/api/v1/system/rebuild', { method: 'POST', body: {} });
      await new Promise((r) => setTimeout(r, 30));
      release();
      assert.notStrictEqual((await failing).status, 200);
      const bad = await req('/api/v1/system/rebuild');
      assert.deepStrictEqual([bad.body.running, bad.body.ok, bad.body.error], [false, false, 'boom']);
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('PUT /settings/credentials/pi: la clave del provider no se pierde al reconfigurar', () => {
  it('sin apiKey conserva la guardada del mismo provider; sin ninguna previa, «none»; con una nueva, la nueva', async () => {
    const { keepPiKeys } = await import('../../src/db/settings-repo.ts');
    const doc = (key?: string, name = 'lan') => JSON.stringify({ providers: { [name]: { baseUrl: 'http://h/v1', api: 'openai-completions', ...(key !== undefined ? { apiKey: key } : {}), models: [{ id: 'm' }] } } });
    const key = (json: string, name = 'lan') => JSON.parse(json).providers[name].apiKey;
    assert.strictEqual(key(keepPiKeys(doc('sk-1'), doc())), 'sk-1', 'conserva la anterior');
    assert.strictEqual(key(keepPiKeys(doc('sk-1'), doc(''))), 'sk-1', 'vacía también');
    assert.strictEqual(key(keepPiKeys(doc('sk-1'), doc('sk-2'))), 'sk-2', 'una nueva gana');
    assert.strictEqual(key(keepPiKeys(null, doc())), 'none', 'sin previa: none');
    assert.strictEqual(key(keepPiKeys(doc('sk-1', 'otro'), doc()), 'lan'), 'none', 'de otro provider no se copia');
    assert.strictEqual(keepPiKeys(doc('sk-1'), 'no-json'), 'no-json');

    const h = makeHarness();
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      assert.strictEqual((await req('/api/v1/settings/credentials/pi', { method: 'PUT', body: { config_json: doc('sk-secret'), provider: 'lan' } })).status, 200);
      assert.strictEqual((await req('/api/v1/settings/credentials/pi', { method: 'PUT', body: { config_json: doc(), provider: 'lan' } })).status, 200);
      assert.strictEqual(key(h.settingsRepo.getCredential('pi')!.config_json), 'sk-secret');
      const res = await req('/api/v1/settings/credentials/codex', { method: 'PUT', body: { config_json: doc() } });
      assert.strictEqual(res.status, 200);
      assert.ok(!('apiKey' in JSON.parse(h.settingsRepo.getCredential('codex')!.config_json).providers.lan), 'solo pi');
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});

describe('Accept-Language: the API answers in English or Spanish', () => {
  it('error texts follow the header; codes, statuses and fields do not', async () => {
    const h = makeHarness();
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const en = await req('/api/v1/nope');
      const es = await req('/api/v1/nope', { lang: 'es' });
      assert.deepStrictEqual([en.status, en.body], [404, { error: 'Not found' }]);
      assert.deepStrictEqual([es.status, es.body], [404, { error: 'No encontrado' }]);

      // A text the core throws (ticket-repo, in Spanish) is re-rendered per request.
      const body = { title: 's', repo_url: 'https://github.com/o/r.git', loop: { enabled: true } };
      assert.strictEqual((await req('/api/v1/tickets', { method: 'POST', body })).body.error, 'Loop mode is only available on hub tickets or Dockerless tickets');
      assert.strictEqual((await req('/api/v1/tickets', { method: 'POST', body, lang: 'es' })).body.error, 'El modo loop solo está disponible en tickets de hub o sin contenedor');
      // ...and one written in English (with a variable) too.
      const noTitle = { title: '', repo_url: 'https://github.com/o/r.git', base_branch: 'b@d..' };
      assert.match(String((await req('/api/v1/tickets', { method: 'POST', body: { ...noTitle, title: 't' }, lang: 'es' })).body.error), /^base_branch no válida 'b@d\.\.'$/);

      // Codes stay as they are in both languages.
      assert.deepStrictEqual((await req('/api/v1/hubs/jobs/0123456789ab', { lang: 'es' })).body, { error: 'hub_job_not_found' });
      assert.deepStrictEqual((await req('/api/v1/hubs/jobs/0123456789ab')).body, { error: 'hub_job_not_found' });

      // A header with English first stays English; no header is English.
      assert.strictEqual((await req('/api/v1/nope', { lang: 'en-US,es;q=0.9' })).body.error, 'Not found');
      assert.strictEqual((await req('/api/v1/nope', { lang: 'en;q=0.5,es-MX' })).body.error, 'No encontrado');
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('GET /system/rebuild: the shared build status is rendered in each client language', async () => {
    const h = makeHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let progressed!: () => void;
    const started = new Promise<void>((resolve) => { progressed = resolve; });
    (h.orchestrator as unknown as { rebuildImpl: (i: string, o?: { on_progress?: (p: unknown) => void }) => Promise<void> }).rebuildImpl =
      async (_image, options) => {
        options?.on_progress?.({ step: 0, total: 0, detail: 'Preparando el build…', detail_key: 'rebuild.preparing' });
        progressed();
        await gate;
      };
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const build = req('/api/v1/system/rebuild', { method: 'POST', body: {} });
      await started;
      assert.strictEqual((await req('/api/v1/system/rebuild')).body.detail, 'Preparing the build…');
      assert.strictEqual((await req('/api/v1/system/rebuild', { lang: 'es' })).body.detail, 'Preparando el build…');
      // A second build at the same time: 409 in the client's language.
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: {}, lang: 'es' })).body.error, 'Ya hay una reconstrucción en marcha');
      assert.strictEqual((await req('/api/v1/system/rebuild', { method: 'POST', body: {} })).body.error, 'A rebuild is already in progress');
      release();
      assert.strictEqual((await build).status, 200);
      const en = (await req('/api/v1/system/rebuild')).body;
      assert.strictEqual(en.detail, 'Image ready');
      assert.strictEqual(en.detail_key, undefined, 'the key stays inside');
      assert.strictEqual((await req('/api/v1/system/rebuild', { lang: 'es' })).body.detail, 'Imagen lista');
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('GET /setup: the tool groups of Ajustes → Imagen in the client language', async () => {
    const h = makeHarness();
    const { port } = await start(h);
    const req = makeRequest(h, port);
    try {
      const pick = (body: any, id: string) => body.catalog.find((g: { id: string }) => g.id === id);
      const en = (await req('/api/v1/setup')).body;
      const es = (await req('/api/v1/setup', { lang: 'es' })).body;
      assert.deepStrictEqual([pick(en, 'busqueda').label, pick(en, 'busqueda').description], ['Code search', 'ast-grep and shellcheck']);
      assert.deepStrictEqual([pick(es, 'busqueda').label, pick(es, 'busqueda').description], ['Búsqueda de código', 'ast-grep y shellcheck']);
      assert.strictEqual(pick(en, 'busqueda').size_mb, pick(es, 'busqueda').size_mb);
      assert.deepStrictEqual(en.catalog.map((g: { id: string }) => g.id), es.catalog.map((g: { id: string }) => g.id));
    } finally {
      h.server.close();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});
