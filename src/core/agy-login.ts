import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AgyLoginSessionState, AgyLoginStatus } from '../types.ts';
import { azureSubscriptions, credentialAccount, type AzureLoginDoc } from '../db/settings-repo.ts';
import { restrictPathSync } from './permissions.ts';
import { CONTAINER_PTY_SCRIPT, mapKeyToPtyBytes } from './login-pty.ts';

const execFileAsync = promisify(execFile);

export interface AgyLoginDriver {
  spawnContainer(containerName: string, image: string): Promise<void>;
  removeContainer(containerName: string): Promise<void>;
  /** `command` runs in the login container as runner (default: agy). */
  startTmuxSession(sessionName: string, containerName: string, command?: string): Promise<void>;
  captureTmuxPane(sessionName: string): Promise<string>;
  sendTmuxKeys(sessionName: string, keys: string, literal?: boolean): Promise<void>;
  killTmuxSession(sessionName: string): Promise<void>;
  /** Reads a file in the login container (default: agy's token file); null when missing. */
  readContainerTokenFile(containerName: string, filePath?: string): Promise<string | null>;
  /** Runs argv in the login container as runner, no shell; never with secrets in argv. */
  execInContainer?(containerName: string, argv: string[]): Promise<{ code: number; stdout: string }>;
}

export class DefaultAgyLoginDriver implements AgyLoginDriver {
  private containerPtys = new Map<string, { containerName: string; dir: string }>();

  async spawnContainer(containerName: string, image: string): Promise<void> {
    // The runner image is built on this machine (Ajustes → Imagen), never pulled: without it,
    // `docker run` went to Docker Hub and failed with «pull access denied».
    try {
      await execFileAsync('docker', ['image', 'inspect', image]);
    } catch {
      throw new Error(`${RUNNER_IMAGE_MISSING} (${image})`);
    }
    await execFileAsync('docker', [
      'run',
      '-d',
      '--pull',
      'never',
      '--name',
      containerName,
      '--label',
      'bond-app=true',
      '--label',
      'bond-app-agy-login=true',
      '--network',
      'bridge',
      image,
      'sleep',
      '600',
    ]);
  }

  async removeContainer(containerName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['rm', '-f', containerName]);
    } catch {
      // Ignore if container is already gone
    }
  }

  async startTmuxSession(sessionName: string, containerName: string, command = 'agy'): Promise<void> {
    try {
      await execFileAsync('tmux', [
        'new-session',
        '-d',
        '-x',
        '512',
        '-y',
        '60',
        '-s',
        sessionName,
        `docker exec -it -u runner ${containerName} ${command}`,
      ]);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      // Host has no tmux (e.g. macOS): run a 512x60 PTY daemon inside the container (python3).
      const safe = sessionName.replace(/[^A-Za-z0-9_-]/g, '_');
      const dir = `/tmp/bond-login-${safe}`;
      await execFileAsync('docker', [
        'exec', '-d', '-u', 'runner', containerName,
        'python3', '-c', CONTAINER_PTY_SCRIPT, dir, command,
      ]);
      this.containerPtys.set(sessionName, { containerName, dir });
      for (let i = 0; i < 40; i++) {
        try {
          await execFileAsync('docker', ['exec', '-u', 'runner', containerName, 'test', '-f', `${dir}/screen.txt`]);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      return;
    }
    try {
      await execFileAsync('tmux', ['set-option', '-t', sessionName, 'window-size', 'manual']);
    } catch {
      // Ignore if set-option fails or older tmux
    }
    // A command that exits at once (an agent missing from the image) leaves its error on the
    // screen instead of closing the session: the login reads it rather than a blank pane.
    try {
      await execFileAsync('tmux', ['set-option', '-t', sessionName, 'remain-on-exit', 'on']);
    } catch {}
  }

  async captureTmuxPane(sessionName: string): Promise<string> {
    const ptyInfo = this.containerPtys.get(sessionName);
    if (ptyInfo) {
      try {
        const { stdout } = await execFileAsync('docker', [
          'exec', '-u', 'runner', ptyInfo.containerName, 'cat', `${ptyInfo.dir}/screen.txt`,
        ]);
        return stdout;
      } catch {
        return '';
      }
    }
    try {
      const { stdout } = await execFileAsync('tmux', [
        'capture-pane',
        '-t',
        sessionName,
        '-p',
        '-S',
        '-1000',
      ]);
      return stdout;
    } catch {
      return '';
    }
  }

  async sendTmuxKeys(sessionName: string, keys: string, literal = false): Promise<void> {
    const ptyInfo = this.containerPtys.get(sessionName);
    if (ptyInfo) {
      const payload = mapKeyToPtyBytes(keys, literal);
      await new Promise<void>((resolve, reject) => {
        const child = spawn('docker', [
          'exec', '-i', '-u', 'runner', ptyInfo.containerName,
          'sh', '-c', 'cat > "$1"', '--', `${ptyInfo.dir}/in.fifo`,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`PTY key send failed (${code}): ${stderr.trim()}`));
        });
        child.stdin?.end(payload);
      });
      return;
    }
    const args = ['send-keys', '-t', sessionName];
    if (literal) {
      args.push('-l', keys);
    } else {
      args.push(keys);
    }
    await execFileAsync('tmux', args);
  }

  async killTmuxSession(sessionName: string): Promise<void> {
    const ptyInfo = this.containerPtys.get(sessionName);
    if (ptyInfo) {
      this.containerPtys.delete(sessionName);
      try {
        await execFileAsync('docker', [
          'exec', '-u', 'runner', ptyInfo.containerName,
          'sh', '-c', 'if [ -f "$1/pid" ]; then kill "$(cat "$1/pid")" 2>/dev/null || true; fi; rm -rf -- "$1"',
          '--', ptyInfo.dir,
        ]);
      } catch {
        // Ignore if container is already gone
      }
      return;
    }
    try {
      await execFileAsync('tmux', ['kill-session', '-t', sessionName]);
    } catch {
      // Ignore if session is already gone
    }
  }

  async readContainerTokenFile(
    containerName: string,
    filePath = '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token'
  ): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['exec', containerName, 'cat', filePath]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  async execInContainer(containerName: string, argv: string[]): Promise<{ code: number; stdout: string }> {
    try {
      const { stdout } = await execFileAsync('docker', ['exec', '-u', 'runner', containerName, ...argv], { timeout: 30_000 });
      return { code: 0, stdout };
    } catch (err) {
      const e = err as { code?: number; stdout?: string };
      return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '' };
    }
  }
}

