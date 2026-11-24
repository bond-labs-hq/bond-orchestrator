// Plan bond-app-claude-agente P2: claude in the runs with a `claude setup-token` token.
// The login pilots `claude setup-token` like agy's TUI (fake driver here), keeps the token
// as the claude credential (never in the API), and runs inject it, block without it and
// launch claude unattended.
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
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, LOGIN_REQUIRED, signedOutOn } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { extractClaudeToken, type AgyLoginDriver } from '../../src/core/agy-login.ts';
import type { Ticket } from '../../src/types.ts';

const TOKEN = 'sk-ant-oat01-' + 'A'.repeat(60) + '_b-' + 'C'.repeat(32);

// What `claude setup-token` shows, as tmux captures it: the URL and the token wrapped at
// 80 columns, ANSI codes and the TUI's box.
const URL_PANE = [
  '\x1b[1mWelcome to Claude Code v2.1.328\x1b[0m',
  'This will guide you through long-lived (1-year) auth token setup for your',
  "Browser didn't open? Use the URL below to sign in (c to copy)",
  'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88',
  'ed-5944d1962f5e&response_type=code&scope=user%3Ainference&state=yP-9WWdK4xPlQ4sEB',
  'Paste code here if prompted',
  '╭──────────────────────────────╮',
  '│                              │',
  '╰──────────────────────────────╯',
].join('\n');
const TOKEN_PANE = [
  '✔ Long-lived authentication token created',
  'Your OAuth token (valid for 1 year):',
  TOKEN.slice(0, 80),
  TOKEN.slice(80),
  'Store this token securely. You won\'t be able to see it again.',
  'Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>',
].join('\n');

class FakeDriver implements AgyLoginDriver {
  public spawned: string[] = [];
  public removed: string[] = [];
  public sessions: Array<{ name: string; container: string; command?: string }> = [];
  public keys: Array<{ keys: string; literal?: boolean }> = [];
  public panes: string[] = [];
  public pane = '';
  async spawnContainer(name: string): Promise<void> { this.spawned.push(name); }
  async removeContainer(name: string): Promise<void> { this.removed.push(name); }
  async startTmuxSession(name: string, container: string, command?: string): Promise<void> { this.sessions.push({ name, container, command }); }
  async captureTmuxPane(): Promise<string> { return this.panes.length ? this.panes.shift()! : this.pane; }
  async sendTmuxKeys(_s: string, keys: string, literal = false): Promise<void> { this.keys.push({ keys, literal }); }
  async killTmuxSession(): Promise<void> {}
  async readContainerTokenFile(): Promise<string | null> { return null; }
}

