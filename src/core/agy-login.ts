import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AgyLoginSessionState, AgyLoginStatus } from '../types.ts';

const execFileAsync = promisify(execFile);

export interface AgyLoginDriver {
  spawnContainer(containerName: string, image: string): Promise<void>;
  removeContainer(containerName: string): Promise<void>;
  /** `command` runs in the login container as runner (default: agy). */
  startTmuxSession(sessionName: string, containerName: string, command?: string): Promise<void>;
  captureTmuxPane(sessionName: string): Promise<string>;
  sendTmuxKeys(sessionName: string, keys: string, literal?: boolean): Promise<void>;
  killTmuxSession(sessionName: string): Promise<void>;
  readContainerTokenFile(containerName: string): Promise<string | null>;
}

export class DefaultAgyLoginDriver implements AgyLoginDriver {
  async spawnContainer(containerName: string, image: string): Promise<void> {
    await execFileAsync('docker', [
      'run',
      '-d',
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
    try {
      await execFileAsync('tmux', ['set-option', '-t', sessionName, 'window-size', 'manual']);
    } catch {
      // Ignore if set-option fails or older tmux
    }
  }

  async captureTmuxPane(sessionName: string): Promise<string> {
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
    const args = ['send-keys', '-t', sessionName];
    if (literal) {
      args.push('-l', keys);
    } else {
      args.push(keys);
    }
    await execFileAsync('tmux', args);
  }

  async killTmuxSession(sessionName: string): Promise<void> {
    try {
      await execFileAsync('tmux', ['kill-session', '-t', sessionName]);
    } catch {
      // Ignore if session is already gone
    }
  }

  async readContainerTokenFile(containerName: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('docker', [
        'exec',
        containerName,
        'cat',
        '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token',
      ]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
}

/** What a login is, per agent: the same container + tmux pilot, different CLI and result. */
export interface AgentLoginSpec {
  agent: 'agy' | 'claude';
  /** What runs in the login container's tmux session. */
  command: string;
  /** Before the URL shows: answer the CLI's menus (agy picks «Google OAuth»); throws to fail. */
  onPane(pane: string, send: (keys: string, literal?: boolean) => Promise<void>, first: boolean): Promise<void>;
  /** After the code: the result once ready ({content, email}), null while waiting; throws on failure. */
  collect(pane: string, readTokenFile: () => Promise<string | null>): Promise<{ content: string; email?: string } | null>;
  /** Ms between typing the code and Enter (claude's TUI takes a paste, then the key). */
  enterDelayMs?: number;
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

export interface AgyLoginManagerOptions {
  driver?: AgyLoginDriver;
  runnerImage: string;
  dataDir: string;
  maxDurationMs?: number;
  /** Which agent this manager logs in (default: agy, as before). */
  spec?: AgentLoginSpec;
  /** Keeps the result for agents other than agy (agy writes its token file in dataDir). */
  onToken?: (content: string) => void;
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
  public inMemoryToken: string | null = null;

  constructor(options: AgyLoginManagerOptions) {
    this.driver = options.driver || new DefaultAgyLoginDriver();
    this.runnerImage = options.runnerImage;
    this.dataDir = options.dataDir;
    this.maxDurationMs = options.maxDurationMs ?? 300000; // 5 min default
    this.spec = options.spec ?? AGY_LOGIN_SPEC;
    this.onToken = options.onToken;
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

  async start(): Promise<AgyLoginSessionState> {
    await this.cancel();

    const id = crypto.randomBytes(4).toString('hex');
    const containerName = `bond-app-${this.spec.agent}-login-${id}`;
    const sessionName = `bond-${this.spec.agent}-login-${id}`;

    this.activeContainerName = containerName;
    this.activeSessionName = sessionName;
    this.state = { status: 'starting' };

    this.timeoutTimer = setTimeout(async () => {
      if (this.state.status !== 'success' && this.state.status !== 'idle') {
        await this.handleError(`Login ${this.spec.agent} timed out`);
      }
    }, this.maxDurationMs);

    try {
      await this.driver.spawnContainer(containerName, this.runnerImage);
      await this.driver.startTmuxSession(sessionName, containerName, this.spec.command);
      await this.startPaneWatcher(sessionName, containerName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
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
        if (first) {
          first = false;
          await this.spec.onPane(pane, (keys, literal) => this.driver.sendTmuxKeys(sessionName, keys, literal), true);
        }
        if (!pane) return;

        const url = this.extractOAuthUrl(pane);
        if (url) {
          if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
          }
          this.state = {
            status: 'waiting_code',
            url,
          };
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

  async submitCode(code: string): Promise<AgyLoginSessionState> {
    if (this.state.status !== 'waiting_code' || !this.activeSessionName || !this.activeContainerName) {
      throw new Error(`No active ${this.spec.agent} login session waiting for code`);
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
      await this.driver.sendTmuxKeys(sessionName, code.trim(), true);
      if (this.spec.enterDelayMs) await new Promise((r) => setTimeout(r, this.spec.enterDelayMs));
      await this.driver.sendTmuxKeys(sessionName, 'Enter');
      await this.startTokenFileWatcher(containerName, sessionName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
  }

  private async startTokenFileWatcher(containerName: string, sessionName: string): Promise<void> {
    let attempts = 0;
    const maxAttempts = 60;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    const checkToken = async () => {
      attempts++;
      if (attempts > maxAttempts) {
        await this.handleError(`Timeout waiting for ${this.spec.agent} authentication to complete`);
        return;
      }

      try {
        const pane = this.spec.agent === 'agy' ? '' : await this.driver.captureTmuxPane(sessionName);
        let result: { content: string; email?: string } | null;
        try {
          result = await this.spec.collect(pane, () => this.driver.readContainerTokenFile(containerName));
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
            fs.chmodSync(destPath, 0o600);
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
      } catch {}
    };

    await checkToken();
    if (this.state.status === 'authenticating') {
      this.pollInterval = setInterval(checkToken, 500);
    }
  }

  private async cleanupResources(): Promise<void> {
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

  private async handleError(message: string): Promise<void> {
    await this.cleanupResources();
    this.state = {
      status: 'error',
      error: message,
    };
  }
}
