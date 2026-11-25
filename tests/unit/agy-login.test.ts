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
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { AgyLoginManager, type AgyLoginDriver } from '../../src/core/agy-login.ts';

class FakeAgyLoginDriver implements AgyLoginDriver {
  public spawnedContainers: Array<{ name: string; image: string }> = [];
  public removedContainers: string[] = [];
  public startedSessions: Array<{ name: string; container: string }> = [];
  public killedSessions: string[] = [];
  public sentKeys: Array<{ session: string; keys: string; literal?: boolean }> = [];
  public paneOutput = '';
  public paneOutputs: string[] = [];
  public tokenFileContent: string | null = null;

  async spawnContainer(containerName: string, image: string): Promise<void> {
    this.spawnedContainers.push({ name: containerName, image });
  }

  async removeContainer(containerName: string): Promise<void> {
    this.removedContainers.push(containerName);
  }

  async startTmuxSession(sessionName: string, containerName: string): Promise<void> {
    this.startedSessions.push({ name: sessionName, container: containerName });
  }

  async captureTmuxPane(sessionName: string): Promise<string> {
    if (this.paneOutputs.length > 0) {
      return this.paneOutputs.shift()!;
    }
    return this.paneOutput;
  }

  async sendTmuxKeys(sessionName: string, keys: string, literal = false): Promise<void> {
    this.sentKeys.push({ session: sessionName, keys, literal });
  }

  async killTmuxSession(sessionName: string): Promise<void> {
    this.killedSessions.push(sessionName);
  }

  async readContainerTokenFile(containerName: string): Promise<string | null> {
    return this.tokenFileContent;
  }
}