/** The program a login command runs (`env BROWSER=true codex login` → codex). */
export function loginBinary(command: string): string | null {
  const words = command.trim().split(/\s+/);
  let i = 0;
  if (words[i] === 'env') i++;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  const w = words[i] ?? '';
  return /^[a-z][a-z0-9_-]*$/.test(w) ? w : null;
}

/** The logins run the agent's CLI in the runner image: it has to be built first. */
export const RUNNER_IMAGE_MISSING = 'Falta la imagen del runner: los logins de los agentes se hacen dentro de ella. Constrúyela en Ajustes → Imagen (tarda unos minutos) y vuelve a iniciar sesión';

/** What a login is, per agent: the same container + tmux pilot, different CLI and result. */
/** What a spec may do in the login container besides reading its screen. */
export interface LoginContext {
  exec(argv: string[]): Promise<{ code: number; stdout: string }>;
}

export interface AgentLoginSpec {
  agent: 'agy' | 'claude' | 'codex' | 'copilot' | 'azure';
  /** What runs in the login container's tmux session. */
  command: string;
  /** Before the URL shows: answer the CLI's menus (agy picks «Google OAuth»); throws to fail. */
  onPane(pane: string, send: (keys: string, literal?: boolean) => Promise<void>, first: boolean): Promise<void>;
  /** After the code: the result once ready ({content, email}), null while waiting; throws on failure. */
  collect(pane: string, readTokenFile: () => Promise<string | null>, readFile?: (path: string) => Promise<string | null>, ctx?: LoginContext): Promise<{ content: string; email?: string } | null>;
  /** Ms between typing the code and Enter (claude's TUI takes a paste, then the key). */
  enterDelayMs?: number;
  /** The file `collect`'s readTokenFile reads in the container (default: agy's token). */
  tokenPath?: string;
  /** Before the CLI starts (copilot: settings so it never asks where to store the token). */
  prepare?(ctx: LoginContext): Promise<void>;
  /** Finds what to show the person; default: an OAuth URL with state=. */
  extract?(pane: string): { url: string; user_code?: string } | null;
  /** Device flow: nothing to submit, the result arrives once the person authorizes. */
  device?: boolean;
  /** What submitting does instead of typing the code into the TUI (codex: replay the
   *  browser's callback inside the container). Throws a message for the person. */
  submit?(input: string, ctx: LoginContext): Promise<void>;
  /** The browser comes back to this loopback port and path on this machine (codex's
   *  registered redirect): while waiting, the orchestrator listens there and hands the
   *  return to `submit` itself, so nothing has to be pasted. Paste stays as the fallback. */
  callback?: { port: number; path: string };
}

