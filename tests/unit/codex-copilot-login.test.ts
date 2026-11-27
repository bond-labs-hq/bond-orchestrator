// Plan bond-app-codex-copilot P2: codex (ChatGPT, browser callback replayed in the login
// container) and copilot (device code) logins over the same manager as agy and claude, kept
// as credentials (never in the API), injected per run, launched unattended and blocking
// without a session.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import http, { type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository, credentialAccount } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, LOGIN_REQUIRED, signedOutOn } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { codexCallbackUrl, COPILOT_LOGIN_SPEC, type AgyLoginDriver } from '../../src/core/agy-login.ts';
import type { Ticket } from '../../src/types.ts';

const jwt = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const CODEX_AUTH = JSON.stringify({
  auth_mode: 'chatgpt',
  OPENAI_API_KEY: null,
  tokens: { id_token: jwt({ email: 'ana@example.com' }), access_token: 'acc-SECRET-1', refresh_token: 'rt-SECRET-1', account_id: 'x' },
  last_refresh: '2026-11-24T09:21:24Z',
});
const COPILOT_CONFIG = `// User settings belong in settings.json.
// This file is managed automatically.
{
  "authTokens": { "https://github.com:octo-cat": { "token": "gho_SECRET123" } },
  "loggedInUsers": [{ "host": "https://github.com", "login": "octo-cat", "kind": "githubDotCom" }],
  "lastLoggedInUser": { "host": "https://github.com", "login": "octo-cat" }
}`;
const CODEX_URL_PANE = [
  'Starting local login server on http://localhost:1455.',
  'If your browser did not open, navigate to this URL to authenticate:',
  'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_X&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=c&code_challenge_method=S256&state=st4te&scope=openid',
  'On a remote or headless machine? Use `codex login --device-auth` instead.',
].join('\n');
const COPILOT_PANE = [
  'To authenticate, visit https://github.com/login/device and enter code A10B-9346',
  'Waiting for authorization...',
  '\x1b]52;c;QTEwQi05MzQ2\x07Failed to open browser. Please visit https://github.com/login/device and enter the code A10B-9346 manually.',
].join('\n');

class FakeDriver implements AgyLoginDriver {
  public spawned: string[] = [];
  public removed: string[] = [];
  public sessions: Array<{ name: string; container: string; command?: string }> = [];
  public keys: Array<{ keys: string; literal?: boolean }> = [];
  public execs: string[][] = [];
  public missing: string[] = [];
  public execStatus = '302';
  public files: Record<string, string> = {};
  public pane = '';
  async spawnContainer(name: string): Promise<void> { this.spawned.push(name); }
  async removeContainer(name: string): Promise<void> { this.removed.push(name); }
  async startTmuxSession(name: string, container: string, command?: string): Promise<void> { this.sessions.push({ name, container, command }); }
  async captureTmuxPane(): Promise<string> { return this.pane; }
  async sendTmuxKeys(_s: string, keys: string, literal = false): Promise<void> { this.keys.push({ keys, literal }); }
  async killTmuxSession(): Promise<void> {}
  async readContainerTokenFile(_c: string, file?: string): Promise<string | null> { return (file && this.files[file]) || null; }
  public checked: string[] = [];
  async execInContainer(_c: string, argv: string[]): Promise<{ code: number; stdout: string }> {
    // The login first checks the agent is in the image (issue #7): recorded apart.
    if (argv[0] === 'sh' && String(argv[2]).startsWith('command -v')) {
      this.checked.push(argv[4]);
      return { code: this.missing.includes(argv[4]) ? 1 : 0, stdout: '' };
    }
    this.execs.push(argv);
    return { code: 0, stdout: argv[0] === 'curl' ? this.execStatus : '' };
  }
}

