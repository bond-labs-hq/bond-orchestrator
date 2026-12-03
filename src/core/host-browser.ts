/**
 * «Navegador del host»: the agents of a run drive a Chrome on the person's machine, with its
 * cookies and sessions (SSO included), through a browser MCP.
 *
 * - The browser is a Chrome with **its own profile** (`<data dir>/host-browser/profile`), never
 *   the person's everyday one: they sign in there only to what the agents may use. Its
 *   DevTools port listens on 127.0.0.1 only.
 * - Playwright MCP (pinned) runs on the host, attached to that Chrome (CDP), on 127.0.0.1.
 * - The containers reach it only through `docker exec` (D19: no ports, no host gateway, no
 *   firewall holes): for each run whose ticket asked for the browser, bond-app keeps a relay
 *   `docker exec -i` open. Inside, it listens on the container's 127.0.0.1:<mcpPort> and
 *   multiplexes every connection over the exec's stdin/stdout; on the host, bond-app opens
 *   the matching connection to Playwright MCP. A run without the browser has no relay, so
 *   there is no token to steal: the door exists only in the runs that asked for it.
 * - The agents' MCP configs (pi, Claude Code, Codex) go in the runner's $HOME, never in the
 *   repos, and point at http://127.0.0.1:<mcpPort>/mcp.
 * - One Playwright MCP per run, all on that Chrome: each keeps its own current tab (the agents
 *   open their own with browser_tabs new; the MCP attaches to the first tab otherwise) and
 *   writes its screenshots and traces to `output/<run>`, mounted read-only at ~/capturas.
 * - Downloads: bond-app tells Chrome (CDP) to save them in `downloads/.incoming` and moves
 *   each finished one to the folder of the run that was using the browser
 *   (`downloads/<run>`), mounted read-only at ~/descargas in that run only; one nobody can
 *   be told apart for goes to `downloads/sin-run`, mounted nowhere.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

export const HOST_BROWSER_MCP_PACKAGE = '@playwright/mcp@0.0.86';
/** The MCP server's name in the agents' configs. */
export const HOST_BROWSER_MCP_NAME = 'navegador';

// ---- the relay's frames: [type u8][connection id u32][length u32][payload] ---------------
export const FRAME_OPEN = 1;
export const FRAME_DATA = 2;
export const FRAME_CLOSE = 3;

export function frame(type: number, id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(9);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(id, 1);
  head.writeUInt32BE(payload.length, 5);
  return Buffer.concat([head, payload]);
}

/** Splits a byte stream into frames (keeps the incomplete tail for the next chunk). */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): Array<{ type: number; id: number; payload: Buffer }> {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Array<{ type: number; id: number; payload: Buffer }> = [];
    while (this.buf.length >= 9) {
      const len = this.buf.readUInt32BE(5);
      if (this.buf.length < 9 + len) break;
      out.push({ type: this.buf.readUInt8(0), id: this.buf.readUInt32BE(1), payload: this.buf.subarray(9, 9 + len) });
      this.buf = this.buf.subarray(9 + len);
    }
    return out;
  }
}

/**
 * The container's side of the relay (plain JS for `node -e`, port in argv): listen on
 * 127.0.0.1, one id per connection, frames over stdout; frames from stdin go back to their
 * connection. It ends when the host closes stdin (bond-app stopped, run gone).
 */
