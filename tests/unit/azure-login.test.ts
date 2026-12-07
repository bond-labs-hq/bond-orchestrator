// Issue #4 (P1): the person's Azure session, `az login --use-device-code` in an ephemeral
// login container (same manager as copilot), kept in the credential store under its own key,
// with the default subscription, the session summary (never a token), «Cerrar sesión» and
// doctor's line. Nothing here talks to Azure: az is faked by the driver.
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
import { SettingsRepository, AZURE_LOGIN_KEY, azureLoginSummary } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { AZURE_LOGIN_SPEC, AZURE_MSAL_PATH, AZURE_PROFILE_PATH, type AgyLoginDriver } from '../../src/core/agy-login.ts';
import { azureLoginCheck } from '../../src/core/doctor.ts';

const SUB_A = '11111111-1111-1111-1111-111111111111';
const SUB_B = '22222222-2222-2222-2222-222222222222';
const TENANT = '33333333-3333-3333-3333-333333333333';
const PROFILE = '﻿' + JSON.stringify({
  installationId: 'x',
  subscriptions: [
    { id: SUB_A, name: 'Dev', state: 'Enabled', user: { name: 'ana@contoso.com', type: 'user' }, isDefault: true, tenantId: TENANT, environmentName: 'AzureCloud' },
    { id: SUB_B, name: 'Prod', state: 'Enabled', user: { name: 'ana@contoso.com', type: 'user' }, isDefault: false, tenantId: TENANT, environmentName: 'AzureCloud' },
  ],
});
const MSAL = JSON.stringify({ AccessToken: { k: { secret: 'at-SECRET-1' } }, RefreshToken: { k: { secret: 'rt-SECRET-1' } }, IdToken: {}, Account: {} });
const AZ_PANE = 'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code F7GFHB2QY to authenticate.';

class FakeDriver implements AgyLoginDriver {
  public spawned: string[] = [];
  public removed: string[] = [];
  public sessions: Array<{ name: string; container: string; command?: string }> = [];
  public execs: string[][] = [];
  public missing: string[] = [];
  public tenantList = '[]';
  public files: Record<string, string> = {};
  public pane = '';
  async spawnContainer(name: string): Promise<void> { this.spawned.push(name); }
  async removeContainer(name: string): Promise<void> { this.removed.push(name); }
  async startTmuxSession(name: string, container: string, command?: string): Promise<void> { this.sessions.push({ name, container, command }); }
  async captureTmuxPane(): Promise<string> { return this.pane; }
  async sendTmuxKeys(): Promise<void> {}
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
    if (argv[0] === 'az' && argv[1] === 'account' && argv[2] === 'tenant') return { code: 0, stdout: this.tenantList };
    return { code: 0, stdout: '' };
  }
}