/** agy (P1): its TUI's «Google OAuth», then the token file it writes. */
export const AGY_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'agy',
  command: 'agy',
  async onPane(pane, send, first) {
    if (first) await send('Escape');
    if (/google oauth/i.test(pane)) {
      await send('1');
      await send('Enter');
    }
  },
  async collect(_pane, readTokenFile) {
    const content = await readTokenFile();
    if (!content) return null;
    let parsed: { id_token_email?: string };
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error('Invalid token file format received from container');
    }
    return { content, email: parsed.id_token_email || 'configured' };
  },
};

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b\([A-Z0-9]/g;

/**
 * The token `claude setup-token` prints, from its screen: the lines between «valid for 1
 * year):» and «Store this token» joined (the TUI wraps it), without the box drawing. Null
 * when it is not there yet. Never logged: callers keep it only as the stored credential.
 */
export function extractClaudeToken(pane: string): string | null {
  const text = pane.replace(ANSI, '').replace(/\r/g, '');
  const start = text.search(/valid\s*for\s*1\s*year\)?:/i);
  if (start === -1) return null;
  const rest = text.slice(start).replace(/^[^\n]*\n?/, '');
  const end = rest.search(/Store\s*this\s*token/i);
  const block = (end === -1 ? rest : rest.slice(0, end)).replace(/[\s│|]+/g, '');
  const m = /sk-ant-oat[A-Za-z0-9_-]+/.exec(block);
  return m ? m[0] : null;
}

/** claude (plan bond-app-claude-agente P2): `claude setup-token` (one-year, inference-only
 *  token, no refresh); the token comes from its screen. */
export const CLAUDE_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'claude',
  command: 'claude setup-token',
  enterDelayMs: 300,
  async onPane(pane) {
    if (/claude: (command )?not found|executable file not found/i.test(pane)) {
      throw new Error('claude no está en la imagen del runner: elígelo en el asistente y reconstruye la imagen');
    }
  },
  async collect(pane) {
    if (/OAuth error|Invalid code|doesn't look like the full code/i.test(pane.replace(ANSI, ''))) {
      throw new Error('Claude rechazó el código: vuelve a empezar el login y pega el código entero (lleva un # en medio)');
    }
    const token = extractClaudeToken(pane);
    return token ? { content: token } : null;
  },
};

/** The address the browser ends on after codex's OAuth: codex's own callback server in the
 *  login container (never published). Only 127.0.0.1/localhost:1455/auth/callback with a
 *  plain query string passes; the result always targets 127.0.0.1. Null otherwise. */
export function codexCallbackUrl(input: string): string | null {
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):1455\/auth\/callback\?([A-Za-z0-9._~%&=+-]{1,4096})$/.exec(String(input ?? '').trim());
  if (!m) return null;
  const q = new URLSearchParams(m[1]);
  if (!q.get('code') || !q.get('state')) return null;
  return `http://127.0.0.1:1455/auth/callback?${m[1]}`;
}

/** codex (plan bond-app-codex-copilot): `codex login` with the browser flow, which works with
 *  personal ChatGPT accounts (the device flow needs a ChatGPT setting they may not have).
 *  The browser ends on 127.0.0.1:1455, unreachable from the host: the person pastes that
 *  address and it is replayed inside the container. The session is ~/.codex/auth.json. */