describe('codex y copilot: login y runs (plan bond-app-codex-copilot P2)', () => {
  let server: Server;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let settingsRepo: SettingsRepository;
  let ticketRepo: TicketRepository;
  let tempDir: string;
  let driver: FakeDriver;
  const AUTH = 'secret-test-token-123456';

  const request = (p: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any; raw: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request(new URL(p, baseUrl), { method, headers: { Authorization: `Bearer ${AUTH}`, 'Content-Type': 'application/json' } }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => { let b: any; try { b = JSON.parse(raw); } catch { b = raw; } resolve({ status: res.statusCode || 0, body: b, raw }); });
      });
      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });

  const waitFor = async (pred: () => Promise<boolean>, ms = 3000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { if (await pred()) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timeout');
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-cxcp-test-'));
    driver = new FakeDriver();
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: AUTH, runnerImage: 'bond-app-runner:p7' });
    const db = initDatabase(config.dbPath);
    settingsRepo = new SettingsRepository(db, tempDir);
    ticketRepo = new TicketRepository(db);
    orchestrator = new Orchestrator(ticketRepo, new RunRepository(db), settingsRepo, new EventBus(new EventRepository(db)),
      new DockerClient(), config, async () => {}, new FakeHcClient() as any, undefined, driver);
    server = createServer(orchestrator);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterEach(async () => {
    await orchestrator.stop();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('codexCallbackUrl: solo la vuelta de codex a 127.0.0.1:1455, con code y state', () => {
    const ok = 'http://127.0.0.1:1455/auth/callback?code=ac.1.AbC-_d&scope=openid+profile&state=st4te&iss=https%3A%2F%2Fauth.openai.com';
    assert.strictEqual(codexCallbackUrl(ok), ok);
    assert.strictEqual(codexCallbackUrl(ok.replace('127.0.0.1', 'localhost')), ok, 'localhost se normaliza');
    for (const bad of [
      'https://127.0.0.1:1455/auth/callback?code=a&state=b',
      'http://127.0.0.1:1456/auth/callback?code=a&state=b',
      'http://evil.example:1455/auth/callback?code=a&state=b',
      'http://127.0.0.1:1455/auth/callback?code=a',
      'http://127.0.0.1:1455/auth/callback?code=a&state=b;rm -rf /',
      'http://127.0.0.1:1455/auth/callback?code=a&state=b `id`',
      'ac.1.AbC',
    ]) assert.strictEqual(codexCallbackUrl(bad), null, bad);
  });

  it('codex: codex login con BROWSER=true, URL, la dirección pegada se reenvía dentro y la sesión queda guardada sin salir por la API', async () => {
    driver.pane = CODEX_URL_PANE;
    await request('/api/v1/settings/codex/login/start', 'POST');
    assert.strictEqual(driver.sessions[0].command, 'env BROWSER=true codex login');
    assert.match(driver.spawned[0], /^bond-app-codex-login-/);
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'waiting_code');
    const st = await request('/api/v1/settings/codex/login/status');
    assert.match(st.body.url, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?.*state=st4te&scope=openid$/);
    assert.ok(!st.body.device);

    const bad = await request('/api/v1/settings/codex/login/code', 'POST', { code: 'no-es-una-url' });
    assert.strictEqual(bad.status, 200);
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'error');
    assert.match((await request('/api/v1/settings/codex/login/status')).body.error, /Pega la dirección completa/);
    assert.strictEqual(driver.execs.length, 0, 'nada se ejecuta con una dirección rara');

    driver.pane = CODEX_URL_PANE;
    await request('/api/v1/settings/codex/login/start', 'POST');
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'waiting_code');
    driver.files['/home/runner/.codex/auth.json'] = CODEX_AUTH;
    const cb = 'http://localhost:1455/auth/callback?code=ac.1.xyz&scope=openid&state=st4te';
    assert.strictEqual((await request('/api/v1/settings/codex/login/code', 'POST', { code: cb })).status, 200);
    assert.deepStrictEqual(driver.execs.at(-1), ['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '20', cb.replace('localhost', '127.0.0.1')]);
    assert.strictEqual(driver.keys.length, 0, 'no se teclea nada en la TUI');
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'success');
    const done = await request('/api/v1/settings/codex/login/status');
    assert.strictEqual(done.body.email, 'ana@example.com');
    assert.ok(!done.raw.includes('SECRET'));
    assert.strictEqual(settingsRepo.getCredential('codex')!.config_json, CODEX_AUTH);
    const summary = await request('/api/v1/settings/credentials');
    const cx = (summary.body as Array<{ agent: string; email?: string; provider?: string }>).find((c) => c.agent === 'codex')!;
    assert.deepStrictEqual([cx.email, cx.provider], ['ana@example.com', 'chatgpt']);
    assert.ok(!summary.raw.includes('SECRET'), 'las credenciales nunca salen por la API');
  });

  it('codex: el orquestador recoge la vuelta del navegador en 127.0.0.1 (sin pegar nada); solo con nuestro state', async () => {
    const { AgyLoginManager, CODEX_LOGIN_SPEC } = await import('../../src/core/agy-login.ts');
    const net = await import('node:net');
    const freePort = await new Promise<number>((r) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = (srv.address() as { port: number }).port; srv.close(() => r(p)); }); });
    const d = new FakeDriver();
    d.pane = CODEX_URL_PANE;
    let saved: string | null = null;
    const m = new AgyLoginManager({ driver: d, runnerImage: 'x', dataDir: ':memory:', spec: CODEX_LOGIN_SPEC, callbackPort: freePort, onToken: (c) => { saved = c; } });
    try {
      await m.start();
      await waitFor(async () => m.getStatus().auto === true);
      assert.strictEqual(m.getStatus().status, 'waiting_code');
      const get = (q: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        http.get(`http://127.0.0.1:${freePort}${q}`, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, body: b })); }).on('error', reject);
      });
      assert.strictEqual((await get('/auth/callback?code=ac.1.x&state=OTRO')).status, 404, 'otro state no pasa');
      assert.strictEqual((await get('/otra?code=a&state=st4te')).status, 404, 'otra ruta no pasa');
      assert.strictEqual(d.execs.length, 0);
      d.files['/home/runner/.codex/auth.json'] = CODEX_AUTH;
      const ok = await get('/auth/callback?code=ac.1.x&scope=openid&state=st4te');
      assert.strictEqual(ok.status, 200);
      assert.match(ok.body, /Listo/);
      assert.deepStrictEqual(d.execs.at(-1)?.at(-1), 'http://127.0.0.1:1455/auth/callback?code=ac.1.x&scope=openid&state=st4te', 'se reenvía al 1455 del contenedor');
      await waitFor(async () => m.getStatus().status === 'success');
      assert.strictEqual(saved, CODEX_AUTH);
      await assert.rejects(() => get('/auth/callback?code=a&state=st4te'), 'el puerto se cierra al terminar');
    } finally {
      await m.cancel();
    }
  });

  it('codex: con el puerto ocupado no hay recogida automática y se pega la dirección', async () => {
    const { AgyLoginManager, CODEX_LOGIN_SPEC } = await import('../../src/core/agy-login.ts');
    const net = await import('node:net');
    const busy = net.createServer();
    const port = await new Promise<number>((r) => busy.listen(0, '127.0.0.1', () => r((busy.address() as { port: number }).port)));
    const d = new FakeDriver();
    d.pane = CODEX_URL_PANE;
    const m = new AgyLoginManager({ driver: d, runnerImage: 'x', dataDir: ':memory:', spec: CODEX_LOGIN_SPEC, callbackPort: port });
    try {
      await m.start();
      await waitFor(async () => m.getStatus().status === 'waiting_code');
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!m.getStatus().auto, 'sin auto: el diálogo pide pegar');
    } finally {
      await m.cancel();
      busy.close();
    }
  });

  it('codex: si codex no acepta la vuelta (caducada, de otro intento), error claro', async () => {
    driver.pane = CODEX_URL_PANE;
    driver.execStatus = '400';
    await request('/api/v1/settings/codex/login/start', 'POST');
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'waiting_code');
    await request('/api/v1/settings/codex/login/code', 'POST', { code: 'http://127.0.0.1:1455/auth/callback?code=a&state=b' });
    await waitFor(async () => (await request('/api/v1/settings/codex/login/status')).body.status === 'error');
    assert.match((await request('/api/v1/settings/codex/login/status')).body.error, /codex no aceptó esa dirección/);
  });

  it('copilot: ajustes previos, código de dispositivo sin nada que pegar y token guardado', async () => {
    assert.deepStrictEqual(COPILOT_LOGIN_SPEC.extract!(COPILOT_PANE), { url: 'https://github.com/login/device', user_code: 'A10B-9346' });
    driver.pane = COPILOT_PANE;
    await request('/api/v1/settings/copilot/login/start', 'POST');
    assert.strictEqual(driver.sessions[0].command, 'copilot login --device-code');
    assert.match(driver.execs[0].join(' '), /storeTokenPlaintext/, 'sin preguntar dónde guardar el token');
    await waitFor(async () => (await request('/api/v1/settings/copilot/login/status')).body.status === 'waiting_code');
    const st = await request('/api/v1/settings/copilot/login/status');
    assert.deepStrictEqual([st.body.url, st.body.user_code, st.body.device], ['https://github.com/login/device', 'A10B-9346', true]);
    assert.strictEqual((await request('/api/v1/settings/copilot/login/code', 'POST', { code: 'x' })).status, 400, 'no hay código que enviar');

    driver.files['/home/runner/.copilot/config.json'] = COPILOT_CONFIG;
    // copilot login exits when done and its tmux session goes with it: an empty pane.
    driver.pane = '';
    await waitFor(async () => (await request('/api/v1/settings/copilot/login/status')).body.status === 'success');
    const done = await request('/api/v1/settings/copilot/login/status');
    assert.strictEqual(done.body.email, 'octo-cat');
    assert.ok(!done.raw.includes('gho_'));
    assert.strictEqual(settingsRepo.getCredential('copilot')!.config_json, COPILOT_CONFIG);
    assert.strictEqual(settingsRepo.getSummary('copilot').email, 'octo-cat');
    assert.ok(driver.removed.some((n) => n.startsWith('bond-app-copilot-login-')));
  });

  it('an agent missing from the image says so at once, not after two minutes of a blank screen (issue #7)', async () => {
    driver.missing = ['codex'];
    await request('/api/v1/settings/codex/login/start', 'POST');
    const st = (await request('/api/v1/settings/codex/login/status')).body;
    assert.strictEqual(st.status, 'error');
    assert.match(st.error, /^codex no está en la imagen del runner: márcalo en Ajustes → Agentes y reconstruye/);
    assert.deepStrictEqual(driver.checked, ['codex']);
    assert.strictEqual(driver.sessions.length, 0, 'no tmux session for an agent that is not there');
    assert.ok(driver.removed.some((n) => n.startsWith('bond-app-codex-login-')), 'the login container goes');
  });

  it('copilot: código caducado o denegado → error', async () => {
    driver.pane = COPILOT_PANE;
    await request('/api/v1/settings/copilot/login/start', 'POST');
    await waitFor(async () => (await request('/api/v1/settings/copilot/login/status')).body.status === 'waiting_code');
    driver.pane = COPILOT_PANE + '\nError: the device code has expired';
    await waitFor(async () => (await request('/api/v1/settings/copilot/login/status')).body.status === 'error');
    assert.match((await request('/api/v1/settings/copilot/login/status')).body.error, /GitHub no autorizó/);
  });

  it('runs: rutas de la credencial, bloqueo sin sesión y sesión inválida en pantalla', async () => {
    assert.strictEqual(orchestrator.getAgentConfigPath('codex'), '/home/runner/.codex/auth.json');
    assert.strictEqual(orchestrator.getAgentConfigPath('copilot'), '/home/runner/.copilot/config.json');
    assert.match(LOGIN_REQUIRED.codex, /Login con ChatGPT/);
    assert.match(LOGIN_REQUIRED.copilot, /Login con Copilot/);
    assert.ok(signedOutOn('codex', 'Welcome to Codex\n> 1. Sign in with ChatGPT'));
    assert.ok(signedOutOn('codex', 'Your access token could not be refreshed. Please log in again.'));
    assert.ok(!signedOutOn('codex', 'Working on the README…'));
    assert.ok(signedOutOn('copilot', 'No authentication information found. Please run /login'));
    assert.ok(signedOutOn('copilot', 'Please use /login to sign in to use Copilot'), 'su pantalla real sin sesión (1.0.114)');
    assert.ok(!signedOutOn('copilot', '● Editing src/index.ts'));
    assert.strictEqual(credentialAccount('codex', 'no-json'), undefined);
    for (const agent of ['codex', 'copilot']) {
      const t = ticketRepo.create({ title: 'x', repo_url: 'https://github.com/org/repo.git', agent }) as Ticket;
      const run = orchestrator.createRun(t.id);
      const started = await orchestrator.startRun(run.id, { githubToken: 'ghp_test' }).catch(() => orchestrator.runRepo.get(run.id)!);
      assert.strictEqual(started.state, 'blocked', agent);
      assert.strictEqual(started.failure_reason, LOGIN_REQUIRED[agent], agent);
    }
  });
});
