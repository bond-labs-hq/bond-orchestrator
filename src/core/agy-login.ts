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
  startTmuxSession(sessionName: string, containerName: string): Promise<void>;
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

  async startTmuxSession(sessionName: string, containerName: string): Promise<void> {
    await execFileAsync('tmux', [
      'new-session',
      '-d',
      '-x',
      '512',
      '-y',
      '60',
      '-s',
      sessionName,
      `docker exec -it -u runner ${containerName} agy`,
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

export interface AgyLoginManagerOptions {
  driver?: AgyLoginDriver;
  runnerImage: string;
  dataDir: string;
  maxDurationMs?: number;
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
  public inMemoryToken: string | null = null;

  constructor(options: AgyLoginManagerOptions) {
    this.driver = options.driver || new DefaultAgyLoginDriver();
    this.runnerImage = options.runnerImage;
    this.dataDir = options.dataDir;
    this.maxDurationMs = options.maxDurationMs ?? 300000; // 5 min default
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

      // Check if candidate wraps onto following contiguous lines without leading whitespace
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j].length > 0 &&
        !/^\s/.test(lines[j]) &&
        !lines[j].startsWith('https://') &&
        !lines[j].startsWith('http://') &&
        !/^(?:Enter|Please|Select|Choose|Input|1\.|2\.)/i.test(lines[j]) &&
        /^[a-zA-Z0-9\-._~:/?#\[\]@!$&'()*+,;%=]+$/.test(lines[j]) &&
        (!candidate.includes('redirect_uri=') || !candidate.includes('state='))
      ) {
        candidate += lines[j];
        j++;
      }

      // Check if URL appears complete (e.g. contains client_id and redirect_uri / state)
      if (
        candidate.includes('client_id=') &&
        (candidate.includes('redirect_uri=') || candidate.includes('state='))
      ) {
        return candidate;
      }

      if (candidate.includes('redirect_uri=') || candidate.includes('state=')) {
        return candidate;
      }
    }

    const matches = clean.match(/https:\/\/[^\s"'<>\\]+/g);
    if (!matches) return null;
    for (const url of matches) {
      if (url.includes('google.com') || url.includes('oauth')) {
        return url;
      }
    }
    return matches[0] || null;
  }

  async start(): Promise<AgyLoginSessionState> {
    await this.cancel();

    const id = crypto.randomBytes(4).toString('hex');
    const containerName = `bond-app-agy-login-${id}`;
    const sessionName = `bond-agy-login-${id}`;

    this.activeContainerName = containerName;
    this.activeSessionName = sessionName;
    this.state = { status: 'starting' };

    this.timeoutTimer = setTimeout(async () => {
      if (this.state.status !== 'success' && this.state.status !== 'idle') {
        await this.handleError('Login agy timed out');
      }
    }, this.maxDurationMs);

    try {
      await this.driver.spawnContainer(containerName, this.runnerImage);
      await this.driver.startTmuxSession(sessionName, containerName);
      await this.startPaneWatcher(sessionName, containerName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
  }

  private async startPaneWatcher(sessionName: string, containerName: string): Promise<void> {
    let sentOption = false;
    let attempts = 0;
    const maxAttempts = 100;

    const checkPane = async () => {
      attempts++;
      if (attempts > maxAttempts && this.state.status === 'starting') {
        await this.handleError('Timeout waiting for agy OAuth URL');
        return;
      }

      try {
        const pane = await this.driver.captureTmuxPane(sessionName);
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

        if (
          !sentOption &&
          (pane.includes('Google OAuth') ||
            pane.includes('Select an authentication') ||
            pane.includes('Choose authentication') ||
            pane.includes('1.'))
        ) {
          sentOption = true;
          await this.driver.sendTmuxKeys(sessionName, '1');
          await this.driver.sendTmuxKeys(sessionName, 'Enter');
        }
      } catch {}
    };

    await checkPane();
    if (this.state.status === 'starting') {
      this.pollInterval = setInterval(checkPane, 300);
    }
  }

  async submitCode(code: string): Promise<AgyLoginSessionState> {
    if (this.state.status !== 'waiting_code' || !this.activeSessionName || !this.activeContainerName) {
      throw new Error('No active agy login session waiting for code');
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
      await this.driver.sendTmuxKeys(sessionName, 'Enter');
      await this.startTokenFileWatcher(containerName);
    } catch (err: unknown) {
      await this.handleError((err as Error).message);
    }

    return this.getStatus();
  }

  private async startTokenFileWatcher(containerName: string): Promise<void> {
    let attempts = 0;
    const maxAttempts = 60;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    const checkToken = async () => {
      attempts++;
      if (attempts > maxAttempts) {
        await this.handleError('Timeout waiting for agy authentication to complete');
        return;
      }

      try {
        const content = await this.driver.readContainerTokenFile(containerName);
        if (content) {
          if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
          }

          let parsed: { id_token_email?: string; token?: string; auth_method?: string };
          try {
            parsed = JSON.parse(content);
          } catch {
            await this.handleError('Invalid token file format received from container');
            return;
          }

          const email = parsed.id_token_email || 'configured';

          const destPath = path.join(this.dataDir, 'antigravity-oauth-token');
          if (this.dataDir !== ':memory:') {
            fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(destPath, content, { mode: 0o600 });
            fs.chmodSync(destPath, 0o600);
          } else {
            this.inMemoryToken = content;
          }

          await this.cleanupResources();

          this.state = {
            status: 'success',
            email,
          };
        }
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