describe('claude login (setup-token) and runs (plan bond-app-claude-agente P2)', () => {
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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-claude-test-'));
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

  it('extractClaudeToken: une las líneas partidas y quita la caja; null hasta que aparece', () => {
    assert.strictEqual(extractClaudeToken(TOKEN_PANE), TOKEN);
    assert.strictEqual(extractClaudeToken(`Your OAuth token (valid for 1 year):\n│ ${TOKEN.slice(0, 40)} │\n│ ${TOKEN.slice(40)} │\nStore this token`), TOKEN);
    assert.strictEqual(extractClaudeToken(URL_PANE), null);
  });

  it('login: claude setup-token en el contenedor, URL partida, código y Enter aparte, token guardado y nunca en la API', async () => {
    driver.pane = URL_PANE;
    const started = await request('/api/v1/settings/claude/login/start', 'POST');
    assert.strictEqual(started.status, 200);
    assert.strictEqual(driver.sessions[0].command, 'claude setup-token');
    assert.match(driver.spawned[0], /^bond-app-claude-login-/);
    await waitFor(async () => (await request('/api/v1/settings/claude/login/status')).body.status === 'waiting_code');
    const st = await request('/api/v1/settings/claude/login/status');
    assert.match(st.body.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&.*state=yP-9WWdK4xPlQ4sEB$/);

    driver.pane = TOKEN_PANE;
    const sent = await request('/api/v1/settings/claude/login/code', 'POST', { code: 'abc#yP-9WWdK4xPlQ4sEB' });
    assert.strictEqual(sent.status, 200);
    assert.deepStrictEqual(driver.keys.slice(-2), [{ keys: 'abc#yP-9WWdK4xPlQ4sEB', literal: true }, { keys: 'Enter', literal: false }]);
    await waitFor(async () => (await request('/api/v1/settings/claude/login/status')).body.status === 'success');
    const done = await request('/api/v1/settings/claude/login/status');
    assert.ok(!done.raw.includes('sk-ant-oat'), 'the API never returns the token');
    assert.strictEqual(settingsRepo.getCredential('claude')!.config_json, TOKEN, 'kept as the claude credential');
    assert.ok(driver.removed.some((n) => n.startsWith('bond-app-claude-login-')), 'login container removed');
    const summary = settingsRepo.getSummary('claude');
    assert.strictEqual(summary.provider, 'setup-token');
    assert.ok(summary.expires_at && new Date(summary.expires_at).getTime() - Date.now() > 360 * 86400_000, 'expires about a year later');
    // agy keeps its own manager, untouched
    assert.strictEqual((await request('/api/v1/settings/agy/login/status')).body.status, 'idle');
  });

  it('login: un código rechazado acaba en error y limpia el contenedor', async () => {
    driver.pane = URL_PANE;
    await request('/api/v1/settings/claude/login/start', 'POST');
    await waitFor(async () => (await request('/api/v1/settings/claude/login/status')).body.status === 'waiting_code');
    driver.pane = URL_PANE + '\nOAuth error: Invalid code. Please make sure the full code was copied';
    await request('/api/v1/settings/claude/login/code', 'POST', { code: 'bad' });
    await waitFor(async () => (await request('/api/v1/settings/claude/login/status')).body.status === 'error');
    assert.match((await request('/api/v1/settings/claude/login/status')).body.error, /rechazó el código/);
    assert.strictEqual(settingsRepo.getCredential('claude'), null);
    assert.ok(driver.removed.length > 0);
  });

  it('login: sin claude en la imagen, error claro', async () => {
    driver.pane = 'OCI runtime exec failed: exec failed: unable to start container process: exec: "claude": executable file not found in $PATH';
    await request('/api/v1/settings/claude/login/start', 'POST');
    await waitFor(async () => (await request('/api/v1/settings/claude/login/status')).body.status === 'error');
    assert.match((await request('/api/v1/settings/claude/login/status')).body.error, /no está en la imagen/);
  });

  it('runs: el token va a ~/.claude/oauth-token por stdin; claude arranca sin preguntas; sin sesión, bloqueado', async () => {
    assert.strictEqual(orchestrator.getAgentConfigPath('claude'), '/home/runner/.claude/oauth-token');
    const t = { agent: 'claude', story: 'tarea' } as Ticket;
    assert.deepStrictEqual(orchestrator.bareAgentCommand(t, ['tarea']), ['claude', '--dangerously-skip-permissions', 'tarea']);
    assert.match(LOGIN_REQUIRED.claude, /Login con Claude/);
    for (const screen of ['Not logged in · Please run /login', 'Invalid API key · Please run /login', 'OAuth token has expired', 'Failed to authenticate: OAuth session expired']) {
      assert.strictEqual(signedOutOn('claude', screen), true, screen);
    }
    assert.strictEqual(signedOutOn('claude', '❯ hola\n● hola'), false);
    assert.strictEqual(signedOutOn('pi', 'Not logged in'), false);

    const ticket = ticketRepo.create({ title: 'claude', repo_url: 'https://github.com/org/repo.git', agent: 'claude' } as any);
    const run = orchestrator.createRun(ticket.id);
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(started.state, 'blocked');
    assert.strictEqual(started.failure_reason, LOGIN_REQUIRED.claude);
  });
});