describe('Azure login (issue #4 P1)', () => {
  let server: Server;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let settingsRepo: SettingsRepository;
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
  const status = async () => (await request('/api/v1/settings/azure/login/status')).body;
  const waitFor = async (pred: () => Promise<boolean>, ms = 3000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { if (await pred()) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timeout');
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-azlogin-test-'));
    driver = new FakeDriver();
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: AUTH, runnerImage: 'bond-app-runner:p7' });
    const db = initDatabase(config.dbPath);
    settingsRepo = new SettingsRepository(db, tempDir);
    orchestrator = new Orchestrator(new TicketRepository(db), new RunRepository(db), settingsRepo, new EventBus(new EventRepository(db)),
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

  it('the device code from az’s screen (microsoft.com/devicelogin or login.microsoft.com/device)', () => {
    assert.deepStrictEqual(AZURE_LOGIN_SPEC.extract!(AZ_PANE), { url: 'https://microsoft.com/devicelogin', user_code: 'F7GFHB2QY' });
    const wrapped = 'To sign in, use a web browser to open the page https://login.microsoft.com/device and enter the\ncode ABCD12345 to authenticate.';
    assert.deepStrictEqual(AZURE_LOGIN_SPEC.extract!(wrapped), { url: 'https://login.microsoft.com/device', user_code: 'ABCD12345' });
    assert.strictEqual(AZURE_LOGIN_SPEC.extract!('Starting...'), null);
  });

  it('login: az set not to ask, device code shown, both files kept with the default subscription; the container goes', async () => {
    driver.pane = AZ_PANE;
    await request('/api/v1/settings/azure/login/start', 'POST');
    assert.strictEqual(driver.sessions[0].command, 'az login --use-device-code --output none');
    assert.match(driver.execs[0].join(' '), /^az config set core\.login_experience_v2=off/);
    await waitFor(async () => (await status()).status === 'waiting_code');
    const st = await status();
    assert.deepStrictEqual([st.url, st.user_code, st.device], ['https://microsoft.com/devicelogin', 'F7GFHB2QY', true]);

    // An empty profile (az config writes one) is not a login yet.
    driver.files[AZURE_PROFILE_PATH] = JSON.stringify({ subscriptions: [] });
    await new Promise((r) => setTimeout(r, 700));
    assert.strictEqual((await status()).status, 'waiting_code');

    driver.files[AZURE_PROFILE_PATH] = PROFILE;
    driver.files[AZURE_MSAL_PATH] = MSAL;
    driver.tenantList = JSON.stringify([{ tenantId: TENANT, displayName: 'Contoso', defaultDomain: 'contoso.onmicrosoft.com' }]);
    driver.pane = '';
    await waitFor(async () => (await status()).status === 'success');
    const done = await request('/api/v1/settings/azure/login/status');
    assert.strictEqual(done.body.email, 'ana@contoso.com');
    assert.ok(!done.raw.includes('SECRET'));
    assert.ok(driver.removed.some((n) => n.startsWith('bond-app-azure-login-')), 'login container removed');

    const doc = settingsRepo.getAzureLogin()!;
    assert.strictEqual(doc.msal, MSAL);
    assert.strictEqual(doc.profile, PROFILE.slice(1), 'without the BOM');
    assert.strictEqual(doc.subscription_id, SUB_A);
    assert.deepStrictEqual(doc.tenants, [{ id: TENANT, name: 'Contoso', domain: 'contoso.onmicrosoft.com' }], 'the tenants’ names, asked at login');
    assert.strictEqual(settingsRepo.getAzureLoginSummary().tenant_name, 'Contoso');
    assert.strictEqual(settingsRepo.getCredential(AZURE_LOGIN_KEY)!.provider, 'device-code');
    assert.ok(!settingsRepo.listSummaries().some((s) => s.agent === AZURE_LOGIN_KEY), 'not an agent');
  });

  it('a failed or refused login is an error and still removes the container', async () => {
    driver.pane = AZ_PANE;
    await request('/api/v1/settings/azure/login/start', 'POST');
    await waitFor(async () => (await status()).status === 'waiting_code');
    driver.pane = AZ_PANE + '\nAADSTS70016: OAuth 2.0 device flow error. Authorization is pending.\nERROR: AADSTS50126';
    await waitFor(async () => (await status()).status === 'error');
    assert.match((await status()).error, /Azure no autorizó/);
    assert.ok(driver.removed.some((n) => n.startsWith('bond-app-azure-login-')));
    assert.strictEqual(settingsRepo.getAzureLogin(), null);

    driver.pane = AZ_PANE;
    await request('/api/v1/settings/azure/login/start', 'POST');
    await waitFor(async () => (await status()).status === 'waiting_code');
    driver.pane = AZ_PANE + '\nNo subscriptions found for ana@contoso.com.';
    await waitFor(async () => (await status()).status === 'error');
    assert.match((await status()).error, /no tiene suscripciones/);

    driver.pane = AZ_PANE;
    await request('/api/v1/settings/azure/login/start', 'POST');
    await waitFor(async () => (await status()).status === 'waiting_code');
    const removed = driver.removed.length;
    await request('/api/v1/settings/azure/login/cancel', 'POST');
    assert.ok(driver.removed.length > removed, 'cancel removes the container');
  });

  it('the login can name its tenant (subscriptions in another tenant than the account’s); anything else is refused', async () => {
    driver.pane = AZ_PANE;
    const bad = await request('/api/v1/settings/azure/login/start', 'POST', { tenant: 'x; rm -rf /' });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(driver.sessions.length, 0, 'nothing started');
    await request('/api/v1/settings/azure/login/start', 'POST', { tenant: 'contoso.onmicrosoft.com' });
    assert.strictEqual(driver.sessions.at(-1)!.command, 'az login --use-device-code --output none --tenant contoso.onmicrosoft.com');
    await request('/api/v1/settings/azure/login/cancel', 'POST');
    await request('/api/v1/settings/azure/login/start', 'POST', { tenant: TENANT });
    assert.strictEqual(driver.sessions.at(-1)!.command, `az login --use-device-code --output none --tenant ${TENANT}`);
    await request('/api/v1/settings/azure/login/cancel', 'POST');
    await request('/api/v1/settings/azure/login/start', 'POST');
    assert.strictEqual(driver.sessions.at(-1)!.command, 'az login --use-device-code --output none', 'no tenant: the account’s');
  });

  it('without azure-cli in the image: says so at once, and the next rebuild puts it in', async () => {
    const built: Array<Record<string, unknown>> = [];
    (orchestrator as any).rebuildImpl = async (_image: string, o: Record<string, unknown>) => { built.push(o); };
    await orchestrator.rebuildRunnerImage();
    assert.strictEqual(built[0].skip_az, undefined, 'nothing Azure set up: the image stays without azure-cli');
    driver.missing = ['az'];
    await request('/api/v1/settings/azure/login/start', 'POST');
    const st = await status();
    assert.strictEqual(st.status, 'error');
    assert.match(st.error, /^azure-cli no está en la imagen del runner: la próxima reconstrucción lo incluye/);
    await orchestrator.rebuildRunnerImage();
    assert.strictEqual(built[1].skip_az, false, 'after the failed login, azure-cli goes in');
    await orchestrator.rebuildRunnerImage({}, { skip_az: true });
    assert.strictEqual(built[2].skip_az, true, 'an explicit choice wins');
  });

  it('API: the session summary (no tokens), the default subscription and «Cerrar sesión»', async () => {
    assert.deepStrictEqual((await request('/api/v1/settings/azure-login')).body, { configured: false });
    settingsRepo.setAzureLogin({ version: 1, profile: PROFILE.slice(1), msal: MSAL, subscription_id: SUB_A });
    const got = await request('/api/v1/settings/azure-login');
    assert.ok(!got.raw.includes('SECRET'), 'never a token');
    assert.strictEqual(got.body.user, 'ana@contoso.com');
    assert.strictEqual(got.body.tenant_id, TENANT);
    assert.deepStrictEqual(got.body.subscription, { id: SUB_A, name: 'Dev' });
    assert.deepStrictEqual(got.body.subscriptions.map((s: any) => s.name), ['Dev', 'Prod']);
    assert.strictEqual(got.body.expired, false);

    assert.strictEqual((await request('/api/v1/settings/azure-login', 'PUT', { subscription_id: 'nope' })).status, 400);
    const other = '44444444-4444-4444-4444-444444444444';
    assert.match((await request('/api/v1/settings/azure-login', 'PUT', { subscription_id: other })).body.error, /is not from this Azure session/, 'English without Accept-Language');
    const put = await request('/api/v1/settings/azure-login', 'PUT', { subscription_id: SUB_B });
    assert.deepStrictEqual(put.body.subscription, { id: SUB_B, name: 'Prod' });
    assert.strictEqual(settingsRepo.getAzureLogin()!.subscription_id, SUB_B);
    assert.strictEqual(settingsRepo.getAzureLogin()!.msal, MSAL, 'the tokens stay');

    const del = await request('/api/v1/settings/azure-login', 'DELETE');
    assert.deepStrictEqual(del.body, { configured: false });
    assert.strictEqual(settingsRepo.getAzureLogin(), null);
    assert.strictEqual((await request('/api/v1/settings/azure-login', 'PUT', { subscription_id: SUB_A })).status, 400, 'no session');
  });
});

describe('Azure session summary and doctor (issue #4 P1)', () => {
  const doc = JSON.stringify({ version: 1, profile: PROFILE.slice(1), msal: MSAL, subscription_id: SUB_B });
  const login = '2026-11-26T10:00:00.000Z';
  const day = 86_400_000;

  it('expires about 90 days after the login', () => {
    const s = azureLoginSummary(doc, login, Date.parse(login) + 10 * day);
    assert.strictEqual(s.expires_at, '2027-02-24T10:00:00.000Z');
    assert.strictEqual(s.expired, false);
    assert.strictEqual(azureLoginSummary(doc, login, Date.parse(login) + 91 * day).expired, true);
    assert.deepStrictEqual(azureLoginSummary('not json'), { configured: false });
  });

  it('doctor: optional without a session; warns near the end or when expired', () => {
    const now = Date.parse(login) + 10 * day;
    const off = azureLoginCheck({ configured: false });
    assert.deepStrictEqual([off.status, off.essential], ['ok', false]);
    assert.match(off.detail, /sin sesión/);
    const ok = azureLoginCheck(azureLoginSummary(doc, login, now), now);
    assert.strictEqual(ok.status, 'ok');
    assert.match(ok.detail, /^ana@contoso\.com · Prod \(2222.*\) · caduca en ~80 días$/);
    const soon = azureLoginCheck(azureLoginSummary(doc, login, Date.parse(login) + 80 * day), Date.parse(login) + 80 * day);
    assert.strictEqual(soon.status, 'warn');
    assert.match(String(soon.fix), /Iniciar sesión en Azure/);
    const gone = azureLoginCheck(azureLoginSummary(doc, login, Date.parse(login) + 95 * day), Date.parse(login) + 95 * day);
    assert.deepStrictEqual([gone.status, /caducada/.test(gone.detail)], ['warn', true]);
  });
});

describe('logins without the runner image', () => {
  it('say to build it instead of pulling it from Docker Hub («pull access denied»)', async (t) => {
    const { DefaultAgyLoginDriver, RUNNER_IMAGE_MISSING } = await import('../../src/core/agy-login.ts');
    const { execFileSync } = await import('node:child_process');
    try {
      execFileSync('docker', ['version'], { stdio: 'ignore' });
    } catch {
      t.skip('no docker here');
      return;
    }
    const image = 'bond-app-runner-test-missing:none';
    const name = `bond-app-test-missing-${process.pid}`;
    await assert.rejects(new DefaultAgyLoginDriver().spawnContainer(name, image), (err: Error) => err.message === `${RUNNER_IMAGE_MISSING} (${image})`);
    let exists = true;
    try {
      execFileSync('docker', ['container', 'inspect', name], { stdio: 'ignore' });
    } catch {
      exists = false;
    }
    assert.strictEqual(exists, false, 'no container created');
  });
});

describe('the login trace (for bond-app diagnose)', () => {
  it('a failed login leaves when, why and the end of the screen, without codes or tokens', async () => {
    const { AgyLoginManager, COPILOT_LOGIN_SPEC } = await import('../../src/core/agy-login.ts');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-login-trace-'));
    const driver = new FakeDriver();
    driver.pane = 'Starting…\nOpen https://example.com/cb?code=SECRETCODE123&state=x\nkey sk-abcdefghijklmnopqrstuv';
    const m = new AgyLoginManager({ driver, runnerImage: 'bond-app-runner:p5', dataDir, spec: { ...COPILOT_LOGIN_SPEC, extract: () => null }, maxDurationMs: 200 });
    await m.start();
    const until = Date.now() + 3000;
    while (m.getStatus().status !== 'error' && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(m.getStatus().status, 'error');
    const log = fs.readFileSync(path.join(dataDir, 'login-copilot.log'), 'utf8');
    assert.match(log, /copilot start: imagen bond-app-runner:p5/);
    assert.match(log, /copilot error: Login copilot timed out/);
    assert.match(log, /--- pantalla del agente \(final\) ---\nStarting…/);
    assert.ok(!log.includes('SECRETCODE123') && !log.includes('sk-abcdefghijklmnopqrstuv'), log);
    assert.strictEqual(fs.statSync(path.join(dataDir, 'login-copilot.log')).mode & 0o777, 0o600);
    await m.cancel();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('tenant names for people', () => {
  it('az account tenant list gives the names; the summary uses them when the profile has only ids', async () => {
    const { parseAzureTenants } = await import('../../src/core/agy-login.ts');
    const tenants = parseAzureTenants(JSON.stringify([
      { tenantId: TENANT, displayName: 'Contoso', defaultDomain: 'contoso.onmicrosoft.com' },
      { tenantId: 'x', defaultDomain: 'fabrikam.onmicrosoft.com' },
      { nope: 1 },
    ]));
    assert.deepStrictEqual(tenants, [
      { id: TENANT, name: 'Contoso', domain: 'contoso.onmicrosoft.com' },
      { id: 'x', name: 'fabrikam.onmicrosoft.com', domain: 'fabrikam.onmicrosoft.com' },
    ]);
    assert.deepStrictEqual(parseAzureTenants('not json'), []);
    const s = azureLoginSummary(JSON.stringify({ version: 1, profile: PROFILE.slice(1), msal: MSAL, subscription_id: SUB_A, tenants }), '2026-11-27T10:00:00Z');
    assert.strictEqual(s.tenant_name, 'Contoso');
    assert.deepStrictEqual(s.subscriptions!.map((x) => x.tenant_name), ['Contoso', 'Contoso']);
  });
});