export const CODEX_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'codex',
  command: 'env BROWSER=true codex login',
  tokenPath: '/home/runner/.codex/auth.json',
  callback: { port: 1455, path: '/auth/callback' },
  async onPane(pane) {
    if (/codex: (command )?not found|executable file not found/i.test(pane)) {
      throw new Error('codex no está en la imagen del runner: añádelo en Ajustes → Agentes y reconstruye la imagen');
    }
  },
  async submit(input, ctx) {
    const url = codexCallbackUrl(input);
    if (!url) {
      throw new Error('Pega la dirección completa a la que te llevó el navegador: empieza por http://127.0.0.1:1455/auth/callback?code=');
    }
    const res = await ctx.exec(['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '20', url]);
    const status = Number(res.stdout.trim());
    if (res.code !== 0 || !(status >= 200 && status < 400)) {
      throw new Error('codex no aceptó esa dirección: puede haber caducado o ser de otro intento; vuelve a empezar el login');
    }
  },
  async collect(pane, readTokenFile) {
    if (/Error logging in|Login failed|state mismatch/i.test(pane.replace(ANSI, ''))) {
      throw new Error('codex no pudo completar el login: vuelve a empezar');
    }
    const content = await readTokenFile();
    if (!content) return null;
    let doc: { tokens?: { refresh_token?: string } };
    try {
      doc = JSON.parse(content);
    } catch {
      return null;
    }
    if (!doc.tokens?.refresh_token) return null;
    return { content, email: credentialAccount('codex', content) ?? 'ChatGPT' };
  },
};

/** copilot (plan bond-app-codex-copilot): `copilot login --device-code`; the person types the
 *  code at github.com/login/device and the token lands in ~/.copilot/config.json (no keyring
 *  in the container, hence storeTokenPlaintext). The token carries the repo scope: accepted
 *  by the user (decision 2026-11-24), Ajustes says so. */
export const COPILOT_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'copilot',
  command: 'copilot login --device-code',
  tokenPath: '/home/runner/.copilot/config.json',
  device: true,
  async prepare(ctx) {
    await ctx.exec(['sh', '-c', 'mkdir -p "$HOME/.copilot" && { [ -f "$HOME/.copilot/settings.json" ] || printf \'{"storeTokenPlaintext": true}\\n\' > "$HOME/.copilot/settings.json"; }']);
  },
  async onPane(pane) {
    if (/copilot: (command )?not found|executable file not found/i.test(pane)) {
      throw new Error('copilot no está en la imagen del runner: añádelo en Ajustes → Agentes y reconstruye la imagen');
    }
  },
  extract(pane) {
    const text = pane.replace(ANSI, '').replace(/\]52;[^\n]*?(?=Failed|To authenticate|$)/g, '');
    const m = /(https:\/\/github\.com\/login\/device)\S*\s+and enter (?:the )?code ([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(text);
    return m ? { url: m[1], user_code: m[2] } : null;
  },
  async collect(pane, readTokenFile) {
    const text = pane.replace(ANSI, '');
    if (/expired|access[_ ]denied|authorization (was )?denied|Error:/i.test(text) && !/Signed in successfully/i.test(text)) {
      throw new Error('GitHub no autorizó el login de copilot (código caducado o denegado): vuelve a empezar');
    }
    // The token file is the proof: `copilot login` exits once signed in, and its tmux
    // session (the pane) goes with it, so «Signed in successfully» may never be read.
    const content = await readTokenFile();
    if (!content || !/"authTokens"/.test(content)) return null;
    return { content, email: credentialAccount('copilot', content) ?? 'GitHub' };
  },
};

/**
 * Issue #4 (P1, D1): the person's Azure session with `az login --use-device-code`. The person
 * opens microsoft.com/devicelogin and types the code; az then writes ~/.azure (the profile
 * with the subscriptions, and the MSAL token cache). Both files are the result (D3), with the
 * default subscription. login_experience_v2 off: az never asks which subscription.
 */
export const AZURE_PROFILE_PATH = '/home/runner/.azure/azureProfile.json';
export const AZURE_MSAL_PATH = '/home/runner/.azure/msal_token_cache.json';

/**
 * The Azure tenant to sign in to (`az login --tenant`): a GUID or a domain such as
 * contoso.onmicrosoft.com. The subscriptions may live in another tenant than the account's
 * own (a guest), and Azure DevOps' PAT is unrelated to it.
 */
export const AZURE_TENANT_RE = /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)$/;

/** `az account tenant list` → [{id, name, domain}] (name: displayName, else the domain). */
export function parseAzureTenants(json: string): Array<{ id: string; name: string; domain: string }> {
  try {
    const list = JSON.parse(json) as Array<{ tenantId?: unknown; displayName?: unknown; defaultDomain?: unknown }>;
    return (Array.isArray(list) ? list : [])
      .filter((t) => typeof t?.tenantId === 'string')
      .map((t) => ({
        id: String(t.tenantId),
        name: typeof t.displayName === 'string' && t.displayName ? t.displayName : typeof t.defaultDomain === 'string' ? t.defaultDomain : '',
        domain: typeof t.defaultDomain === 'string' ? t.defaultDomain : '',
      }));
  } catch {
    return [];
  }
}

