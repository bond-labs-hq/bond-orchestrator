// «Navegador del host»: the relay over docker exec (here a local process), the agents' MCP
// configs in the runner's $HOME, and the ticket field.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_OPEN,
  FrameReader,
  HOST_BROWSER_LOGIN_RULE,
  HOST_BROWSER_MCP_COMMAND,
  HostBrowser,
  chromeArgs,
  freeName,
  safeDownloadName,
  frame,
  mcpArgs,
  relayCommand,
} from '../../src/core/host-browser.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

async function waitPort(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise<boolean>((r) => {
      const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); });
      c.on('error', () => r(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`port ${port} never opened`);
}

function post(port: number, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    // A connection of its own each time (each one is a new relay connection).
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('host browser: the relay frames', () => {
  it('survive any chunking', () => {
    const bytes = Buffer.concat([frame(FRAME_OPEN, 7), frame(FRAME_DATA, 7, Buffer.from('hola')), frame(FRAME_CLOSE, 7)]);
    const r = new FrameReader();
    const got = [];
    for (let i = 0; i < bytes.length; i += 3) got.push(...r.push(bytes.subarray(i, i + 3)));
    assert.deepStrictEqual(got.map((f) => [f.type, f.id, f.payload.toString()]), [[1, 7, ''], [2, 7, 'hola'], [3, 7, '']]);
  });

  it('Chrome on its own profile with DevTools on loopback; the MCP attached to it, on loopback', () => {
    assert.deepStrictEqual(chromeArgs('/d/profile', 9333).slice(0, 3), ['--user-data-dir=/d/profile', '--remote-debugging-port=9333', '--remote-debugging-address=127.0.0.1']);
    const m = mcpArgs(41000, 9333, '/d/out', 9334);
    assert.match(m[1], /^@playwright\/mcp@\d+\.\d+\.\d+$/, 'pinned');
    assert.deepStrictEqual(m.slice(2), ['--port', '41000', '--host', '127.0.0.1', '--cdp-endpoint', 'http://127.0.0.1:9333', '--output-dir', '/d/out', '--caps', 'devtools', '--allowed-hosts', '127.0.0.1:9334,localhost:9334']);
  });
});

describe('host browser: an agent in the run reaches the host MCP through the relay', () => {
  it('requests (several at once, big bodies) go and come back; a browser that cannot start answers 503', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hb-'));
    const mcpPort = await freePort();
    const innerPort = await freePort();
    const seen: string[] = [];
    // The "Playwright MCP" of the host: echoes the body.
    const mcp = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push(String(req.headers.host));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ len: body.length, head: body.slice(0, 10) }));
      });
    }).listen(mcpPort, '127.0.0.1');
    let browserOk = true;
    let started = 0;
    const mcpFor: string[] = [];
    class TestBrowser extends HostBrowser {
      override ensureBrowser(): Promise<void> {
        started++;
        return browserOk ? Promise.resolve() : Promise.reject(new Error('No encuentro Chrome'));
      }
      // Each run's MCP: here the fake one, for the run that asks.
      override ensureRunMcp(runId: string): Promise<number> {
        mcpFor.push(runId);
        return Promise.resolve(mcpPort);
      }
    }
    const hb = new TestBrowser({
      dataDir,
      mcpPort,
      log: () => {},
      // The "docker exec": the same relay, run locally, on another port (the host's is taken).
      spawnRelay: (_ctr, argv) => spawn(process.execPath, [...argv.slice(1, -1), String(innerPort)], { stdio: ['pipe', 'pipe', 'pipe'] }),
    });
    try {
      assert.deepStrictEqual(relayCommand(mcpPort).slice(-1), [String(mcpPort)]);
      hb.attach('run-1', 'bond-app-run-1');
      hb.attach('run-1', 'bond-app-run-1');
      assert.deepStrictEqual(hb.status().relays, ['run-1'], 'one relay per run');
      await waitPort(innerPort);
      const big = 'x'.repeat(300_000);
      const [a, b, c] = await Promise.all([post(innerPort, '{"a":1}'), post(innerPort, big), post(innerPort, '{"c":3}')]);
      assert.deepStrictEqual([a.status, b.status, c.status], [200, 200, 200]);
      assert.strictEqual(JSON.parse(b.text).len, 300_000);
      assert.strictEqual(JSON.parse(a.text).head, '{"a":1}');
      assert.ok(started >= 3);
      assert.ok(mcpFor.length >= 3 && mcpFor.every((r) => r === 'run-1'), 'the run’s own MCP');
      browserOk = false;
      const fail = await post(innerPort, '{}');
      assert.strictEqual(fail.status, 503);
      assert.match(fail.text, /navegador del host: No encuentro Chrome/);
      assert.strictEqual(hb.status().error, 'No encuentro Chrome');
      hb.detach('run-1');
      assert.deepStrictEqual(hb.status().relays, []);
    } finally {
      await hb.stop();
      mcp.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('host browser: the agents’ MCP configs in the run', () => {
  it('pi, Claude Code and Codex get the server in $HOME, what was there stays, twice is once', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hb-home-'));
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { context7: { url: 'https://mcp.context7.com/mcp' } } }));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[features]\nhooks = true\n');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# Mis reglas\n');
    const input = JSON.stringify({ name: 'navegador', url: 'http://127.0.0.1:9334/mcp', loginRule: HOST_BROWSER_LOGIN_RULE });
    for (let i = 0; i < 2; i++) {
      const r = spawnSync(HOST_BROWSER_MCP_COMMAND[0], HOST_BROWSER_MCP_COMMAND.slice(1), { input, env: { ...process.env, HOME: home }, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
    }
    const pi = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'mcp.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(pi.mcpServers), ['context7', 'navegador']);
    assert.strictEqual(pi.mcpServers.navegador.url, 'http://127.0.0.1:9334/mcp');
    const cl = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    assert.strictEqual(cl.hasCompletedOnboarding, true);
    assert.deepStrictEqual(cl.mcpServers.navegador, { type: 'http', url: 'http://127.0.0.1:9334/mcp' });
    const cx = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    assert.match(cx, /^\[features\]\nhooks = true\n/);
    assert.strictEqual(cx.match(/\[mcp_servers\.navegador\]/g)?.length, 1, 'one block after two runs');
    assert.match(cx, /url = "http:\/\/127\.0\.0\.1:9334\/mcp"/);
    assert.strictEqual(fs.statSync(path.join(home, '.claude.json')).mode & 0o077, 0, '0600');
    // The sign-in rule: pi's description, and every agent's user-level instructions, once.
    assert.match(pi.mcpServers.navegador.description, /pide a la persona que inicie sesión/);
    const claudeMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
    assert.match(claudeMd, /^# Mis reglas\n\n<!-- >>> bond-app host browser >>> -->/, 'what was there stays');
    for (const f of [['.claude', 'CLAUDE.md'], ['.codex', 'AGENTS.md'], ['.pi', 'agent', 'AGENTS.md']]) {
      const text = fs.readFileSync(path.join(home, ...f), 'utf8');
      assert.strictEqual(text.split('bond-app host browser >>>').length - 1, 1, f.join('/'));
      assert.match(text, /no escribas credenciales/);
      assert.match(text, /~\/capturas/);
      assert.match(text, /browser_tabs \(action: new\)/);
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('host browser: downloads', () => {
  it('each run has its own folder (0755, read by the runner), a safe name, nothing overwritten', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hb-dl-'));
    const hb = new HostBrowser({ dataDir, log: () => {} });
    const dir = hb.prepareRunDownloads('run-1');
    assert.strictEqual(dir, path.join(dataDir, 'host-browser', 'downloads', 'run-1'));
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o755);
    assert.throws(() => hb.prepareRunDownloads('../x'), /Invalid run id/);
    const captures = hb.prepareRunCaptures('run-1');
    assert.strictEqual(captures, path.join(dataDir, 'host-browser', 'output', 'run-1'));
    assert.strictEqual(fs.statSync(captures).mode & 0o777, 0o755);
    assert.throws(() => hb.prepareRunCaptures('a/b'), /Invalid run id/);
    assert.strictEqual(safeDownloadName('../../etc/passwd'), 'passwd');
    assert.strictEqual(safeDownloadName('a\\b<c>.csv'), 'b_c_.csv');
    assert.strictEqual(safeDownloadName('...'), 'descarga');
    fs.writeFileSync(path.join(dir, 'informe.csv'), 'x');
    fs.writeFileSync(path.join(dir, 'informe (2).csv'), 'x');
    assert.strictEqual(freeName(dir, 'informe.csv'), 'informe (3).csv');
    assert.strictEqual(freeName(dir, 'otro.csv'), 'otro.csv');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('host browser: the ticket', () => {
  it('«Navegador del host» is off unless asked, and sticks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hb-db-'));
    const repo = new TicketRepository(initDatabase(path.join(dir, 'db.sqlite')));
    const base = { title: 't', repo_url: 'https://github.com/o/r', base_branch: 'main', agent: 'pi', budget_usd: 1, timeout_minutes: 10 };
    assert.strictEqual(repo.create(base as never).host_browser, false);
    const on = repo.create({ ...base, host_browser: true } as never);
    assert.strictEqual(on.host_browser, true);
    assert.strictEqual(repo.update(on.id, { title: 'u' } as never)!.host_browser, true);
    assert.strictEqual(repo.update(on.id, { host_browser: false } as never)!.host_browser, false);
    assert.throws(() => repo.create({ ...base, host_browser: 'yes' } as never), /host_browser/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
