import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

class MockDockerClient extends DockerClient {
  public stoppedContainers: string[] = [];
  public createdNetworks: string[] = [];
  public removedNetworks: string[] = [];

  override async createNetwork(runId: string): Promise<string> {
    const netName = `bond-net-${runId}`;
    this.createdNetworks.push(netName);
    return netName;
  }

  override async removeNetwork(networkName: string): Promise<void> {
    this.removedNetworks.push(networkName);
  }

  override async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    this.stoppedContainers.push(containerName);
    if (networkName) {
      this.removedNetworks.push(networkName);
    }
    return 15;
  }
}

describe('HTTP REST API & SSE', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-api-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    const mockDocker = new MockDockerClient();
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      mockDocker,
      config,
    undefined,
    new FakeHcClient()
    );

    server = createServer(orchestrator);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const request = async (
    path: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string>; rawBody?: string } = {}
  ): Promise<{ status: number; body: any; rawBody: string; headers: http.IncomingHttpHeaders }> => {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${orchestrator.config.authToken}`,
        Host: `127.0.0.1:${port}`,
        ...(options.headers || {}),
      };

      const req = http.request(
        url,
        {
          method: options.method || 'GET',
          headers: reqHeaders,
        },
        (res) => {
          let rawBody = '';
          res.on('data', (c) => (rawBody += c.toString()));
          res.on('end', () => {
            let body: any = null;
            try {
              body = JSON.parse(rawBody);
            } catch {
              body = rawBody;
            }
            resolve({ status: res.statusCode || 500, body, rawBody, headers: res.headers });
          });
        }
      );
      req.on('error', reject);
      if (options.rawBody !== undefined) {
        req.write(options.rawBody);
      } else if (options.body) {
        req.write(JSON.stringify(options.body));
      }
      req.end();
    });
  };

  it('responds to GET /health without auth token', async () => {
    const res = await request('/health', { headers: { Authorization: '' } });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
  });

  it('rejects unauthorized API requests without Bearer token (D13 negative)', async () => {
    const res = await request('/api/v1/tickets', { headers: { Authorization: '' } });
    assert.strictEqual(res.status, 401);
    assert.ok(res.body.error.includes('Bearer token required'));
  });

  it('denies by default any unknown route without auth token (N6)', async () => {
    const res = await request('/some/random/path', { headers: { Authorization: '' } });
    assert.strictEqual(res.status, 401);
  });

  it('rejects ?token= query parameter on non-SSE routes (N6)', async () => {
    const res = await request(`/api/v1/tickets?token=${orchestrator.config.authToken}`, {
      headers: { Authorization: '' },
    });
    assert.strictEqual(res.status, 401);
    assert.ok(res.body.error.includes('Bearer token required'));
  });

  it('rejects requests with invalid Host header (D13 Host check)', async () => {
    const res = await request('/health', { headers: { Host: 'evil.attacker.com' } });
    assert.strictEqual(res.status, 403);
    assert.ok(res.body.error.includes('Host header must be loopback'));
  });

  it('grants no CORS to any origin, including the old board default (D17, review H1)', async () => {
    // boardOrigin is gone: the API and the board are same-origin and no origin ever
    // receives Access-Control-* headers (the old default http://localhost:5173 included).
    for (const origin of ['http://localhost:5173', 'http://malicious.example.com']) {
      const res = await request('/api/v1/tickets', { headers: { Origin: origin } });
      for (const key of Object.keys(res.headers)) {
        assert.ok(!key.toLowerCase().startsWith('access-control-'), `no CORS header for ${origin}, found ${key}`);
      }
      assert.strictEqual(res.status, 200);
    }
  });

  it('rejects malformed JSON with 400 Bad Request (M10)', async () => {
    const res = await request('/api/v1/tickets', {
      method: 'POST',
      rawBody: '{"invalid-json":',
    });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'Invalid JSON');
  });

  it('manages ticket lifecycle via API', async () => {
    const createRes = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'API Ticket',
        repo_url: 'https://github.com/org/repo.git',
        budget_usd: 1.5,
      },
    });
    assert.strictEqual(createRes.status, 201);
    assert.strictEqual(createRes.body.title, 'API Ticket');
    const ticketId = createRes.body.id;

    const listRes = await request('/api/v1/tickets');
    assert.strictEqual(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body));
    assert.ok(listRes.body.some((t: any) => t.id === ticketId));

    const getRes = await request(`/api/v1/tickets/${ticketId}`);
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.id, ticketId);
    assert.strictEqual(getRes.body.bondify, true, 'bondify defaults to true');
  });

  it('manages bondify flag in POST /tickets (default true, explicit false, validates boolean) (P4, D-U)', async () => {
    // 1. Default when omitted: bondify === true
    const resDefault = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'Bondify Default',
        repo_url: 'https://github.com/org/repo-default.git',
      },
    });
    assert.strictEqual(resDefault.status, 201);
    assert.strictEqual(resDefault.body.bondify, true);

    // 2. Explicit false: bondify === false
    const resFalse = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'Bondify False',
        repo_url: 'https://github.com/org/repo-false.git',
        bondify: false,
      },
    });
    assert.strictEqual(resFalse.status, 201);
    assert.strictEqual(resFalse.body.bondify, false);

    // 3. Returned in GET /tickets/:id
    const getRes = await request(`/api/v1/tickets/${resFalse.body.id}`);
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.bondify, false);

    // 4. Invalid non-boolean value rejected with 400
    const resInvalid = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'Bondify Invalid',
        repo_url: 'https://github.com/org/repo-inv.git',
        bondify: 'yes',
      },
    });
    assert.strictEqual(resInvalid.status, 400);
    assert.match(resInvalid.body.error, /Field 'bondify' must be a boolean/);
  });

  it('validates PATCH /tickets/:id and rejects invalid target_branch (M10, N8)', async () => {
    const createRes = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'Patch validation ticket',
        repo_url: 'https://github.com/org/repo.git',
      },
    });
    const ticketId = createRes.body.id;

    const patchRes = await request(`/api/v1/tickets/${ticketId}`, {
      method: 'PATCH',
      body: { target_branch: '-invalid-branch' },
    });
    assert.strictEqual(patchRes.status, 400);
    assert.ok(patchRes.body.error.includes('Invalid target_branch'));
  });

  it('P4: repo and branches cannot change under an active run; deliver and nudge validate (review M1)', async () => {
    const ticket = orchestrator.ticketRepo.create({ title: 'Pinned', repo_url: 'https://github.com/org/repo.git' });
    const run = orchestrator.createRun(ticket.id);
    const pinned = await request(`/api/v1/tickets/${ticket.id}`, { method: 'PATCH', body: { repo_url: 'https://github.com/org/other' } });
    assert.strictEqual(pinned.status, 409);
    const title = await request(`/api/v1/tickets/${ticket.id}`, { method: 'PATCH', body: { title: 'Renamed' } });
    assert.strictEqual(title.status, 200, 'other fields still editable');
    const deliver = await request(`/api/v1/runs/${run.id}/deliver`, { method: 'POST', body: {} });
    assert.strictEqual(deliver.status, 400, 'a ready run cannot be delivered');
    const nudge = await request(`/api/v1/runs/${run.id}/nudge`, { method: 'POST', body: { message: '' } });
    assert.strictEqual(nudge.status, 400);
    assert.strictEqual((await request('/api/v1/runs/nope/deliver', { method: 'POST', body: {} })).status, 404);
    await orchestrator.cancelRun(run.id);
  });

  it('creates runs and executes valid state transitions', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Run test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const createRunRes = await request('/api/v1/runs', {
      method: 'POST',
      body: { ticket_id: ticket.id },
    });
    assert.strictEqual(createRunRes.status, 201);
    const runId = createRunRes.body.id;
    assert.strictEqual(createRunRes.body.state, 'ready');

    // Valid transition ready -> queued
    const trans1 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'queued' },
    });
    assert.strictEqual(trans1.status, 200);
    assert.strictEqual(trans1.body.state, 'queued');

    // Valid transition queued -> running
    const trans2 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'running' },
    });
    assert.strictEqual(trans2.status, 200);
    assert.strictEqual(trans2.body.state, 'running');

    // Valid transition running -> blocked
    const trans3 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'blocked' },
    });
    assert.strictEqual(trans3.status, 200);
    assert.strictEqual(trans3.body.state, 'blocked');

    // Valid transition blocked -> running
    const trans4 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'running' },
    });
    assert.strictEqual(trans4.status, 200);
    assert.strictEqual(trans4.body.state, 'running');

    // D1: transitions that skip verification or PR are rejected with 400
    for (const disallowed of ['verifying', 'finished', 'pr_ready']) {
      const rej = await request(`/api/v1/runs/${runId}/transition`, {
        method: 'POST',
        body: { state: disallowed },
      });
      assert.strictEqual(rej.status, 400);
      assert.match(rej.body.error, /verification or PR/);
    }
  });

  it('returns 400 for validation errors and 500 for infrastructure errors on start (L1)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Validation & Infra error ticket',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run = orchestrator.createRun(ticket.id);

    // 1. No token in the request and no stored GitHub credential -> 400 (D20, N4)
    orchestrator.settingsRepo.deleteGitHubCredential();
    const startRes400 = await request(`/api/v1/runs/${run.id}/start`, {
      method: 'POST',
      body: {},
      headers: { 'Accept-Language': 'es' },
    });
    assert.strictEqual(startRes400.status, 400);
    assert.strictEqual(startRes400.body.code, 'github_credential_missing');
    assert.match(startRes400.body.error, /Ajustes/);
    const startResEn = await request(`/api/v1/runs/${run.id}/start`, { method: 'POST', body: {} });
    assert.strictEqual(startResEn.body.code, 'github_credential_missing', 'the code does not change with the language');
    assert.match(startResEn.body.error, /^No GitHub credential: connect it in Settings/);
    assert.strictEqual(orchestrator.runRepo.get(run.id)!.state, 'ready', 'refused before any container; relaunchable once GitHub is connected');

    // 2. Mock an infrastructure error in dockerClient -> 500
    const origCreateContainer = orchestrator.dockerClient.createAndStartContainer;
    orchestrator.dockerClient.createAndStartContainer = async () => {
      throw new Error('Docker daemon connection failure: socket closed unexpectedly');
    };

    try {
      const ticket2 = orchestrator.ticketRepo.create({
        title: 'Infra error ticket',
        repo_url: 'https://github.com/org/repo.git',
      });
      const run2 = orchestrator.createRun(ticket2.id);
      const startRes500 = await request(`/api/v1/runs/${run2.id}/start`, {
        method: 'POST',
        body: { github_token: 'ghp_fake1234567890' },
      });
      assert.strictEqual(startRes500.status, 500);
      assert.ok(startRes500.body.error.includes('Docker daemon connection failure'));
    } finally {
      orchestrator.dockerClient.createAndStartContainer = origCreateContainer;
    }
  });

  it('rejects concurrent active runs for the same ticket (M10 negative)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Single active run test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run1 = await request('/api/v1/runs', {
      method: 'POST',
      body: { ticket_id: ticket.id },
    });
    assert.strictEqual(run1.status, 201);

    // Second active run for same ticket should fail
    const run2 = await request('/api/v1/runs', {
      method: 'POST',
      body: { ticket_id: ticket.id },
    });
    assert.strictEqual(run2.status, 400);
    assert.ok(run2.body.error.includes('already has an active run'));
  });

  it('rejects invalid state transitions with 400 Bad Request (Criterion 2 negative)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Negative transition test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    // Invalid: ready -> running (not allowed by state machine, but not a skip-delivery state)
    const res = await request(`/api/v1/runs/${run.id}/transition`, {
      method: 'POST',
      body: { state: 'running' },
    });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error.includes("Invalid state transition from 'ready' to 'running'"));
    assert.strictEqual(res.body.from, 'ready');
    assert.strictEqual(res.body.to, 'running');

    // Run remains in 'ready'
    const fetched = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(fetched.state, 'ready');
  });

  it('cancels an active run via POST /api/v1/runs/:id/cancel', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Cancel test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.transitionRun(run.id, 'queued');
    await orchestrator.transitionRun(run.id, 'running');

    const res = await request(`/api/v1/runs/${run.id}/cancel`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.run.state, 'failed');
    assert.strictEqual(res.body.run.failure_reason, 'cancelled');
    assert.ok(typeof res.body.durationMs === 'number');
  });

  it('manages settings and agent credentials safely returning summaries only and validates agent (D13, D7, N8)', async () => {
    const listBefore = await request('/api/v1/settings/credentials');
    assert.strictEqual(listBefore.status, 200);
    const piBefore = listBefore.body.find((a: any) => a.agent === 'pi');
    assert.strictEqual(piBefore.configured, false);

    // N8: Reject unsupported agent
    const badPut = await request('/api/v1/settings/credentials/unsupported_agent_xyz', {
      method: 'PUT',
      body: { config_json: '{}' },
    });
    assert.strictEqual(badPut.status, 400);

    const putRes = await request('/api/v1/settings/credentials/pi', {
      method: 'PUT',
      body: {
        provider: 'llamaswap',
        config_json: JSON.stringify({ key: 'super-secret-xyz' }),
      },
    });
    assert.strictEqual(putRes.status, 200);
    assert.strictEqual(putRes.body.configured, true);
    assert.strictEqual(putRes.body.config_json, undefined);

    const getRes = await request('/api/v1/settings/credentials/pi');
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.agent, 'pi');
    assert.strictEqual(getRes.body.provider, 'llamaswap');
    assert.strictEqual(getRes.body.configured, true);
    assert.strictEqual(getRes.body.config_json, undefined);

    const listAfter = await request('/api/v1/settings/credentials');
    const piAfter = listAfter.body.find((a: any) => a.agent === 'pi');
    assert.strictEqual(piAfter.configured, true);
    assert.strictEqual(piAfter.provider, 'llamaswap');
  });

  it('exposes the hc session (machine, terminal) on the run and has no SSH endpoint (P3, D19)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'hc session test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    orchestrator.runRepo.update(run.id, {
      hc_machine: `bond-${run.id}`.toLowerCase(),
      hc_terminal: `bond-${run.id}/t1`.toLowerCase(),
    });

    const res = await request(`/api/v1/runs/${run.id}`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.hc_machine, `bond-${run.id}`.toLowerCase());
    assert.strictEqual(res.body.hc_terminal, `bond-${run.id}/t1`.toLowerCase());
    assert.strictEqual('ssh_port' in res.body, false);
    assert.strictEqual('private_key_path' in res.body, false);

    // Negative: the SSH attach endpoint is gone.
    const ssh = await request(`/api/v1/runs/${run.id}/ssh`);
    assert.strictEqual(ssh.status, 404);
  });

  it('no longer serves the web board: GET / and /board.js are 401 without token and 404 with it (P3, D19)', async () => {
    for (const p of ['/', '/index.html', '/board.js', '/board.css']) {
      const anon = await request(p, { headers: { Authorization: '' } });
      assert.strictEqual(anon.status, 401, `${p} without token`);
      const authed = await request(p);
      assert.strictEqual(authed.status, 404, `${p} with token`);
    }
  });

  it('rejects invalid cost updates (M10 negative)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Cost test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    const res = await request(`/api/v1/runs/${run.id}/cost`, {
      method: 'POST',
      body: { cost_usd: -5 },
    });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error.includes('non-negative finite number'));
  });

  it('streams SSE events over GET /api/v1/events with token query authentication (N6)', async () => {
    const eventPromise = new Promise<string>((resolve) => {
      const req = http.get(
        `${baseUrl}/api/v1/events?token=${orchestrator.config.authToken}`,
        {
          headers: { Host: `127.0.0.1:${port}` },
        },
        (res) => {
          assert.strictEqual(res.statusCode, 200);
          assert.strictEqual(res.headers['content-type'], 'text/event-stream');
          res.on('data', (chunk) => {
            const text = chunk.toString();
            if (text.includes('run.cost_updated')) {
              resolve(text);
              req.destroy();
            }
          });
        }
      );
    });

    // Wait 50ms for SSE connection
    await new Promise((r) => setTimeout(r, 50));

    // Emit event
    orchestrator.eventBus.publish('test-run-sse', 'test-ticket-sse', 'run.cost_updated', {
      run_id: 'test-run-sse',
      ticket_id: 'test-ticket-sse',
      cost_usd: 0.12,
      timestamp: Date.now(),
    });

    const receivedText = await eventPromise;
    assert.ok(receivedText.includes('event: run.cost_updated'));
    assert.ok(receivedText.includes('"cost_usd":0.12'));
  });

  describe('GitHub credential (D20)', () => {
    const fakeToken = 'gho_FAKEfaketokenForUnitTests0123456789';

    it('stores the credential and only ever reports present/absent and the login', async () => {
      const empty = await request('/api/v1/settings/github', { method: 'DELETE' });
      assert.strictEqual(empty.status, 200);
      assert.deepStrictEqual(empty.body, { configured: false });

      const put = await request('/api/v1/settings/github', { method: 'PUT', body: { token: fakeToken, login: 'octo-cat' } });
      assert.strictEqual(put.status, 200);
      assert.strictEqual(put.body.configured, true);
      assert.strictEqual(put.body.login, 'octo-cat');
      assert.ok(!put.rawBody.includes(fakeToken), 'PUT response never echoes the token');

      const get = await request('/api/v1/settings/github');
      assert.strictEqual(get.status, 200);
      assert.strictEqual(get.body.configured, true);
      assert.strictEqual(get.body.login, 'octo-cat');
      assert.strictEqual('token' in get.body, false);
      assert.ok(!get.rawBody.includes(fakeToken), 'GET never returns the token');
      assert.strictEqual(orchestrator.settingsRepo.getGitHubToken(), fakeToken);

      // The agent credentials listing doesn't carry it either.
      const creds = await request('/api/v1/settings/credentials');
      assert.ok(!creds.rawBody.includes(fakeToken));

      const anon = await request('/api/v1/settings/github', { headers: { Authorization: '' } });
      assert.strictEqual(anon.status, 401, 'D13 token required');
    });

    it('rejects malformed tokens and logins without echoing them (negative)', async () => {
      for (const body of [
        { token: '' },
        { token: 'short' },
        { token: 'gho_has space inside 1234567890' },
        { token: 'gho_newline\n1234567890123456' },
        { token: fakeToken, login: 'bad login!' },
      ]) {
        const res = await request('/api/v1/settings/github', { method: 'PUT', body });
        assert.strictEqual(res.status, 400, JSON.stringify(body));
        assert.ok(!res.rawBody.includes(String(body.token)) || body.token === '', 'no echo');
      }
    });

    it('launches with the stored credential: it reaches the container only on stdin (D8)', async () => {
      orchestrator.settingsRepo.setGitHubCredential(fakeToken, 'octo-cat');
      const docker = orchestrator.dockerClient;
      const orig = {
        create: docker.createAndStartContainer,
        healthy: docker.waitForHealthy,
        exec: docker.exec,
        stdin: docker.injectStdin,
      };
      const stdinCalls: Array<{ command: string[]; input: string }> = [];
      const execCalls: string[][] = [];
      docker.createAndStartContainer = async (o) => ({
        containerId: `ctr-${o.runId}`, containerName: `bond-app-${o.runId}`, networkName: `bond-net-${o.runId}`,
      });
      docker.waitForHealthy = async () => true;
      docker.exec = async (_c: string, command: string[]) => {
        execCalls.push(command);
        return { stdout: '', stderr: '', exitCode: command.includes('rev-parse') ? 1 : 0 };
      };
      docker.injectStdin = async (_c: string, command: string[], input: string) => {
        stdinCalls.push({ command, input });
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      try {
        const ticket = orchestrator.ticketRepo.create({ title: 'stored cred', repo_url: 'https://github.com/org/repo.git' });
        const run = orchestrator.createRun(ticket.id);
        const res = await request(`/api/v1/runs/${run.id}/start`, { method: 'POST', body: {} });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.strictEqual(res.body.state, 'running');
        assert.ok(!res.rawBody.includes(fakeToken));
        const clone = stdinCalls.find((c) => c.command.join(' ').includes('runner-clone'));
        assert.ok(clone, 'clone driven through stdin');
        assert.strictEqual(clone!.input, fakeToken, 'the stored token is the clone stdin');
        for (const c of [...stdinCalls.map((x) => x.command), ...execCalls]) {
          assert.ok(!c.join(' ').includes(fakeToken), `token never in argv: ${c.join(' ')}`);
        }
        await orchestrator.cancelRun(run.id);

        // An explicit token in the request still overrides the stored one.
        stdinCalls.length = 0;
        const ticket2 = orchestrator.ticketRepo.create({ title: 'override', repo_url: 'https://github.com/org/repo.git' });
        const run2 = orchestrator.createRun(ticket2.id);
        const override = 'ghp_ExplicitOverrideToken0123456789';
        const res2 = await request(`/api/v1/runs/${run2.id}/start`, { method: 'POST', body: { github_token: override } });
        assert.strictEqual(res2.status, 200);
        assert.strictEqual(stdinCalls.find((c) => c.command.join(' ').includes('runner-clone'))!.input, override);
        await orchestrator.cancelRun(run2.id);
      } finally {
        docker.createAndStartContainer = orig.create;
        docker.waitForHealthy = orig.healthy;
        docker.exec = orig.exec;
        docker.injectStdin = orig.stdin;
        orchestrator.settingsRepo.deleteGitHubCredential();
      }
    });
  });

  it('GET /api/v1/doctor requires auth and returns doctor report without secrets', async () => {
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/v1/doctor`);
    assert.strictEqual(unauthRes.status, 401);

    const res = await request('/api/v1/doctor');
    assert.strictEqual(res.status, 200, res.rawBody);
    assert.ok(typeof res.body.ok === 'boolean');
    assert.ok(['linux', 'macos', 'windows'].includes(res.body.platform));
    assert.ok(Array.isArray(res.body.checks) && res.body.checks.length > 0);
    assert.ok(res.body.summary && typeof res.body.summary.ok === 'number');
    assert.ok(!res.rawBody.includes(orchestrator.config.authToken), 'doctor response must never expose authToken');
  });
});