export const AZURE_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'azure',
  command: 'az login --use-device-code --output none',
  tokenPath: AZURE_PROFILE_PATH,
  device: true,
  async prepare(ctx) {
    await ctx.exec(['az', 'config', 'set', 'core.login_experience_v2=off', 'core.collect_telemetry=false', 'core.only_show_errors=true']);
  },
  async onPane(pane) {
    if (/az: (command )?not found|executable file not found/i.test(pane)) {
      throw new Error('az (Azure CLI) no está en la imagen del runner: reconstrúyela en Ajustes → Imagen');
    }
  },
  extract(pane) {
    const text = pane.replace(ANSI, '').replace(/\s+/g, ' ');
    const m = /(https:\/\/(?:microsoft\.com\/devicelogin|login\.microsoft(?:online)?\.com\/[\w/.-]*device[\w/.-]*))\S*\s+and enter the code ([A-Z0-9]{6,12})/i.exec(text);
    return m ? { url: m[1], user_code: m[2] } : null;
  },
  async collect(pane, readProfile, readFile, ctx) {
    const text = pane.replace(ANSI, '');
    if (/No subscriptions found/i.test(text)) {
      throw new Error('La cuenta no tiene suscripciones de Azure en ese tenant: bond-app necesita al menos una');
    }
    if (/AADSTS\d+|code (has )?expired|authorization_declined|access_denied/i.test(text)) {
      throw new Error('Azure no autorizó el login (código caducado o denegado): vuelve a empezar');
    }
    // The files are the proof: az exits once signed in and its tmux pane goes with it.
    const profile = (await readProfile())?.replace(/^\uFEFF/, '') ?? null;
    if (!profile || !readFile) return null;
    const subs = azureSubscriptions(profile);
    if (subs.length === 0) return null;
    const msal = await readFile(AZURE_MSAL_PATH);
    if (!msal || !/"RefreshToken"/.test(msal)) return null;
    const chosen = subs.find((x) => x.default) ?? subs[0];
    // The tenants' names for people (the profile may carry only their ids): ask az once, here.
    let tenants: AzureLoginDoc['tenants'];
    if (ctx) {
      try {
        const res = await ctx.exec(['az', 'account', 'tenant', 'list', '--output', 'json', '--only-show-errors']);
        if (res.code === 0) tenants = parseAzureTenants(res.stdout);
      } catch {}
    }
    const doc: AzureLoginDoc = { version: 1, profile, msal, subscription_id: chosen.id, ...(tenants?.length ? { tenants } : {}) };
    return { content: JSON.stringify(doc), email: chosen.user || 'Azure' };
  },
};

export interface AgyLoginManagerOptions {
  driver?: AgyLoginDriver;
  runnerImage: string;
  dataDir: string;
  maxDurationMs?: number;
  /** Which agent this manager logs in (default: agy, as before). */
  spec?: AgentLoginSpec;
  /** Keeps the result for agents other than agy (agy writes its token file in dataDir). */
  onToken?: (content: string) => void;
  /** Overrides spec.callback.port (tests). */
  callbackPort?: number;
  /** The login's program is not in the image (az: the next rebuild should add azure-cli). */
  onMissingBinary?: (bin: string) => void;
}

export class AgyLoginManager {
  private driver: AgyLoginDriver;
  private runnerImage: string;
  private dataDir: string;
  private state: AgyLoginSessionState = { status: 'idle' };
  private activeContainerName: string | null = null;
  private activeSessionName: string | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private maxDurationMs: number;
  private spec: AgentLoginSpec;
  private onToken?: (content: string) => void;
  private onMissingBinary?: (bin: string) => void;
  private callbackServer: http.Server | null = null;
  /** Port the callback listener uses (tests pick a free one). */
  private callbackPort?: number;
  public inMemoryToken: string | null = null;
  /** The agent's last screen, for the trace of a failed login. */
  private lastPane = '';

  constructor(options: AgyLoginManagerOptions) {
    this.driver = options.driver || new DefaultAgyLoginDriver();
    this.runnerImage = options.runnerImage;
    this.dataDir = options.dataDir;
    this.maxDurationMs = options.maxDurationMs ?? 300000; // 5 min default
    this.spec = options.spec ?? AGY_LOGIN_SPEC;
    this.onToken = options.onToken;
    this.callbackPort = options.callbackPort;
    this.onMissingBinary = options.onMissingBinary;
  }

