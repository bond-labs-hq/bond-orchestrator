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
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';

/**
 * P2 board tests (criteria 1-4 and D17 token rules) without a browser download:
 * node:test against the served page and the API, with a fake Docker client.
 * Never touches ~/.bond-app, github.com or Docker.
 */
class FakeDockerClient extends DockerClient {
  public containers = new Map<string, string>();

  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }

  override async createAndStartContainer(options: ContainerStartOptions) {
    this.containers.set(`bond-app-${options.runId}`, 'Up 1 second');
    return {
      containerId: `ctr-${options.runId}`,
      containerName: `bond-app-${options.runId}`,
      port: 2200 + this.containers.size,
      networkName: options.network || `bond-net-${options.runId}`,
    };
  }

  override async waitForHealthy(): Promise<boolean> {
    return true;
  }

  override async listManagedContainers(instanceId?: string) {
    return Array.from(this.containers.entries()).map(([name, status]) => ({
      id: `id-${name}`,
      name,
      status,
      runId: name.replace('bond-app-', ''),
      instanceId,
    }));
  }

  override async listManagedNetworks() {
    return [];
  }

  override async stopAndRemoveContainer(containerName: string): Promise<number> {
    this.containers.delete(containerName);
    return 5;
  }

  override async removeNetwork(): Promise<void> {}

  override async exec() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async injectStdin() {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

describe('P2 board (served page + API)', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let tempDir: string;
  let fakeDocker: FakeDockerClient;

  const request = (
    pathname: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string>; token?: string | null } = {}
  ): Promise<{ status: number; body: any; rawBody: string; headers: http.IncomingHttpHeaders }> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      if (options.token !== null) {
        headers['Authorization'] = options.token ?? `Bearer ${orchestrator.config.authToken}`;
      }
      const req = http.request(new URL(pathname, baseUrl), { method: options.method || 'GET', headers }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString()));
        res.on('end', () => {
          let body: any = raw;
          try {
            body = JSON.parse(raw);
          } catch {
            // keep raw
          }
          resolve({ status: res.statusCode || 500, body, rawBody: raw, headers: res.headers });
        });
      });
      req.on('error', reject);
      if (options.body) req.write(JSON.stringify(options.body));
      req.end();
    });

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-board-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    fakeDocker = new FakeDockerClient();
    const config = loadConfig({
      dataDir: tempDir,
      dbPath: ':memory:',
      reconcileIntervalMs: 100,
    });
    orchestrator = new Orchestrator(ticketRepo, runRepo, settingsRepo, eventBus, fakeDocker, config);
    // Never let the UI test touch the real docker binary (criterion 7 test patches this).
    orchestrator.rebuildRunnerImage = async () => ({
      image: config.runnerImage,
      rebuilt_at: new Date().toISOString(),
      credentials_touched: false as const,
    });

    await orchestrator.start();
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
    await orchestrator.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // ---------- D17: page served by the orchestrator, token only on its own page ----------

  it('serves the board page on the same origin without a Bearer token (D17)', async () => {
    const res = await request('/', { token: null });
    assert.strictEqual(res.status, 200);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.ok(res.rawBody.includes('/board.js'), 'page loads the board client');
    const js = await request('/board.js', { token: null });
    for (const label of ['Backlog', 'Ready', 'Running', 'Verifying', 'PR Ready', 'Failed', 'Blocked']) {
      assert.ok(js.rawBody.includes(label), `board client renders column ${label}`);
    }
    // Token is delivered only inside this same-origin page.
    assert.ok(res.rawBody.includes(orchestrator.config.authToken));
    // Strict CSP with per-request nonce and framing/origin hardening.
    assert.match(String(res.headers['content-security-policy']), /script-src 'nonce-/);
    assert.strictEqual(res.headers['cross-origin-resource-policy'], 'same-origin');
    assert.strictEqual(res.headers['x-frame-options'], 'DENY');
    assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
  });

  it('never lets another origin read the page or its token (D17/D13)', async () => {
    const evil = await request('/', { token: null, headers: { Origin: 'http://evil.example.com' } });
    assert.strictEqual(evil.status, 200);
    assert.strictEqual(evil.headers['access-control-allow-origin'], undefined);
    // Loopback Host check kept for the page too (D13)
    const badHost = await request('/', { token: null, headers: { Host: 'evil.example.com' } });
    assert.strictEqual(badHost.status, 403);
    // Board assets are same-origin-only and the API still requires the token
    const js = await request('/board.js', { token: null });
    assert.strictEqual(js.status, 200);
    assert.ok(!js.rawBody.includes(orchestrator.config.authToken), 'board.js must not carry the token');
    const css = await request('/board.css', { token: null });
    assert.strictEqual(css.status, 200);
    const noAuth = await request('/api/v1/tickets', { token: null });
    assert.strictEqual(noAuth.status, 401);
  });

  // ---------- Criterion 1: drag Ready -> Running starts a run; Ready never starts alone ----------

  it('board starts runs only through an explicit drop confirmation (criterion 1, D4)', async () => {
    const js = await request('/board.js', { token: null });
    const src = js.rawBody;
    // The only start call lives in the drop-confirmation path...
    assert.strictEqual(
      (src.match(/\/start/g) || []).length,
      1,
      'exactly one /start call site in the board client'
    );
    const startIdx = src.indexOf('/start');
    const startFnIdx = src.indexOf('async function startFromDrop');
    assert.ok(startFnIdx !== -1 && startIdx > startFnIdx, '/start only inside startFromDrop');
    assert.ok(src.includes('confirm('), 'drop requires an explicit confirmation');
    assert.ok(src.includes("addEventListener('drop'"), 'board wires a drop handler');
    assert.ok(src.includes("dragstart"), 'Ready cards are draggable');
    // ...which is triggered only from the Running column's drop handler
    assert.ok(src.includes('startFromDrop(ticketId)'), 'drop handler calls startFromDrop');
    // No timed/automatic start anywhere
    assert.ok(!/setInterval\([^)]*start/i.test(src), 'no interval may start runs');
    assert.ok(!/setTimeout\([^)]*start/i.test(src), 'no timeout may start runs');

    // Negative half: a run left in Ready with the orchestrator sweeping never moves by itself.
    const ticket = orchestrator.ticketRepo.create({
      title: 'Never auto-start',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    await new Promise((r) => setTimeout(r, 500)); // several reconcile + watchdog ticks
    assert.strictEqual(orchestrator.runRepo.get(run.id)!.state, 'ready');
  });

  // ---------- Criterion 2: cards show ticket data live, without page reload ----------

  it('API feeding the cards exposes ticket, repo, branch, time, cost and step; SSE pushes changes (criteria 2)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Card data ticket',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 0.5,
    });
    const run = await orchestrator.startRunForTest(orchestrator.createRun(ticket.id).id, { skipClone: true });

    const runRes = await request(`/api/v1/runs/${run.id}`);
    assert.strictEqual(runRes.status, 200);
    assert.strictEqual(runRes.body.state, 'running');
    assert.ok(runRes.body.started_at, 'started_at feeds the elapsed time');
    assert.strictEqual(typeof runRes.body.cost_usd, 'number');
    const ticketRes = await request(`/api/v1/tickets/${ticket.id}`);
    assert.strictEqual(ticketRes.body.target_branch, ticket.target_branch);
    assert.strictEqual(ticketRes.body.repo_url, ticket.repo_url);

    const js = await request('/board.js', { token: null });
    for (const field of ['repo_url', 'target_branch', 'cost_usd', 'started_at', 'failure_reason', 'paso:']) {
      assert.ok(js.rawBody.includes(field), `card renders ${field}`);
    }

    // Live update without reload: an SSE subscriber receives the transition event.
    const stream = await openSseStream();
    try {
      await orchestrator.transitionRun(run.id, 'verifying');
      const event = await stream.nextEvent(2000);
      assert.strictEqual(event.event, 'run.state_changed');
      assert.strictEqual(JSON.parse(event.data).new_state, 'verifying');
      // Cost events reach the cards too
      orchestrator.eventBus.publish(run.id, ticket.id, 'run.cost_updated', {
        run_id: run.id,
        ticket_id: ticket.id,
        cost_usd: 0.42,
        timestamp: Date.now(),
      });
      const costEvent = await stream.nextEvent(2000);
      assert.strictEqual(costEvent.event, 'run.cost_updated');
    } finally {
      stream.destroy();
    }
  });

  // ---------- Criterion 3: Attach uses herdr --remote with the key PATH (D15) ----------

  it('Attach shows herdr --remote with the key file path and never the key (criterion 3, D15)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Attach ticket',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = await orchestrator.startRunForTest(orchestrator.createRun(ticket.id).id, { skipClone: true });
    const keyPath = path.join(tempDir, 'ssh_keys', `run-${run.id}.id_ed25519`);
    orchestrator.runRepo.update(run.id, { private_key_path: keyPath });

    const ssh = await request(`/api/v1/runs/${run.id}/ssh`);
    assert.strictEqual(ssh.status, 200);
    assert.strictEqual(ssh.body.private_key_path, keyPath);
    assert.strictEqual(ssh.body.private_key, undefined, 'API must never return key bytes');
    assert.ok(!ssh.rawBody.includes('PRIVATE KEY'));

    const js = await request('/board.js', { token: null });
    assert.ok(js.rawBody.includes('herdr --remote ssh://'), 'board shows the herdr --remote command (P0)');
    assert.ok(js.rawBody.includes('private_key_path'), 'board builds the command from the key PATH');
    assert.ok(!js.rawBody.includes('PRIVATE KEY'), 'board never handles key bytes');
    // The page itself must not leak key contents either
    const page = await request('/', { token: null });
    assert.ok(!page.rawBody.includes('PRIVATE KEY'));
  });

  // ---------- Criterion 4: UI keeps working if SSE drops, with auto-reconnect ----------

  it('board client reconnects the event stream and the server keeps streaming after drops (criterion 4)', async () => {
    const js = await request('/board.js', { token: null });
    const src = js.rawBody;
    assert.ok(src.includes('new EventSource('), 'board uses EventSource (native auto-reconnect)');
    assert.ok(src.includes("addEventListener('error'"), 'board watches SSE errors');
    assert.ok(
      src.includes("addEventListener('open'") && src.includes('refreshSoon()'),
      'board resyncs state on every (re)open'
    );

    // Server side of a drop/reconnect cycle: first stream, hard drop, new stream still receives events.
    const first = await openSseStream();
    const ticket = orchestrator.ticketRepo.create({
      title: 'Reconnect ticket',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    await first.nextEventAfter(': connected');

    first.destroy(); // simulate the connection being cut

    const second = await openSseStream();
    try {
      await orchestrator.transitionRun(run.id, 'queued');
      const ev = await second.nextEvent(2000);
      assert.strictEqual(ev.event, 'run.state_changed');
      assert.strictEqual(JSON.parse(ev.data).new_state, 'queued');
    } finally {
      second.destroy();
    }
  });

  // ---------- Criteria 6 & 7 surfaces (settings UI + rebuild endpoint without Docker) ----------

  it('settings show agent credential state and rebuild endpoint works without touching credentials (criteria 6-7 surface)', async () => {
    const page = await request('/', { token: null });
    assert.ok(page.rawBody.includes('Rebuild'), 'settings has the Rebuild button');
    assert.ok(page.rawBody.includes('no') && /credencial/i.test(page.rawBody), 'settings mention credentials and rebuild caveat');

    const before = await request('/api/v1/settings/credentials');
    const claude = before.body.find((a: any) => a.agent === 'claude');
    assert.strictEqual(claude.configured, false);

    const put = await request('/api/v1/settings/credentials/claude', {
      method: 'PUT',
      body: { config_json: '{"fake":"cred"}', provider: 'test' },
    });
    assert.strictEqual(put.status, 200);
    assert.strictEqual(put.body.configured, true);
    assert.strictEqual(put.body.config_json, undefined, 'summaries never return the credential itself');

    const rebuild = await request('/api/v1/system/rebuild', { method: 'POST' });
    assert.strictEqual(rebuild.status, 200);
    assert.strictEqual(rebuild.body.credentials_touched, false);

    const after = await request('/api/v1/settings/credentials');
    const claudeAfter = after.body.find((a: any) => a.agent === 'claude');
    assert.strictEqual(claudeAfter.configured, true, 'rebuild did not touch the credential');

    const rebuildNoAuth = await request('/api/v1/system/rebuild', { method: 'POST', token: null });
    assert.strictEqual(rebuildNoAuth.status, 401);
  });

  // ---------- helper: SSE stream reader ----------

  interface SseStream {
    nextEvent(timeoutMs: number): Promise<{ event: string; data: string }>;
    nextEventAfter(marker: string): Promise<void>;
    destroy(): void;
  }

  function openSseStream(): Promise<SseStream> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/v1/events?token=${orchestrator.config.authToken}`,
        { headers: { Host: `127.0.0.1:${port}` } },
        (res) => {
          if (res.statusCode !== 200) {
            reject(new Error(`SSE status ${res.statusCode}`));
            res.resume();
            return;
          }
          let buffer = '';
          let sawConnect = false;
          const queue: { event: string; data: string }[] = [];
          const waiters: ((v: { event: string; data: string }) => void)[] = [];

          res.on('data', (chunk) => {
            buffer += chunk.toString();
            let idx: number;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              if (block.startsWith(':')) {
                sawConnect = true;
                continue;
              }
              let event = 'message';
              let data = '';
              for (const line of block.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7).trim();
                else if (line.startsWith('data: ')) data += line.slice(6);
              }
              if (data) {
                const item = { event, data };
                const waiter = waiters.shift();
                if (waiter) waiter(item);
                else queue.push(item);
              }
            }
          });

          resolve({
            nextEvent(timeoutMs: number) {
              const pending = queue.shift();
              if (pending) return Promise.resolve(pending);
              return new Promise((res2, rej2) => {
                const timer = setTimeout(() => rej2(new Error('SSE event timeout')), timeoutMs);
                waiters.push((v) => {
                  clearTimeout(timer);
                  res2(v);
                });
              });
            },
            async nextEventAfter(marker: string) {
              // The server writes an initial keep-alive comment (": connected").
              const t0 = Date.now();
              while (!sawConnect && marker === ': connected' && Date.now() - t0 < 2000) {
                await new Promise((r) => setTimeout(r, 20));
              }
            },
            destroy() {
              req.destroy();
            },
          });
        }
      );
      req.on('error', reject);
    });
  }
});