function relayInContainer() {
  const net = require('net');
  const port = Number(process.argv[1]);
  const conns = new Map();
  let next = 1;
  const send = (type: number, id: number, payload?: Buffer) => {
    const p = payload || Buffer.alloc(0);
    const h = Buffer.alloc(9);
    h.writeUInt8(type, 0);
    h.writeUInt32BE(id, 1);
    h.writeUInt32BE(p.length, 5);
    process.stdout.write(Buffer.concat([h, p]));
  };
  const server = net.createServer((sock: any) => {
    const id = next++;
    conns.set(id, sock);
    send(1, id);
    sock.on('data', (d: Buffer) => send(2, id, d));
    sock.on('close', () => { if (conns.delete(id)) send(3, id); });
    sock.on('error', () => sock.destroy());
  });
  server.on('error', (e: any) => { process.stderr.write('relay: ' + e.message + '\n'); process.exit(3); });
  server.listen(port, '127.0.0.1');
  let buf: Buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 9) {
      const len = buf.readUInt32BE(5);
      if (buf.length < 9 + len) break;
      const type = buf.readUInt8(0);
      const id = buf.readUInt32BE(1);
      const payload = buf.subarray(9, 9 + len);
      buf = buf.subarray(9 + len);
      const sock = conns.get(id);
      if (!sock) continue;
      if (type === 2) sock.write(payload);
      else if (type === 3) { conns.delete(id); sock.end(); }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

/** The relay's command inside the run (as runner; argv: the port). */
export function relayCommand(port: number): string[] {
  return ['node', '-e', `(${relayInContainer.toString()})()`, String(port)];
}

// ---- the host's side ---------------------------------------------------------------------

/** The Chrome to start: BOND_APP_CHROME, else the usual places per system. */
export function chromeCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.BOND_APP_CHROME) out.push(env.BOND_APP_CHROME);
  if (platform === 'darwin') {
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else if (platform === 'win32') {
    const pf = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const base of pf) out.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else {
    for (const dir of (env.PATH ?? '').split(':').filter(Boolean)) {
      for (const name of ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) out.push(path.join(dir, name));
    }
  }
  return out;
}

export function findChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const c of chromeCandidates(platform, env)) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // next
    }
  }
  return null;
}

/** The Chrome arguments: its own profile, DevTools on loopback only. */
export function chromeArgs(profileDir: string, cdpPort: number): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ];
}

/** Playwright MCP attached to that Chrome, on loopback. */
export function mcpArgs(mcpPort: number, cdpPort: number, outputDir: string, relayPort: number = mcpPort): string[] {
  return [
    '-y', HOST_BROWSER_MCP_PACKAGE, '--port', String(mcpPort), '--host', '127.0.0.1', '--cdp-endpoint', `http://127.0.0.1:${cdpPort}`,
    '--output-dir', outputDir,
    // devtools: tracing and video (every action with its screenshots, DOM and network) besides screenshots.
    '--caps', 'devtools',
    // The agents reach it as 127.0.0.1:<relay port> inside the run; any other Host stays refused (DNS rebinding).
    '--allowed-hosts', `127.0.0.1:${relayPort},localhost:${relayPort}`,
  ];
}

/** A free TCP port on loopback (each run's MCP gets one). */
export async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function answers(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer().catch(() => null);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

export interface HostBrowserOptions {
  dataDir: string;
  /** DevTools port of the Chrome (127.0.0.1). */
  cdpPort?: number;
  /** Port of the relay inside each run (127.0.0.1); each run's MCP on the host takes a free one. */
  mcpPort?: number;
  platform?: NodeJS.Platform;
  /** Starts the relay's `docker exec -i` (tests pass a local process). */
  spawnRelay?: (containerName: string, argv: string[]) => ChildProcess;
  /** Whether the run still wants its relay (to reattach when the exec dies). */
  stillWanted?: (runId: string) => boolean;
  log?: (line: string) => void;
}

/** A downloaded file's name, safe on any disk (no folders, no control characters). */
export function safeDownloadName(name: string): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim().slice(0, 200);
  return clean || 'descarga';
}

/** `name` in `dir` without overwriting: «informe.csv», «informe (2).csv»… */
export function freeName(dir: string, name: string): string {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
}

interface Conn {
  sock: net.Socket | null;
  /** What the agent sent before the connection to the MCP was open. */
  pending: Buffer[];
  closed: boolean;
}

interface Relay {
  runId: string;
  container: string;
  child: ChildProcess;
  conns: Map<number, Conn>;
}

export class HostBrowser {
  readonly cdpPort: number;
  readonly mcpPort: number;
  readonly profileDir: string;
  private opts: HostBrowserOptions;
  /** One Playwright MCP per run (its own current tab and its own output folder), all on the same Chrome. */
  private mcps = new Map<string, { child: ChildProcess; port: number }>();
  private mcpStarting = new Map<string, Promise<number>>();
  private starting: Promise<void> | null = null;
  private relays = new Map<string, Relay>();
  private stopped = false;
  /** The browser-level CDP connection that routes the downloads (open while Chrome is). */
  private cdp: WebSocket | null = null;
  private cdpConnecting: Promise<void> | null = null;
  /** Downloads in flight: Chrome's guid -> the run it belongs to and its name. */
  private downloads = new Map<string, { runId: string | null; name: string }>();
  /** The run whose agent used the browser last (to tell whose a download is). */
  private lastActive: { runId: string; at: number } | null = null;
  lastError: string | null = null;

