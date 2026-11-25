import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  HERDR_APP_MANIFEST_URL,
  HERDR_CORE_MANIFEST_URL,
  NPM_PUBLIC_REGISTRY_ARG,
  readSetupRecord,
  runSetup,
  type FetchLike,
  type SetupDeps,
} from '../../src/core/setup-install.ts';
import { runCli } from '../../src/cli.ts';
import type { CommandOutput } from '../../src/core/doctor.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-app.js');

function okCmd(stdout: string): CommandOutput {
  return { ok: true, stdout, stderr: '' };
}

function failCmd(stderr = '', error = 'failed'): CommandOutput {
  return { ok: false, stdout: '', stderr, error };
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createTestTarGz(workDir: string, archiveName: string, files: Record<string, string>): Buffer {
  const stage = path.join(workDir, `stage-${archiveName}`);
  fs.mkdirSync(stage, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(stage, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, { mode: 0o755 });
  }
  const outTar = path.join(workDir, archiveName);
  execFileSync('tar', ['-czf', outTar, '-C', stage, ...fs.readdirSync(stage)]);
  return fs.readFileSync(outTar);
}

describe('bond-app setup (P2)', () => {
  let tmpDir: string;
  let homeDir: string;
  let dataDir: string;
  let herdrAppHome: string;
  let xdgDataHome: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-setup-test-'));
    homeDir = path.join(tmpDir, 'home');
    dataDir = path.join(homeDir, '.bond-app');
    herdrAppHome = path.join(homeDir, '.config', 'herdr-app');
    xdgDataHome = path.join(homeDir, '.local', 'share');
    fs.mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function baseDeps(overrides: Partial<SetupDeps> = {}): SetupDeps {
    const logs: string[] = [];
    return {
      homeDir,
      dataDir,
      herdrAppHome,
      xdgDataHome,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '22.15.0',
      pathEnv: '/usr/local/bin:/usr/bin',
      isTTY: false,
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
      openHerdrApp: async () => {},
      now: () => new Date('2026-11-25T16:00:00.000Z'),
      doctorDeps: {
        expectedRecipeHash: () => 'deadbeef01234567',
        getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
        checkHealth: async () => ({ ok: false }),
        fetchSetupState: async () => null,
      },
      ...overrides,
    };
  }

  it('stops on missing Node >= 22.15 or unusable Docker without sudo or downloads', async () => {
    let fetched = false;
    const logs: string[] = [];

    const noNode = await runSetup({
      deps: baseDeps({
        nodeVersion: '20.11.0',
        log: (l) => logs.push(l),
        fetch: async () => {
          fetched = true;
          throw new Error('should not fetch');
        },
        runCommand: async () => failCmd('not found'),
      }),
    });
    assert.strictEqual(noNode.ok, false);
    assert.strictEqual(fetched, false);
    assert.ok(logs.some((l) => l.includes('✗ Node.js') && l.includes('< 22.15.0')));

    const dockerLogs: string[] = [];
    const noDocker = await runSetup({
      deps: baseDeps({
        platform: 'darwin',
        arch: 'arm64',
        log: (l) => dockerLogs.push(l),
        fetch: async () => {
          fetched = true;
          throw new Error('should not fetch');
        },
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return failCmd('Cannot connect to the Docker daemon');
          return failCmd('unexpected');
        },
      }),
    });
    assert.strictEqual(noDocker.ok, false);
    assert.strictEqual(fetched, false);
    assert.ok(dockerLogs.some((l) => l.includes('✗ Docker')));
    assert.ok(dockerLogs.some((l) => l.includes('open -a Docker')));
  });

  it('downloads herdr-app and hc, verifies sha256, extracts, installs npm/mods/token, opens herdr-app, writes setup.json, and is idempotent', async () => {
    const archiveWork = path.join(tmpDir, 'archives');
    fs.mkdirSync(archiveWork, { recursive: true });

    const herdrAppTar = createTestTarGz(archiveWork, 'herdr-app.tar.gz', {
      'herdr-app/herdr-app': '#!/bin/sh\necho "herdr-app 0.1.18"\n',
      'herdr-app/LICENSE': 'MIT\n',
    });
    const hcTar = createTestTarGz(archiveWork, 'herdr-core.tar.gz', {
      'herdr-core': '#!/bin/sh\necho "hc 0.1.22"\n',
      LICENSE: 'MIT\n',
    });

    const fetchCalls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      fetchCalls.push(url);
      if (url === HERDR_APP_MANIFEST_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '0.1.18',
            targets: {
              'linux-x86_64': {
                url: 'https://releases.herdr.dev/app/0.1.18/herdr-app-linux-x86_64.tar.gz',
                sha256: sha256Hex(herdrAppTar),
              },
            },
          }),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (url === HERDR_CORE_MANIFEST_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '0.1.22',
            targets: {
              'linux-x86_64': {
                url: 'https://releases.herdr.dev/core/0.1.22/herdr-core-linux-x86_64.tar.gz',
                sha256: sha256Hex(hcTar),
              },
            },
          }),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      if (url.endsWith('herdr-app-linux-x86_64.tar.gz')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () => Uint8Array.from(herdrAppTar).buffer,
        };
      }
      if (url.endsWith('herdr-core-linux-x86_64.tar.gz')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () => Uint8Array.from(hcTar).buffer,
        };
      }
      return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    };

    const commandsRun: Array<{ cmd: string; args: string[] }> = [];
    let bondInstalled = false;
    let bondAppInstalled = false;
    let openedHome: string | null | undefined;
    const logs: string[] = [];

    const deps = baseDeps({
      fetch: fakeFetch,
      log: (l) => logs.push(l),
      openHerdrApp: async (opts) => {
        openedHome = opts.home;
      },
      runCommand: async (cmd, args) => {
        commandsRun.push({ cmd, args });
        if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
        if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
        if (cmd === 'docker' && args[0] === 'image') return failCmd('No such image');
        if (cmd === 'tar') {
          execFileSync('tar', args);
          return okCmd('');
        }
        if (cmd === 'herdr-app' || cmd.endsWith('/herdr-app')) {
          const bin = path.join(homeDir, '.local', 'bin', 'herdr-app');
          return fs.existsSync(bin) ? okCmd('herdr-app 0.1.18') : failCmd('not found');
        }
        if (cmd === 'hc' || cmd.endsWith('/hc')) {
          const bin = path.join(homeDir, '.local', 'bin', 'hc');
          return fs.existsSync(bin) ? okCmd('hc 0.1.22') : failCmd('not found');
        }
        if (cmd === 'bond') {
          return bondInstalled ? okCmd('bond 1.16.8') : failCmd('not found');
        }
        if (cmd === 'bond-app') {
          return bondAppInstalled ? okCmd('0.1.6') : failCmd('not found');
        }
        if (cmd === 'npm' && args[0] === 'install') {
          if (args.some((a) => a.startsWith('@jmanuelcorral/bond@'))) bondInstalled = true;
          if (args.some((a) => a.startsWith('@jmanuelcorral/bond-app@'))) bondAppInstalled = true;
          return okCmd('added 1 package');
        }
        if (cmd === 'gh') return failCmd('not found');
        return failCmd(`unexpected: ${cmd}`);
      },
    });

    const res = await runSetup({ yes: true, deps });
    assert.strictEqual(res.ok, true);
    assert.ok(res.record);
    assert.strictEqual(res.record.herdr_app, '0.1.18');
    assert.strictEqual(res.record.hc, '0.1.22');
    assert.strictEqual(res.record.bond, '1.16.8');
    assert.strictEqual(res.record.platform, 'linux');

    // Extracted binaries & symlinks
    const installedHerdrApp = path.join(homeDir, '.local', 'share', 'herdr-app', 'herdr-app');
    const herdrAppLink = path.join(homeDir, '.local', 'bin', 'herdr-app');
    assert.ok(fs.existsSync(installedHerdrApp));
    assert.strictEqual(fs.readlinkSync(herdrAppLink), installedHerdrApp);

    const installedCore = path.join(homeDir, '.local', 'bin', 'herdr-core');
    const hcLink = path.join(homeDir, '.local', 'bin', 'hc');
    assert.ok(fs.existsSync(installedCore));
    assert.strictEqual(fs.readlinkSync(hcLink), 'herdr-core');

    // PATH warning since ~/.local/bin was not in pathEnv
    assert.ok(logs.some((l) => l.includes('PATH') && l.includes('.local/bin')));

    // npm install used public registry
    const npmCalls = commandsRun.filter((c) => c.cmd === 'npm');
    assert.strictEqual(npmCalls.length, 2);
    assert.ok(npmCalls.every((c) => c.args.includes(NPM_PUBLIC_REGISTRY_ARG)));

    // Never ran docker build (D5)
    assert.ok(!commandsRun.some((c) => c.cmd === 'docker' && c.args.includes('build')));
    assert.ok(logs.some((l) => l.includes('Runner image') && l.includes('wizard')));

    // Layout, mods, themes & launcher installed
    assert.ok(fs.existsSync(path.join(herdrAppHome, 'layouts', 'bond.json')));
    assert.ok(fs.existsSync(path.join(herdrAppHome, 'mods', 'bond-board', '.bond-app')));
    assert.ok(fs.existsSync(path.join(xdgDataHome, 'applications', 'bond-app.desktop')));

    // Data dir 0700 & token 0600 & setup.json
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.strictEqual(fs.statSync(path.join(dataDir, 'token')).mode & 0o777, 0o600);
    }
    assert.strictEqual(openedHome, herdrAppHome);
    assert.deepStrictEqual(readSetupRecord(dataDir), res.record);

    // Idempotency: second run fetches nothing, installs nothing, keeps setup.json timestamp
    fetchCalls.length = 0;
    commandsRun.length = 0;
    const res2 = await runSetup({
      noLauncher: true,
      deps: {
        ...deps,
        now: () => new Date('2026-11-26T00:00:00.000Z'),
      },
    });
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(fetchCalls.length, 0);
    assert.ok(!commandsRun.some((c) => c.cmd === 'npm'));
    assert.strictEqual(readSetupRecord(dataDir)!.at, '2026-11-25T16:00:00.000Z');
  });

  it('aborts on sha256 mismatch without touching existing installed binary', { skip: process.platform === 'win32' }, async () => {
    const existingDir = path.join(homeDir, '.local', 'share', 'herdr-app');
    const binDir = path.join(homeDir, '.local', 'bin');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const existingBin = path.join(existingDir, 'herdr-app');
    fs.writeFileSync(existingBin, 'ORIGINAL_BINARY', { mode: 0o755 });
    fs.symlinkSync(existingBin, path.join(binDir, 'herdr-app'));

    const archiveWork = path.join(tmpDir, 'bad-archives');
    fs.mkdirSync(archiveWork, { recursive: true });
    const badTar = createTestTarGz(archiveWork, 'herdr-app-bad.tar.gz', {
      'herdr-app/herdr-app': 'TAMPERED_BINARY',
    });

    const res = await runSetup({
      deps: baseDeps({
        fetch: async (url) => {
          if (url === HERDR_APP_MANIFEST_URL) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                version: '0.1.18',
                targets: {
                  'linux-x86_64': {
                    url: 'https://releases.herdr.dev/app/0.1.18/herdr-app.tar.gz',
                    sha256: '0'.repeat(64),
                  },
                },
              }),
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({}),
            arrayBuffer: async () => Uint8Array.from(badTar).buffer,
          };
        },
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
          if (cmd === 'herdr-app' || cmd.endsWith('/herdr-app')) return okCmd('herdr-app 0.1.10');
          return failCmd('unexpected');
        },
      }),
    });

    assert.strictEqual(res.ok, false);
    assert.match(res.steps.find((s) => s.id === 'herdr-app')!.detail, /sha256 mismatch/);
    assert.strictEqual(fs.readFileSync(existingBin, 'utf8'), 'ORIGINAL_BINARY');
  });

  it('supports --dry-run without writing files', async () => {
    const res = await runSetup({
      dryRun: true,
      deps: baseDeps({
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return failCmd('no image');
          if (cmd === 'herdr-app') return okCmd('herdr-app 0.1.18');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd('bond 1.16.8');
          if (cmd === 'bond-app') return okCmd('0.1.6');
          return failCmd('not found');
        },
      }),
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.dryRun, true);
    assert.ok(!fs.existsSync(path.join(dataDir, 'setup.json')));
    assert.ok(!fs.existsSync(path.join(dataDir, 'token')));
    assert.ok(!fs.existsSync(path.join(herdrAppHome, 'layouts', 'bond.json')));
  });

  it('first-run bare invocation warns in non-TTY and prompts in TTY without running unconfirmed', async () => {
    const nonTtyLogs: string[] = [];
    const codeNonTty = await runCli([], baseDeps({ isTTY: false, log: (l) => nonTtyLogs.push(l) }));
    assert.strictEqual(codeNonTty, 0);
    assert.ok(nonTtyLogs.some((l) => l.includes('bond-app setup')));
    assert.strictEqual(readSetupRecord(dataDir), null);

    // TTY decline
    const codeDecline = await runCli(
      [],
      baseDeps({
        isTTY: true,
        prompt: async () => 'n',
      })
    );
    assert.strictEqual(codeDecline, 0);
    assert.strictEqual(readSetupRecord(dataDir), null);

    // TTY accept
    const codeAccept = await runCli(
      [],
      baseDeps({
        isTTY: true,
        prompt: async () => 'y',
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
          if (cmd === 'herdr-app') return okCmd('herdr-app 0.1.18');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd('bond 1.16.8');
          if (cmd === 'bond-app') return okCmd('0.1.6');
          return failCmd('not found');
        },
      })
    );
    assert.strictEqual(codeAccept, 0);
    assert.ok(readSetupRecord(dataDir));
  });

  it('exposes setup --help via bin/bond-app.js (npx entrypoint)', () => {
    const res = spawnSync(process.execPath, [binScript, 'setup', '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage: bond-app setup/);
    assert.match(res.stdout, /--yes/);
    assert.match(res.stdout, /--no-launcher/);
    assert.match(res.stdout, /--dry-run/);
  });
});
