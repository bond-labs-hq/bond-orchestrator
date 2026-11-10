import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
import { execFileSync } from 'node:child_process';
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
import { renderBoardPage } from '../../src/server/board.ts';
import { rebuildRunnerImage } from '../../src/runner/image-builder.ts';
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
  // Review M4: the REAL image-builder and the REAL orchestrator guard run in these tests;
  // only the docker binary is replaced (no real build in tests).
  const rebuildExecCalls: { args: string[]; options: Record<string, unknown> }[] = [];
  const fakeRebuildExec = async (
    file: string,
    args: string[],
    options: Record<string, unknown>
  ): Promise<unknown> => {
    rebuildExecCalls.push({ args, options });
    await new Promise((r) => setTimeout(r, 120));
    return { stdout: '', stderr: '' };
  };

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
    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      fakeDocker,
      config,
      (image, versions) => rebuildRunnerImage(image, versions, fakeRebuildExec)
    );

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
    // Review H1 regression: NO origin gets any Access-Control-* header on any surface,
    // including the old boardOrigin default (http://localhost:5173, Vite's port) and the
    // API. boardOrigin no longer exists (D17: the board is same-origin).
    const noCors = (headers: http.IncomingHttpHeaders) => {
      for (const key of Object.keys(headers)) {
        assert.ok(
          !key.toLowerCase().startsWith('access-control-'),
          `no CORS header expected, found ${key}`
        );
      }
    };
    for (const origin of ['http://localhost:5173', 'http://evil.example.com']) {
      for (const path of ['/', '/board.js', '/api/v1/tickets']) {
        const res = await request(path, { token: null, headers: { Origin: origin } });
        noCors(res.headers);
        if (path === '/api/v1/tickets') assert.strictEqual(res.status, 401);
        else assert.strictEqual(res.status, 200);
      }
    }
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

  it('escapes a hostile token when injecting it into the page (review L2)', () => {
    // A custom BOND_APP_AUTH_TOKEN must not escape the inline <script> that carries it
    // nor corrupt the substitution through string-replace special patterns ($&, $', $$).
    const hostile = "T0K$&EnA</script><img src=x onerror=pwned>0123456789";
    const cfg = loadConfig({ dataDir: tempDir, dbPath: ':memory:', authToken: hostile });
    const { html } = renderBoardPage(cfg);
    assert.ok(!html.includes('__BOARD_TOKEN__'), 'placeholder fully substituted');
    assert.ok(!html.includes('A</script>'), 'token cannot break out of the script element');
    assert.ok(html.includes('T0K$&EnA\\u003c/script>'), '$& kept literal and < escaped');
    assert.ok(!html.includes('<img src=x onerror'), 'no raw injected markup');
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
    // herdr --remote rejects targets starting with '-', so the key reaches ssh through
    // an ssh_config stanza (P0 mechanism), never inline and never the key itself.
    assert.ok(js.rawBody.includes('herdr --remote'), 'board shows the herdr --remote command (P0)');
    assert.ok(js.rawBody.includes('bond-run-'), 'herdr attaches via the run alias');
    assert.ok(js.rawBody.includes('IdentityFile'), 'herdr command carries the key via ssh_config IdentityFile');
    assert.ok(js.rawBody.includes('IdentitiesOnly yes'), 'only the run key is offered');
    assert.ok(js.rawBody.includes('private_key_path'), 'board builds the command from the key PATH');
    assert.ok(!js.rawBody.includes('PRIVATE KEY'), 'board never handles key bytes');
    // The page itself must not leak key contents either
    const page = await request('/', { token: null });
    assert.ok(!page.rawBody.includes('PRIVATE KEY'));
  });

  it('built Attach command works as copied: ssh resolves the run key via the ssh_config (review M3)', async () => {
    const js = await request('/board.js', { token: null });
    const src = js.rawBody;
    const from = src.indexOf('function shq', src.indexOf('// attach-command:begin'));
    const to = src.indexOf('// attach-command:end');
    assert.ok(from > 0 && to > from, 'attach-command block is extractable from the served script');
    const factory = new Function(
      `${src.slice(from, to)}; return { buildAttachCommand, buildPlainSshCommand, shq };`
    );
    const { buildAttachCommand, buildPlainSshCommand, shq } = factory() as {
      buildAttachCommand: (i: { runId: string; host: string; port: number; user: string; privateKeyPath: string }) => string;
      buildPlainSshCommand: (i: { host: string; port: number; user: string; privateKeyPath: string }) => string;
      shq: (v: string) => string;
    };

    const info = {
      runId: 'r_1.x',
      host: '127.0.0.1',
      port: 2201,
      user: "run'ner",
      privateKeyPath: "/ke y/id_'1'",
    };
    const plain = buildPlainSshCommand(info);
    assert.ok(plain.includes(`-i ${shq(info.privateKeyPath)}`), 'plain ssh quotes the key path (L7)');

    const cmd = buildAttachCommand(info);
    const lines = cmd.split('\n');
    // Shell-hostile values never leave their quoted words: build the real ssh_config
    // in bash and let ssh itself (-G, no connection) confirm the run identity applies.
    const harnessFile = path.join(tempDir, 'attach-harness.sh');
    const script =
      lines.slice(0, 4).join('\n') +
      '\necho "CFG:"; cat "$d/ssh_config"\necho "SHIM:"; cat "$d/ssh"\n' +
      (fs.existsSync('/usr/bin/ssh')
        ? 'echo "G:"; PATH="$d:$PATH" /usr/bin/ssh -F "$d/ssh_config" -G bond-run-r-1-x 2>/dev/null | grep -E "^hostname|^port|^identityfile|^user "\n'
        : '') +
      'rm -rf "$d"\n';
    fs.writeFileSync(harnessFile, script);
    const out = execFileSync('bash', [harnessFile], { encoding: 'utf8' });
    assert.ok(out.includes('IdentityFile "/ke y/id_\'1\'"'), 'config keeps the exact key path, quoted');
    assert.ok(out.includes('User "run\'ner"'), 'config keeps the user, quoted');
    assert.ok(out.includes('IdentitiesOnly yes'), 'only the run identity is used');
    assert.ok(out.includes('/usr/bin/ssh -F "/tmp/'), 'shim calls ssh -F with the concrete path');
    if (fs.existsSync('/usr/bin/ssh')) {
      assert.match(out, /hostname 127\.0\.0\.1/);
      assert.match(out, /port 2201/);
      assert.match(out, /identityfile \/ke y\/id_'1'/);
    }
    assert.ok(cmd.includes('herdr --remote bond-run-r-1-x'), 'herdr attaches via the alias');
    assert.ok(cmd.includes('manage_ssh_config = false'), 'isolated herdr client config (P0)');
    assert.ok(cmd.includes('TMPDIR="$d/tmp"'), 'client socket stays in the run dir');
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

  it('rebuild runs the real builder (classic builder, --pull, pinned versions, 409 on concurrency) (review M4)', async () => {
    // Plain rebuild: argv and options of the REAL rebuildRunnerImage with a fake execFile.
    rebuildExecCalls.length = 0;
    const plain = await request('/api/v1/system/rebuild', { method: 'POST' });
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(rebuildExecCalls.length, 1);
    const { args, options } = rebuildExecCalls[0];
    assert.strictEqual(args[0], 'build');
    assert.ok(args.includes('--pull'), 'base image re-resolved (M4)');
    assert.ok(!args.some((a) => String(a).startsWith('--build-arg')), 'no pins sent by default');
    assert.ok(args.includes(`-t`) && args.includes(orchestrator.config.runnerImage));
    assert.ok(String(args.at(-1)).endsWith('spike'), 'context is the runner build context');
    const opts = options as { env: Record<string, string>; timeout: number };
    assert.strictEqual(opts.env.DOCKER_BUILDKIT, '0', 'classic builder on this machine (P0)');
    assert.ok(opts.timeout > 0, 'build is bounded by a timeout');

    // Optional version overrides reach docker as --build-arg.
    const pinned = await request('/api/v1/system/rebuild', {
      method: 'POST',
      body: { bond: '1.15.0', herdr: 'v0.10.0', pi: '1.6.0-nightly_1' },
    });
    assert.strictEqual(pinned.status, 200);
    const pinnedArgs = rebuildExecCalls[rebuildExecCalls.length - 1].args;
    assert.ok(pinnedArgs.includes('--build-arg'));
    for (const expect of ['BOND_VERSION=1.15.0', 'HERDR_VERSION=v0.10.0', 'PI_VERSION=1.6.0-nightly_1']) {
      assert.ok(pinnedArgs.includes(expect), `--build-arg ${expect} passed`);
    }

    // Anything outside ^[A-Za-z0-9._-]+$ is a 400 and never reaches docker.
    rebuildExecCalls.length = 0;
    for (const bad of ['1.0; rm -rf /', 'a b', 'v$(x)', '..&&x']) {
      const badRes = await request('/api/v1/system/rebuild', { method: 'POST', body: { pi: bad } });
      assert.strictEqual(badRes.status, 400, `rejects '${bad}'`);
    }
    assert.strictEqual(rebuildExecCalls.length, 0, 'invalid versions never reach docker');

    // Concurrent rebuild: 409, not 500.
    const [a, b] = await Promise.all([
      request('/api/v1/system/rebuild', { method: 'POST' }),
      request('/api/v1/system/rebuild', { method: 'POST' }),
    ]);
    assert.deepStrictEqual(
      [a.status, b.status].sort((x, y) => x - y),
      [200, 409],
      'second concurrent rebuild is rejected with 409'
    );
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