  constructor(opts: HostBrowserOptions) {
    this.opts = opts;
    this.cdpPort = opts.cdpPort ?? (Number(process.env.BOND_APP_BROWSER_CDP_PORT) || 9333);
    this.mcpPort = opts.mcpPort ?? (Number(process.env.BOND_APP_BROWSER_PORT) || 9334);
    this.profileDir = path.join(opts.dataDir, 'host-browser', 'profile');
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
  }

  /** Where the downloads go: one folder per run (mounted read-only in it), `.incoming` while in flight. */
  get downloadsDir(): string {
    return path.join(path.dirname(this.profileDir), 'downloads');
  }

  /** The run's downloads folder, created readable for the container's runner (0755). */
  prepareRunDownloads(runId: string): string {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error(`Invalid run id '${runId}'`);
    const dir = path.join(this.downloadsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    return dir;
  }

  /** Whose a download that starts now is: the only run connected, else the last one that used the browser (1 min). */
  private downloadOwner(): string | null {
    if (this.relays.size === 1) return [...this.relays.keys()][0];
    if (this.lastActive && Date.now() - this.lastActive.at < 60_000 && this.relays.has(this.lastActive.runId)) return this.lastActive.runId;
    return null;
  }

  /**
   * Tell Chrome (CDP, browser level) to save downloads in `.incoming` under their guid and
   * to report them; each finished one moves to its run's folder. The connection stays open:
   * the behaviour lasts while it does.
   */
  private async watchDownloads(): Promise<void> {
    if (this.cdp) return;
    this.cdpConnecting ??= (async () => {
      const incoming = path.join(this.downloadsDir, '.incoming');
      fs.mkdirSync(incoming, { recursive: true, mode: 0o700 });
      const version = await (await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`)).json() as { webSocketDebuggerUrl?: string };
      if (!version.webSocketDebuggerUrl) throw new Error('Chrome no da su endpoint de CDP');
      const ws = new WebSocket(version.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('no se pudo conectar a Chrome por CDP')), { once: true });
      });
      ws.addEventListener('message', (ev) => {
        let msg: { method?: string; params?: Record<string, unknown> };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.method === 'Browser.downloadWillBegin') {
          const p = msg.params as { guid: string; suggestedFilename?: string };
          this.downloads.set(p.guid, { runId: this.downloadOwner(), name: safeDownloadName(p.suggestedFilename ?? '') });
        } else if (msg.method === 'Browser.downloadProgress') {
          const p = msg.params as { guid: string; state: string };
          if (p.state === 'completed') this.deliverDownload(p.guid, incoming);
          else if (p.state === 'canceled') {
            this.downloads.delete(p.guid);
            fs.rmSync(path.join(incoming, p.guid), { force: true });
          }
        }
      });
      ws.addEventListener('close', () => {
        if (this.cdp === ws) this.cdp = null;
      });
      ws.send(JSON.stringify({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'allowAndName', downloadPath: incoming, eventsEnabled: true } }));
      this.cdp = ws;
    })().finally(() => {
      this.cdpConnecting = null;
    });
    return this.cdpConnecting;
  }

  /** A finished download goes to its run's folder (or `sin-run`, mounted nowhere), readable by the run. */
  private deliverDownload(guid: string, incoming: string): void {
    const d = this.downloads.get(guid) ?? { runId: null, name: 'descarga' };
    this.downloads.delete(guid);
    try {
      const dir = d.runId ? this.prepareRunDownloads(d.runId) : path.join(this.downloadsDir, 'sin-run');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, freeName(dir, d.name));
      fs.renameSync(path.join(incoming, guid), target);
      fs.chmodSync(target, 0o644);
      this.log(`download ${path.basename(target)} -> ${d.runId ?? 'sin-run'}`);
    } catch (err) {
      this.log(`download ${d.name} not delivered: ${(err as Error).message}`);
    }
  }

  /** The MCP url the agents of a run use (the relay's end inside the container). */
  get url(): string {
    return `http://127.0.0.1:${this.mcpPort}/mcp`;
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => console.log(`[bond-app] host browser: ${l}`)))(line);
  }

  /** The run's captures folder (screenshots, traces, snapshots of its MCP), readable by the run (0755). */
  prepareRunCaptures(runId: string): string {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error(`Invalid run id '${runId}'`);
    const dir = path.join(path.dirname(this.profileDir), 'output', runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    return dir;
  }

  /** The shared Chrome (its own profile), started when missing, with the downloads routed. */
  async ensureBrowser(): Promise<void> {
    this.starting ??= this.startBrowser().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startBrowser(): Promise<void> {
    const cdp = `http://127.0.0.1:${this.cdpPort}/json/version`;
    if (!(await answers(cdp))) {
      const chrome = findChrome(this.opts.platform ?? process.platform);
      if (!chrome) throw new Error('No encuentro Chrome, Chromium ni Edge en este equipo (o pon su ruta en BOND_APP_CHROME)');
      const child = spawn(chrome, chromeArgs(this.profileDir, this.cdpPort), { detached: true, stdio: 'ignore' });
      child.unref();
      if (!(await waitFor(() => answers(cdp), 20_000))) throw new Error('Chrome no ha abierto su puerto de depuración');
      this.log(`chrome started (${chrome})`);
    }
    // Downloads to the runs' folders; if it fails the browser still works (downloads go to Chrome's default).
    await this.watchDownloads().catch((e: Error) => this.log(`downloads not routed: ${e.message}`));
  }

  /** The run's Playwright MCP (started when missing); returns its port on the host. */
  async ensureRunMcp(runId: string): Promise<number> {
    const running = this.mcps.get(runId);
    if (running && running.child.exitCode === null) return running.port;
    let p = this.mcpStarting.get(runId);
    if (!p) {
      p = this.startRunMcp(runId).finally(() => this.mcpStarting.delete(runId));
      this.mcpStarting.set(runId, p);
    }
    return p;
  }

  private ffmpegAsked = false;

  /** browser_start_video needs Playwright's ffmpeg on this machine: fetch it once, in the background. */
  private ensureFfmpeg(): void {
    if (this.ffmpegAsked) return;
    this.ffmpegAsked = true;
    const isWin = process.platform === 'win32';
    const npx = isWin ? 'npx.cmd' : 'npx';
    const child = spawn(npx, ['-y', HOST_BROWSER_MCP_PACKAGE, 'install-browser', 'ffmpeg'], {
      stdio: 'ignore',
      shell: isWin,
    });
    child.on('exit', (code) => {
      if (code) this.log(`ffmpeg for videos not installed (exit ${code}): browser_start_video will say so`);
    });
    child.on('error', () => undefined);
  }

  private async startRunMcp(runId: string): Promise<number> {
    this.ensureFfmpeg();
    const port = await freeLoopbackPort();
    const outputDir = this.prepareRunCaptures(runId);
    const isWin = process.platform === 'win32';
    const npx = isWin ? 'npx.cmd' : 'npx';
    const rawArgs = mcpArgs(port, this.cdpPort, outputDir, this.mcpPort);
    const args = isWin ? rawArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : rawArgs;
    // Its files (screenshots, traces) go to the run's folder, never to bond-app's cwd.
    const child = spawn(npx, args, {
      cwd: outputDir,
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: isWin,
    });
    let err = '';
    child.stderr?.on('data', (d) => {
      err = (err + String(d)).slice(-2000);
    });
    child.on('error', (e) => {
      this.log(`playwright mcp of ${runId} failed to spawn: ${e.message}`);
    });
    child.on('exit', (code) => {
      if (this.mcps.get(runId)?.child === child) this.mcps.delete(runId);
      if (code) this.log(`playwright mcp of ${runId} exited ${code}: ${err.trim().split('\n').pop() ?? ''}`);
    });
    this.mcps.set(runId, { child, port });
    if (!(await waitFor(() => answers(`http://127.0.0.1:${port}/`), 120_000))) {
      child.kill();
      throw new Error(`Playwright MCP no arranca: ${err.trim().split('\n').pop() ?? 'sin respuesta'}`);
    }
    this.log(`playwright mcp of ${runId} started`);
    return port;
  }

  private stopRunMcp(runId: string): void {
    this.mcps.get(runId)?.child.kill();
    this.mcps.delete(runId);
  }

  /** Whether the run has its relay open. */
  attached(runId: string): boolean {
    return this.relays.has(runId);
  }

  /**
   * Open the run's relay (idempotent). Each connection an agent opens inside the container
   * becomes a connection to Playwright MCP here (Chrome and the MCP start on the first one).
   */
  attach(runId: string, containerName: string): void {
    if (this.stopped || this.relays.has(runId)) return;
    const spawnRelay = this.opts.spawnRelay ?? ((ctr, argv) => spawn('docker', ['exec', '-i', '-u', 'runner', ctr, ...argv], { stdio: ['pipe', 'pipe', 'pipe'] }));
    const child = spawnRelay(containerName, relayCommand(this.mcpPort));
    const relay: Relay = { runId, container: containerName, child, conns: new Map() };
    this.relays.set(runId, relay);
    const reader = new FrameReader();
    const send = (type: number, id: number, payload?: Buffer) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(frame(type, id, payload));
    };
    const open = (id: number) => {
      const conn: Conn = { sock: null, pending: [], closed: false };
      relay.conns.set(id, conn);
      this.ensureBrowser().then(() => this.ensureRunMcp(runId)).then((port) => {
        this.lastError = null;
        if (conn.closed) return;
        const sock = net.connect(port, '127.0.0.1');
        conn.sock = sock;
        for (const p of conn.pending) sock.write(p);
        conn.pending = [];
        sock.on('data', (d: Buffer) => send(FRAME_DATA, id, d));
        sock.on('close', () => {
          if (relay.conns.delete(id)) send(FRAME_CLOSE, id);
        });
        sock.on('error', () => sock.destroy());
      }, (e: Error) => {
        this.lastError = e.message;
        this.log(e.message);
        const body = JSON.stringify({ error: `navegador del host: ${e.message}` });
        send(FRAME_DATA, id, Buffer.from(`HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`));
        relay.conns.delete(id);
        send(FRAME_CLOSE, id);
      });
    };
    let err = '';
    child.stderr?.on('data', (d) => {
      err = (err + String(d)).slice(-500);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      this.lastActive = { runId, at: Date.now() };
      for (const f of reader.push(chunk)) {
        if (f.type === FRAME_OPEN) {
          open(f.id);
          continue;
        }
        const conn = relay.conns.get(f.id);
        if (!conn) continue;
        if (f.type === FRAME_DATA) {
          if (conn.sock) conn.sock.write(f.payload);
          else conn.pending.push(Buffer.from(f.payload));
        } else if (f.type === FRAME_CLOSE) {
          conn.closed = true;
          relay.conns.delete(f.id);
          conn.sock?.end();
        }
      }
    });
    child.on('exit', (code) => {
      for (const c of relay.conns.values()) {
        c.closed = true;
        c.sock?.destroy();
      }
      if (this.relays.get(runId) === relay) this.relays.delete(runId);
      if (this.stopped) return;
      if (code) this.log(`relay of ${runId} ended (${code}): ${err.trim()}`);
      // The run is alive and still asks for it: open it again (the exec died, not the run).
      // Otherwise its MCP goes too.
      setTimeout(() => {
        if (this.stopped) return;
        if (this.opts.stillWanted?.(runId)) this.attach(runId, containerName);
        else if (!this.relays.has(runId)) this.stopRunMcp(runId);
      }, 5000).unref();
    });
  }

  detach(runId: string): void {
    const r = this.relays.get(runId);
    if (!r) return;
    this.relays.delete(runId);
    r.child.stdin?.end();
    r.child.kill();
    this.stopRunMcp(runId);
  }

  status(): { url: string; profile_dir: string; mcp_running: boolean; mcps: string[]; chrome: string | null; relays: string[]; error: string | null } {
    const mcps = [...this.mcps.entries()].filter(([, m]) => m.child.exitCode === null).map(([id]) => id);
    return {
      url: this.url,
      profile_dir: this.profileDir,
      mcp_running: mcps.length > 0,
      mcps,
      chrome: findChrome(this.opts.platform ?? process.platform),
      relays: [...this.relays.keys()],
      error: this.lastError,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const id of [...this.relays.keys()]) this.detach(id);
    for (const id of [...this.mcps.keys()]) this.stopRunMcp(id);
    this.cdp?.close();
    this.cdp = null;
  }
}

/**
 * Inside the run, as runner, with { name, url } on stdin (no secret): add the browser MCP to
 * the user-level configs of pi, Claude Code and Codex, keeping what is there. Plain JS for
 * `node -e`.
 */
function hostBrowserMcpInContainer() {
  const fs = require('fs');
  const path = require('path');
  const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
  const home = process.env.HOME || '/home/runner';
  const name = cfg.name;
  const readJson = (f: string) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return {}; }
  };
  const writeFile = (f: string, text: string) => {
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, text, { mode: 0o600 });
    fs.chmodSync(f, 0o600);
  };
  const desc = 'Navegador Chrome del equipo de la persona (su perfil de bond-app, con sus sesiones): abrir páginas, leer, rellenar y hacer clic. ' + cfg.loginRule;
  // pi: ~/.pi/agent/mcp.json
  const piFile = path.join(home, '.pi', 'agent', 'mcp.json');
  const pi = readJson(piFile);
  pi.mcpServers = { ...(pi.mcpServers || {}), [name]: { url: cfg.url, exposure: 'direct', description: desc, timeout: 120 } };
  writeFile(piFile, JSON.stringify(pi, null, 2) + '\n');
  // Claude Code: ~/.claude.json (user scope)
  const clFile = path.join(home, '.claude.json');
  const cl = readJson(clFile);
  cl.mcpServers = { ...(cl.mcpServers || {}), [name]: { type: 'http', url: cfg.url } };
  writeFile(clFile, JSON.stringify(cl, null, 2) + '\n');
  // Codex: ~/.codex/config.toml (its block replaced)
  const cxFile = path.join(home, '.codex', 'config.toml');
  let cx = '';
  try { cx = fs.readFileSync(cxFile, 'utf8'); } catch (e) { cx = ''; }
  const start = '# >>> bond-app host browser >>>';
  const end = '# <<< bond-app host browser <<<';
  const i = cx.indexOf(start);
  const j = cx.indexOf(end);
  if (i >= 0 && j > i) cx = cx.slice(0, i) + cx.slice(j + end.length + 1);
  cx = cx.replace(/\n*$/, '\n') + [start, '[mcp_servers.' + name + ']', 'url = ' + JSON.stringify(cfg.url), end, ''].join('\n');
  writeFile(cxFile, cx.replace(/^\n+/, ''));
  // Claude Code and Codex have no description per MCP server: the rule goes in their
  // user-level instructions (and pi's), in a block replaced on every start.
  const bStart = '<!-- >>> bond-app host browser >>> -->';
  const bEnd = '<!-- <<< bond-app host browser <<< -->';
  const block = [bStart, '## Navegador del host (MCP `' + name + '`)', '', cfg.loginRule, bEnd, ''].join('\n');
  for (const f of [path.join(home, '.pi', 'agent', 'AGENTS.md'), path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.codex', 'AGENTS.md')]) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { text = ''; }
    const a = text.indexOf(bStart);
    const b = text.indexOf(bEnd);
    if (a >= 0 && b > a) text = text.slice(0, a) + text.slice(b + bEnd.length + 1);
    writeFile(f, (text.trim() ? text.replace(/\n*$/, '\n\n') : '') + block);
  }
}

/** What the agents must do when a page asks to sign in (the person signs in, never the agent). */
export const HOST_BROWSER_LOGIN_RULE = 'El navegador es compartido con otros runs: antes de navegar, abre tu propia pestaña con browser_tabs (action: new) y trabaja siempre en ella; no selecciones, uses ni cierres pestañas que no hayas abierto tú. Tus capturas (browser_take_screenshot) y trazas (browser_start_tracing / browser_stop_tracing) aparecen en ~/capturas, y lo que descargues en ~/descargas (las dos de solo lectura): cópialo a otro sitio si lo tienes que cambiar o entregar. Si una página pide iniciar sesión (login, SSO, MFA, captcha), no escribas credenciales ni las busques: deja esa página abierta en el navegador, pide a la persona que inicie sesión en esa ventana de su equipo (en un loop de bond-app, con `bond-app loop needs-human "inicia sesión en <sitio>"`; si no, en tu respuesta) y espera a que te diga que ha terminado. Después comprueba con browser_snapshot que la sesión está abierta y sigue. La sesión queda guardada en el perfil para las próximas veces.';

export const HOST_BROWSER_MCP_COMMAND = ['sh', '-c', 'set -eu; umask 077; exec node -e "$1"', 'bond-host-browser', `(${hostBrowserMcpInContainer.toString()})()`];