  getStatus(): AgyLoginSessionState {
    return { ...this.state };
  }

  extractOAuthUrl(pane: string): string | null {
    const clean = pane.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    const lines = clean.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const httpIdx = line.indexOf('https://');
      if (httpIdx === -1) continue;

      let candidate = line.slice(httpIdx).trim().split(/\s+/)[0];
      if (!candidate.includes('google.com') && !candidate.includes('oauth')) {
        continue;
      }

      // When the URL fragment appears incomplete (does not contain state=),
      // concatenate following contiguous lines while they contain non-empty content
      let j = i + 1;
      while (
        !candidate.includes('state=') &&
        j < lines.length &&
        lines[j].trim().length > 0 &&
        !lines[j].trim().startsWith('https://') &&
        !lines[j].trim().startsWith('http://') &&
        !/^(?:Enter|Please|Select|Choose|Input|1\.|2\.)/i.test(lines[j].trim())
      ) {
        const nextChunk = lines[j].trim().split(/\s+/)[0];
        candidate += nextChunk;
        j++;
      }

      // Return only complete URLs that contain state=
      if (candidate.includes('state=')) {
        return candidate;
      }
    }

    return null;
  }

  /**
   * `extraArgs` go after the spec's command, already validated by the caller (the Azure
   * login's `--tenant <id or domain>`): never anything the person typed unchecked.
   */
  async start(extraArgs: string[] = []): Promise<AgyLoginSessionState> {
    await this.cancel();

    const id = crypto.randomBytes(4).toString('hex');
    const containerName = `bond-app-${this.spec.agent}-login-${id}`;
    const sessionName = `bond-${this.spec.agent}-login-${id}`;

    this.activeContainerName = containerName;
    this.activeSessionName = sessionName;
    this.state = { status: 'starting' };
    this.lastPane = '';
    this.trace('start', `imagen ${this.runnerImage}, contenedor ${containerName}, máquina ${process.platform}/${process.arch}`);

    this.timeoutTimer = setTimeout(async () => {
      if (this.state.status !== 'success' && this.state.status !== 'idle') {
        await this.handleError(`Login ${this.spec.agent} timed out`);
      }
    }, this.maxDurationMs);

    try {
      await this.driver.spawnContainer(containerName, this.runnerImage);
      // The agent has to be in the image (Ajustes → Agentes picks which go in): say so now,
      // not after two minutes of an empty screen (issue #7).
      const bin = loginBinary(this.spec.command);
      if (bin && this.driver.execInContainer) {
        const has = await this.driver.execInContainer(containerName, ['sh', '-c', 'command -v "$1" >/dev/null 2>&1 || [ -x "$HOME/.local/bin/$1" ]', 'sh', bin]);
        if (has.code !== 0) {
          this.onMissingBinary?.(bin);
          throw new Error(bin === 'az'
            ? 'azure-cli no está en la imagen del runner: la próxima reconstrucción lo incluye. Reconstruye la imagen en Ajustes → Imagen y vuelve a iniciar sesión'
            : `${bin} no está en la imagen del runner: márcalo en Ajustes → Agentes y reconstruye la imagen (Ajustes → Imagen)`);
        }
      }
      if (this.spec.prepare) await this.spec.prepare(this.context(containerName));
      await this.driver.startTmuxSession(sessionName, containerName, [this.spec.command, ...extraArgs].join(' '));
      await this.startPaneWatcher(sessionName, containerName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
  }

  private context(containerName: string): LoginContext {
    return {
      exec: (argv) => {
        if (!this.driver.execInContainer) throw new Error('this login driver cannot run commands in the container');
        return this.driver.execInContainer(containerName, argv);
      },
    };
  }

  private async startPaneWatcher(sessionName: string, containerName: string): Promise<void> {
    let first = true;
    let attempts = 0;
    const maxAttempts = 240; // ~120s at 500ms intervals

    const checkPane = async () => {
      attempts++;
      if (attempts > maxAttempts && this.state.status === 'starting') {
        await this.handleError(`Timeout waiting for ${this.spec.agent} OAuth URL`);
        return;
      }

      try {
        const pane = await this.driver.captureTmuxPane(sessionName);
        if (pane) this.lastPane = pane;
        if (first) {
          first = false;
          await this.spec.onPane(pane, (keys, literal) => this.driver.sendTmuxKeys(sessionName, keys, literal), true);
        }
        if (!pane) return;

        const found: { url: string; user_code?: string } | null = this.spec.extract ? this.spec.extract(pane) : (() => {
          const url = this.extractOAuthUrl(pane);
          return url ? { url } : null;
        })();
        if (found) {
          if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
          }
          this.state = {
            status: 'waiting_code',
            url: found.url,
            ...(found.user_code ? { user_code: found.user_code } : {}),
            ...(this.spec.device ? { device: true } : {}),
          };
          this.trace('url', `${(/^https?:\/\/([^/?#]+)/.exec(found.url) ?? [])[1] ?? '?'}${found.user_code ? ' (código de dispositivo)' : ''}`);
          // Device flow: nothing to paste back; watch for the result right away.
          if (this.spec.device) await this.startTokenFileWatcher(containerName, sessionName);
          // Loopback return (codex): catch it here so nothing has to be pasted.
          if (this.spec.callback && !this.spec.device) {
            const listening = await this.listenForCallback(found.url);
            if (listening && this.state.status === 'waiting_code') this.state = { ...this.state, auto: true };
          }
          return;
        }

        await this.spec.onPane(pane, (keys, literal) => this.driver.sendTmuxKeys(sessionName, keys, literal), false);
      } catch (err: unknown) {
        if (err instanceof Error && this.spec.agent !== 'agy') await this.handleError(err.message);
      }
    };

    await checkPane();
    if (this.state.status === 'starting') {
      this.pollInterval = setInterval(checkPane, 500);
    }
  }

  /**
   * Listens on 127.0.0.1:<callback port> for the browser's return (only the expected path
   * and the `state` of our own authorize URL), answers the browser with a short page and
   * submits it as if pasted. False when the port is taken: the person pastes instead.
   */
  private async listenForCallback(authorizeUrl: string): Promise<boolean> {
    const cb = this.spec.callback!;
    let expectedState: string | null = null;
    try {
      expectedState = new URL(authorizeUrl).searchParams.get('state');
    } catch {}
    if (!expectedState) return false;
    const page = (title: string, body: string) =>
      `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;margin:15vh auto;max-width:32rem;text-align:center"><h2>${title}</h2><p>${body}</p></body>`;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${cb.port}`);
      if (req.method !== 'GET' || url.pathname !== cb.path || url.searchParams.get('state') !== expectedState) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end('not found');
        return;
      }
      const full = `http://127.0.0.1:${cb.port}${url.pathname}${url.search}`;
      this.submitCode(full).then((st) => {
        const ok = st.status !== 'error';
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }).end(ok
          ? page('Listo', 'bond-app ha recibido la autorización. Puedes cerrar esta pestaña y volver a Bond.')
          : page('No se pudo completar', `Vuelve a Bond y empieza el login otra vez. (${st.error ?? 'error'})`));
      }, (err: unknown) => {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' }).end(page('No se pudo completar', String((err as Error).message)));
      });
    });
    const port = this.callbackPort ?? cb.port;
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!ok) return false;
    this.callbackServer = server;
    return true;
  }

  private stopCallbackServer(): void {
    const s = this.callbackServer;
    this.callbackServer = null;
    if (s) {
      // Stop accepting; the browser's request in flight still gets its «Listo» page.
      s.close();
      s.closeIdleConnections?.();
    }
  }

  async submitCode(code: string): Promise<AgyLoginSessionState> {
    if (this.state.status !== 'waiting_code' || !this.activeSessionName || !this.activeContainerName) {
      throw new Error(`No active ${this.spec.agent} login session waiting for code`);
    }
    if (this.spec.device) {
      throw new Error(`${this.spec.agent} no necesita código: autoriza en el enlace y espera`);
    }

    if (!code || typeof code !== 'string' || !code.trim()) {
      throw new Error('Invalid authorization code');
    }

    this.state = {
      status: 'authenticating',
      url: this.state.url,
    };

    const sessionName = this.activeSessionName;
    const containerName = this.activeContainerName;

    try {
      if (this.spec.submit) {
        await this.spec.submit(code.trim(), this.context(containerName));
      } else {
        await this.driver.sendTmuxKeys(sessionName, code.trim(), true);
        if (this.spec.enterDelayMs) await new Promise((r) => setTimeout(r, this.spec.enterDelayMs));
        await this.driver.sendTmuxKeys(sessionName, 'Enter');
      }
      await this.startTokenFileWatcher(containerName, sessionName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
  }

  private async startTokenFileWatcher(containerName: string, sessionName: string): Promise<void> {
    let attempts = 0;
    // A device flow waits for the person (the overall timeout bounds it); a code is quick.
    const maxAttempts = this.spec.device ? Number.POSITIVE_INFINITY : 60;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    const checkToken = async () => {
      if (this.state.status !== 'authenticating' && this.state.status !== 'waiting_code') return;
      attempts++;
      if (attempts > maxAttempts) {
        await this.handleError(`Timeout waiting for ${this.spec.agent} authentication to complete`);
        return;
      }

      try {
        const pane = this.spec.agent === 'agy' ? '' : await this.driver.captureTmuxPane(sessionName);
        if (pane) this.lastPane = pane;
        let result: { content: string; email?: string } | null;
        try {
          result = await this.spec.collect(
            pane,
            () => this.driver.readContainerTokenFile(containerName, this.spec.tokenPath),
            (file) => this.driver.readContainerTokenFile(containerName, file),
            this.driver.execInContainer ? this.context(containerName) : undefined,
          );
        } catch (err: unknown) {
          await this.handleError((err as Error).message);
          return;
        }
        if (!result) return;
        if (this.pollInterval) {
          clearInterval(this.pollInterval);
          this.pollInterval = null;
        }

        if (this.spec.agent === 'agy') {
          const destPath = path.join(this.dataDir, 'antigravity-oauth-token');
          if (this.dataDir !== ':memory:') {
            fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(destPath, result.content, { mode: 0o600 });
            restrictPathSync(destPath, 0o600);
          } else {
            this.inMemoryToken = result.content;
          }
        } else if (this.onToken) {
          this.onToken(result.content);
        } else {
          this.inMemoryToken = result.content;
        }

        await this.cleanupResources();

        this.state = {
          status: 'success',
          email: result.email,
        };
        this.trace('success');
      } catch {}
    };

    await checkToken();
    if (this.state.status === 'authenticating' || (this.spec.device && this.state.status === 'waiting_code')) {
      this.pollInterval = setInterval(checkToken, 500);
    }
  }

  private async cleanupResources(): Promise<void> {
    this.stopCallbackServer();
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const sess = this.activeSessionName;
    const cont = this.activeContainerName;
    this.activeSessionName = null;
    this.activeContainerName = null;

    if (sess) {
      await this.driver.killTmuxSession(sess);
    }
    if (cont) {
      await this.driver.removeContainer(cont);
    }
  }

  async cancel(): Promise<AgyLoginSessionState> {
    await this.cleanupResources();
    this.state = { status: 'idle' };
    return this.getStatus();
  }

  async finish(): Promise<AgyLoginSessionState> {
    await this.cleanupResources();
    const result = { ...this.state };
    this.state = { status: 'idle' };
    return result;
  }

  /**
   * The login's trace for `bond-orchestrator diagnose` (issue: logins timing out on a Mac with no clue):
   * <dataDir>/login-<agent>.log, 0600, appended. On a failure, the end of the agent's screen,
   * without OAuth codes, tokens or keys. Never throws.
   */
  private trace(event: string, detail = '', withPane = false): void {
    if (!this.dataDir || this.dataDir === ':memory:') return;
    try {
      const lines = [`${new Date().toISOString()} ${this.spec.agent} ${event}${detail ? `: ${detail}` : ''}`];
      if (withPane && this.lastPane) {
        const screen = this.lastPane
          .replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, '')
          .split('\n').slice(-60).join('\n')
          .replace(/([?&](?:code|token|access_token|id_token|refresh_token)=)[^&\s]+/gi, '$1***')
          .replace(/\b(?:sk-|gh[pousr]_|github_pat_|ya29\.)[A-Za-z0-9._-]{12,}/g, '***')
          .replace(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '***');
        lines.push('--- pantalla del agente (final) ---', screen, '---');
      }
      const file = path.join(this.dataDir, `login-${this.spec.agent}.log`);
      fs.appendFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
      restrictPathSync(file, 0o600);
    } catch {}
  }

  private async handleError(message: string): Promise<void> {
    this.trace('error', message, true);
    await this.cleanupResources();
    this.state = {
      status: 'error',
      error: message,
    };
  }
}