describe('Agy OAuth Login (P1)', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let tempDir: string;
  let fakeDriver: FakeAgyLoginDriver;
  let settingsRepo: SettingsRepository;
  const AUTH_TOKEN = 'secret-test-token-123456';

  const request = (
    urlPath: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: any; rawBody: string }> => {
    return new Promise((resolve, reject) => {
      const url = new URL(urlPath, baseUrl);
      const req = http.request(
        url,
        {
          method: options.method || 'GET',
          headers: {
            Authorization: `Bearer ${AUTH_TOKEN}`,
            'Content-Type': 'application/json',
            ...(options.headers || {}),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            let body: any;
            try {
              body = JSON.parse(data);
            } catch {
              body = data;
            }
            resolve({ status: res.statusCode || 0, body, rawBody: data });
          });
        }
      );
      req.on('error', reject);
      if (options.body) {
        req.write(JSON.stringify(options.body));
      }
      req.end();
    });
  };

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-agy-test-'));
    fakeDriver = new FakeAgyLoginDriver();
    const config = loadConfig({
      dbPath: ':memory:',
      dataDir: tempDir,
      authToken: AUTH_TOKEN,
      runnerImage: 'bond-app-runner:p5',
    });
    const db = initDatabase(config.dbPath);
    settingsRepo = new SettingsRepository(db, tempDir);

    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      settingsRepo,
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      config,
      async () => {},
      new FakeHcClient() as any,
      undefined,
      fakeDriver
    );

    server = createServer(orchestrator);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        port = addr.port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await orchestrator.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('initially reports agy as unconfigured in credentials summary', async () => {
    const listRes = await request('/api/v1/settings/credentials');
    assert.strictEqual(listRes.status, 200);
    const agy = listRes.body.find((a: any) => a.agent === 'agy');
    assert.ok(agy);
    assert.strictEqual(agy.configured, false);
    assert.strictEqual(agy.email, undefined);

    const getRes = await request('/api/v1/settings/credentials/agy');
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.agent, 'agy');
    assert.strictEqual(getRes.body.configured, false);
  });

  it('completes the full OAuth login flow, extracts 0600 token, and destroys ephemeral container', async () => {
    const mockUrl =
      'https://accounts.google.com/o/oauth2/auth?client_id=fake-client.apps.googleusercontent.com&scope=openid+email&state=test_state_123';
    fakeDriver.paneOutput = `
Select an authentication method:
  1. Google OAuth
  2. Gemini API key
Enter choice:
    `;

    // 1. Start login session
    const startRes = await request('/api/v1/settings/agy/login/start', { method: 'POST' });
    assert.strictEqual(startRes.status, 200);

    // Verify container and tmux session were spawned
    assert.strictEqual(fakeDriver.spawnedContainers.length, 1);
    const container = fakeDriver.spawnedContainers[0];
    assert.ok(container.name.startsWith('bond-app-agy-login-'));
    assert.strictEqual(container.image, 'bond-app-runner:p5');
    assert.strictEqual(fakeDriver.startedSessions.length, 1);
    assert.ok(fakeDriver.startedSessions[0].name.startsWith('bond-agy-login-'));

    // Check that 'Escape' was sent to dismiss splash and option '1' to select Google OAuth
    const escKey = fakeDriver.sentKeys.find((k) => k.keys === 'Escape');
    assert.ok(escKey, "Should send 'Escape' to dismiss splash");
    const key1 = fakeDriver.sentKeys.find((k) => k.keys === '1');
    assert.ok(key1, "Should send '1' to choose Google OAuth");

    // Simulate agy outputting the auth URL
    fakeDriver.paneOutput = `
Please visit the following URL to authenticate:
${mockUrl}

Enter authorization code:
    `;

    // Poll status until waiting_code
    let statusRes = await request('/api/v1/settings/agy/login/status');
    for (let i = 0; i < 25 && statusRes.body.status !== 'waiting_code'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      statusRes = await request('/api/v1/settings/agy/login/status');
    }
    assert.strictEqual(statusRes.body.status, 'waiting_code');
    assert.strictEqual(statusRes.body.url, mockUrl);

    // Verify GET /url endpoint
    const urlRes = await request('/api/v1/settings/agy/login/url');
    assert.strictEqual(urlRes.status, 200);
    assert.strictEqual(urlRes.body.url, mockUrl);

    // 2. Submit authorization code
    const secretToken = 'ya29.a0ARrdaM-SECRET_TOKEN_VALUE_XYZ';
    const testEmail = 'developer@example.com';
    fakeDriver.tokenFileContent = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: testEmail,
      token: secretToken,
    });

    const codeRes = await request('/api/v1/settings/agy/login/code', {
      method: 'POST',
      body: { code: '4/0AY0e-AUTH_CODE_FROM_GOOGLE' },
    });
    assert.strictEqual(codeRes.status, 200);

    // Verify code was sent literally to tmux
    const sentCode = fakeDriver.sentKeys.find((k) => k.keys === '4/0AY0e-AUTH_CODE_FROM_GOOGLE');
    assert.ok(sentCode, 'Should send the auth code to tmux');
    assert.strictEqual(sentCode.literal, true, 'Code should be sent with literal flag');

    // Wait for success status
    let doneRes = await request('/api/v1/settings/agy/login/status');
    for (let i = 0; i < 20 && doneRes.body.status !== 'success'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      doneRes = await request('/api/v1/settings/agy/login/status');
    }
    assert.strictEqual(doneRes.body.status, 'success');
    assert.strictEqual(doneRes.body.email, testEmail);

    // 3. Verify container destruction and tmux cleanup
    assert.ok(
      fakeDriver.removedContainers.includes(container.name),
      'Ephemeral container must be removed on success'
    );
    assert.ok(
      fakeDriver.killedSessions.includes(fakeDriver.startedSessions[0].name),
      'Tmux session must be killed on success'
    );

    // 4. Verify token file in host dataDir with 0600 permissions (D7)
    const tokenPath = path.join(tempDir, 'antigravity-oauth-token');
    assert.ok(fs.existsSync(tokenPath), 'Token file must exist in dataDir');
    if (process.platform !== 'win32') {
      const stat = fs.statSync(tokenPath);
      assert.strictEqual(stat.mode & 0o777, 0o600, 'Token file must have permissions 0600');
    }
    const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    assert.strictEqual(saved.id_token_email, testEmail);
    assert.strictEqual(saved.token, secretToken);

    // 5. Verify credentials summary: configured = true, email shown, token NEVER exposed (D7)
    const credListRes = await request('/api/v1/settings/credentials');
    assert.strictEqual(credListRes.status, 200);
    const agyCred = credListRes.body.find((a: any) => a.agent === 'agy');
    assert.ok(agyCred);
    assert.strictEqual(agyCred.configured, true);
    assert.strictEqual(agyCred.email, testEmail);
    assert.strictEqual(credListRes.rawBody.includes(secretToken), false, 'Token must never travel over API');

    const agySingleRes = await request('/api/v1/settings/credentials/agy');
    assert.strictEqual(agySingleRes.status, 200);
    assert.strictEqual(agySingleRes.body.configured, true);
    assert.strictEqual(agySingleRes.body.email, testEmail);
    assert.strictEqual(agySingleRes.rawBody.includes(secretToken), false, 'Token must never travel over API');

    // 6. Finish endpoint cleans up state to idle
    const finishRes = await request('/api/v1/settings/agy/login/finish', { method: 'POST' });
    assert.strictEqual(finishRes.status, 200);
    const idleRes = await request('/api/v1/settings/agy/login/status');
    assert.strictEqual(idleRes.body.status, 'idle');
  });

  it('destroys container and cleans up on cancellation (Criterion 3)', async () => {
    fakeDriver.paneOutput = 'Select an authentication method:\n1. Google OAuth';
    await request('/api/v1/settings/agy/login/start', { method: 'POST' });

    assert.strictEqual(fakeDriver.spawnedContainers.length, 1);
    const container = fakeDriver.spawnedContainers[0].name;
    const session = fakeDriver.startedSessions[0].name;

    const cancelRes = await request('/api/v1/settings/agy/login/cancel', { method: 'POST' });
    assert.strictEqual(cancelRes.status, 200);
    assert.strictEqual(cancelRes.body.status, 'idle');

    assert.ok(fakeDriver.removedContainers.includes(container), 'Container must be destroyed on cancel');
    assert.ok(fakeDriver.killedSessions.includes(session), 'Tmux session must be killed on cancel');
  });

  it('starting a new login cancels and replaces previous session (Criterion 3)', async () => {
    fakeDriver.paneOutput = 'Select an authentication method:\n1. Google OAuth';
    await request('/api/v1/settings/agy/login/start', { method: 'POST' });
    const firstContainer = fakeDriver.spawnedContainers[0].name;
    const firstSession = fakeDriver.startedSessions[0].name;

    // Start second session
    await request('/api/v1/settings/agy/login/start', { method: 'POST' });
    assert.strictEqual(fakeDriver.spawnedContainers.length, 2);
    const secondContainer = fakeDriver.spawnedContainers[1].name;

    assert.ok(
      fakeDriver.removedContainers.includes(firstContainer),
      'First container must be destroyed when second starts'
    );
    assert.ok(
      fakeDriver.killedSessions.includes(firstSession),
      'First tmux session must be killed when second starts'
    );
    assert.notStrictEqual(firstContainer, secondContainer);
  });

  it('destroys container and reports error on timeout (Criterion 4)', async () => {
    const manager = new AgyLoginManager({
      driver: fakeDriver,
      runnerImage: 'bond-app-runner:p5',
      dataDir: tempDir,
      maxDurationMs: 100, // Very short timeout for testing
    });

    await manager.start();
    const container = fakeDriver.spawnedContainers[0].name;
    const session = fakeDriver.startedSessions[0].name;

    // Wait for timeout to fire
    await new Promise((r) => setTimeout(r, 200));

    const status = manager.getStatus();
    assert.strictEqual(status.status, 'error');
    assert.ok(status.error?.includes('timed out'), 'Error must clearly state timeout');
    assert.ok(fakeDriver.removedContainers.includes(container), 'Container destroyed on timeout');
    assert.ok(fakeDriver.killedSessions.includes(session), 'Tmux session killed on timeout');
  });

  it('DELETE /settings/credentials/agy removes stored session file', async () => {
    const tokenPath = path.join(tempDir, 'antigravity-oauth-token');
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({ auth_method: 'oauth', id_token_email: 'foo@bar.com', token: 'xyz' }),
      { mode: 0o600 }
    );
    assert.ok(fs.existsSync(tokenPath));

    const delRes = await request('/api/v1/settings/credentials/agy', { method: 'DELETE' });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.body.configured, false);
    assert.strictEqual(fs.existsSync(tokenPath), false, 'Token file should be deleted');
  });

  it('correctly reassembles and validates wrapped Google OAuth URL troceada at ~100 cols', async () => {
    const manager = new AgyLoginManager({
      driver: fakeDriver,
      runnerImage: 'bond-app-runner:p5',
      dataDir: tempDir,
    });

    const line1 = 'Please visit the following URL to authenticate:';
    const line2 = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=107100';
    const line3 = '547144-d02m1m6qf8r75k1o9p3.apps.googleusercontent.com&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob';
    const line4 = '&scope=openid+email&state=4f8b91c2e7a3';
    const line5 = 'Enter authorization code:';

    const wrappedPane = [line1, line2, line3, line4, line5].join('\n');

    const extracted = manager.extractOAuthUrl(wrappedPane);
    const expected =
      'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=107100547144-d02m1m6qf8r75k1o9p3.apps.googleusercontent.com&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob&scope=openid+email&state=4f8b91c2e7a3';

    assert.strictEqual(extracted, expected);
    assert.ok(extracted.includes('client_id=107100547144-d02m1m6qf8r75k1o9p3'));
    assert.ok(extracted.includes('redirect_uri='));
    assert.ok(extracted.includes('state=4f8b91c2e7a3'));
  });

  it('correctly reassembles Google OAuth URL split across 2 lines at 512 cols ending in +ht', async () => {
    const manager = new AgyLoginManager({
      driver: fakeDriver,
      runnerImage: 'bond-app-runner:p5',
      dataDir: tempDir,
    });

    // Line 1: Exactly 510 chars ending in +ht
    const prefix = 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=107100547144.apps.googleusercontent.com&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob&scope=openid+email+';
    const padding = 'x'.repeat(510 - prefix.length - '+ht'.length);
    const line1 = `${prefix}${padding}+ht`;
    assert.strictEqual(line1.length, 510);
    assert.ok(line1.endsWith('+ht'));

    // Line 2: Continues with tps%3A%2F%2F...&state=XXXX
    const line2 = 'tps%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&state=SEC_STATE_XYZ987';

    const pane = [
      ' Please visit the following URL to authenticate:',
      ` ${line1}`,
      ` ${line2}`,
      '',
      ' Enter authorization code:',
    ].join('\n');

    const extracted = manager.extractOAuthUrl(pane);
    assert.ok(extracted, 'Should extract the combined URL even with leading TUI margin spaces');
    assert.strictEqual(extracted, `${line1}${line2}`);
    assert.ok(extracted.includes('+https%3A%2F%2Fwww.googleapis.com'));
    assert.ok(extracted.includes('state=SEC_STATE_XYZ987'));
  });

  it('returns null and does not publish incomplete URL when state= is missing', async () => {
    const manager = new AgyLoginManager({
      driver: fakeDriver,
      runnerImage: 'bond-app-runner:p5',
      dataDir: tempDir,
    });

    const incompletePane = `
Please visit the following URL to authenticate:
https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=107100547144.apps.googleusercontent.com&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob&scope=openid+email

Enter authorization code:
    `;

    const extracted = manager.extractOAuthUrl(incompletePane);
    assert.strictEqual(extracted, null, 'Must return null if state= is missing');
  });

  it('watcher dismisses splash with Escape, ignores non-menu screens, sends repeated 1+Enter on Google OAuth, and stops on complete URL', async () => {
    const customDriver = new FakeAgyLoginDriver();
    const manager = new AgyLoginManager({
      driver: customDriver,
      runnerImage: 'bond-app-runner:p5',
      dataDir: tempDir,
    });

    const mockOAuthUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=123.apps.googleusercontent.com&scope=openid+email&state=valid_state_123';

    // Sequence of tmux pane captures:
    // 1. Splash screen with "What's new in agy... press Esc to dismiss"
    // 2. Splash still dismissing / loading
    // 3. Menu appears with "Select authentication: 1. Google OAuth \n 2. Gemini API key"
    // 4. Menu still visible on next tick
    // 5. Auth URL printed with state=
    customDriver.paneOutputs = [
      "Welcome to agy! What's new in version 2.0...\n1. Improvements to models\nPress Esc to dismiss.",
      "Loading configuration...",
      "Select an authentication method:\n  1. Google OAuth\n  2. Gemini API key\nEnter choice: ",
      "Select an authentication method:\n  1. Google OAuth\n  2. Gemini API key\nEnter choice: ",
      `Please visit the following URL to authenticate:\n${mockOAuthUrl}\n\nEnter authorization code: `,
    ];

    await manager.start();

    // Wait until waiting_code
    for (let i = 0; i < 30 && manager.getStatus().status !== 'waiting_code'; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }

    const finalStatus = manager.getStatus();
    assert.strictEqual(finalStatus.status, 'waiting_code');
    assert.strictEqual(finalStatus.url, mockOAuthUrl);

    // Verify sent keys:
    // 1. Must have sent Escape at the start
    const escapes = customDriver.sentKeys.filter((k) => k.keys === 'Escape');
    assert.strictEqual(escapes.length, 1, 'Should send Escape once at the beginning to dismiss splash');

    // 2. Must have sent '1' and 'Enter' repeatedly while menu showed 'Google OAuth'
    const ones = customDriver.sentKeys.filter((k) => k.keys === '1');
    const enters = customDriver.sentKeys.filter((k) => k.keys === 'Enter');
    assert.ok(ones.length >= 2, `Should send '1' repeatedly on Google OAuth menu (sent: ${ones.length})`);
    assert.ok(enters.length >= 2, `Should send 'Enter' repeatedly on Google OAuth menu (sent: ${enters.length})`);

    // Clean up manager
    await manager.cancel();
  });
});
