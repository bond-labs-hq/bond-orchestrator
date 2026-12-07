import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BOND_APP_MANIFEST_URL,
  HERDR_CORE_MANIFEST_URL,
  LEGACY_BOND_PACKAGE,
  LEGACY_ORCHESTRATOR_PACKAGE,
  NPM_PUBLIC_REGISTRY_ARG,
  ORCHESTRATOR_REGISTRY_ARG,
  addDirToWindowsUserPath,
  readSetupRecord,
  runSetup,
  runUninstall,
  runUpdate,
  type FetchLike,
  type SetupDeps,
} from '../../src/core/setup-install.ts';
import { removeLegacyApp } from '../../src/core/legacy-ui.ts';
import { runCli } from '../../src/cli.ts';
import type { CommandOutput } from '../../src/core/doctor.ts';
import { readBondVersionFromEnv } from '../../src/core/doctor.ts';
/** bond's pin in runner/versions.env: the minimum setup and doctor ask for. */
const BOND_PIN = readBondVersionFromEnv();
/**
 * What versions up to 0.3.30 left in a herdr-app home and the XDG data dir: two marked mods,
 * the layout and a theme they hashed, and the «bond» launcher with its manifest.
 */
function oldInstall(home: string, dataHome: string): void {
  const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
  const marker = JSON.stringify({ installed_by: 'bond-app', layout_sha256: sha('{}'), themes_sha256: { 'bond-dark.json': sha('{"d":1}') } });
  for (const mod of ['bond-board', 'bond-settings']) {
    fs.mkdirSync(path.join(home, 'mods', mod), { recursive: true });
    fs.writeFileSync(path.join(home, 'mods', mod, '.bond-app'), marker);
  }
  fs.mkdirSync(path.join(home, 'layouts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'layouts', 'bond.json'), '{}');
  fs.mkdirSync(path.join(home, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(home, 'themes', 'bond-dark.json'), '{"d":1}');
  const files: Record<string, string> = {};
  for (const f of [path.join(dataHome, 'applications', 'bond-app.desktop'), path.join(dataHome, 'bond-app', 'bond-launch')]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'old');
    files[f] = sha('old');
  }
  fs.writeFileSync(path.join(dataHome, 'bond-app', '.installed'), JSON.stringify({ installed_by: 'bond-app', files }));
}

/** What `npm ls -g --json <pkg>` prints with bond-app at `version` in the global install. */
const npmLsGlobal = (version: string) => JSON.stringify({ dependencies: { '@bond-labs-hq/bond-orchestrator': { version } } });

/** The package's own version: a faked installed bond-app is never older than this checkout. */
const PKG_VERSION: string = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-orchestrator.js');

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
  let appHome: string;
  let xdgDataHome: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-setup-test-'));
    homeDir = path.join(tmpDir, 'home');
    dataDir = path.join(homeDir, '.bond-app');
    herdrAppHome = path.join(homeDir, '.config', 'herdr-app');
    appHome = path.join(homeDir, '.config', 'bond-app');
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
      appHome,
      appInstallDir: path.join(xdgDataHome, 'bond-app'),
      legacyHerdrAppHome: herdrAppHome,
      xdgDataHome,
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '22.15.0',
      pathEnv: '/usr/local/bin:/usr/bin',
      isTTY: false,
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
      openBondApp: async () => {},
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

  it('downloads Bond and hc, verifies sha256, extracts, installs npm/token, cleans up the old herdr-app integration, opens Bond, writes setup.json, and is idempotent', async () => {
    const archiveWork = path.join(tmpDir, 'archives');
    fs.mkdirSync(archiveWork, { recursive: true });

    const bondAppTar = createTestTarGz(archiveWork, 'bond-app.tar.gz', {
      'bond-app/bond-app': '#!/bin/sh\necho "bond-app 1.0.0"\n',
      'bond-app/bond-app.svg': '<svg/>\n',
    });
    const hcTar = createTestTarGz(archiveWork, 'herdr-core.tar.gz', {
      'herdr-core': '#!/bin/sh\necho "hc 0.1.22"\n',
      LICENSE: 'MIT\n',
    });

    const fetchCalls: string[] = [];
    const fakeFetch: FetchLike = async (url) => {
      fetchCalls.push(url);
      if (url === BOND_APP_MANIFEST_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '1.0.0',
            targets: {
              'linux-x86_64': {
                url: 'https://github.com/bond-labs-hq/bond-app/releases/download/v1.0.0/bond-app-linux-x86_64.tar.gz',
                sha256: sha256Hex(bondAppTar),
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
      if (url.endsWith('bond-app-linux-x86_64.tar.gz')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          arrayBuffer: async () => Uint8Array.from(bondAppTar).buffer,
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
      openBondApp: async (opts) => {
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
        if (cmd === 'bond-app' || cmd.endsWith('/bond-app')) {
          const bin = path.join(homeDir, '.local', 'bin', 'bond-app');
          return fs.existsSync(bin) ? okCmd('bond-app 1.0.0') : failCmd('not found');
        }
        if (cmd === 'hc' || cmd.endsWith('/hc')) {
          const bin = path.join(homeDir, '.local', 'bin', 'hc');
          return fs.existsSync(bin) ? okCmd('hc 0.1.22') : failCmd('not found');
        }
        if (cmd === 'bond') {
          return bondInstalled ? okCmd(`bond ${BOND_PIN}`) : failCmd('not found');
        }
        if (cmd === 'npm' && args[0] === 'ls') return okCmd(bondAppInstalled ? npmLsGlobal(PKG_VERSION) : '{}');
        if (cmd === 'npm' && args[0] === 'install') {
          if (args.some((a) => a.startsWith('@bond-labs-hq/bond@'))) bondInstalled = true;
          if (args.some((a) => a.startsWith('@bond-labs-hq/bond-orchestrator@'))) bondAppInstalled = true;
          return okCmd('added 1 package');
        }
        if (cmd === 'gh') return failCmd('not found');
        return failCmd(`unexpected: ${cmd}`);
      },
    });

    oldInstall(herdrAppHome, xdgDataHome);
    const res = await runSetup({ yes: true, deps });
    assert.strictEqual(res.ok, true);
    assert.ok(res.record);
    assert.strictEqual(res.record.bond_app, '1.0.0');
    assert.strictEqual(res.record.hc, '0.1.22');
    assert.strictEqual(res.record.bond, BOND_PIN);
    assert.strictEqual(res.record.platform, 'linux');

    // Extracted binaries & symlinks
    // Bond where its own installer puts it, linked from ~/.local/bin
    const installedBondApp = path.join(xdgDataHome, 'bond-app', 'bond-app');
    const bondAppLink = path.join(homeDir, '.local', 'bin', 'bond-app');
    assert.ok(fs.existsSync(installedBondApp));
    assert.ok(fs.existsSync(path.join(xdgDataHome, 'bond-app', 'bond-app.svg')), 'the whole folder, not just the binary');
    assert.strictEqual(fs.readlinkSync(bondAppLink), installedBondApp);

    const installedCore = path.join(homeDir, '.local', 'bin', 'herdr-core');
    const hcLink = path.join(homeDir, '.local', 'bin', 'hc');
    assert.ok(fs.existsSync(installedCore));
    assert.strictEqual(fs.readlinkSync(hcLink), 'herdr-core');

    // PATH warning since ~/.local/bin was not in pathEnv
    assert.ok(logs.some((l) => l.includes('PATH') && l.includes('.local/bin')));

    // npm install used public registry
    const npmCalls = commandsRun.filter((c) => c.cmd === 'npm' && c.args[0] === 'install');
    assert.deepStrictEqual(
      npmCalls.map((c) => c.args[2]),
      [`@bond-labs-hq/bond@${BOND_PIN}`, `@bond-labs-hq/bond-orchestrator@${PKG_VERSION}`]
    );
    // bond-orchestrator is looked up in npm's global install, not on the PATH (npx puts its copy there).
    assert.ok(commandsRun.some((c) => c.cmd === 'npm' && c.args[0] === 'ls' && c.args.includes('@bond-labs-hq/bond-orchestrator')));
    assert.ok(!commandsRun.some((c) => c.cmd === 'bond-orchestrator'));
    assert.ok(npmCalls[0].args.includes(NPM_PUBLIC_REGISTRY_ARG));
    assert.ok(npmCalls[1].args.includes(ORCHESTRATOR_REGISTRY_ARG));

    // Never ran docker build (D5)
    assert.ok(!commandsRun.some((c) => c.cmd === 'docker' && c.args.includes('build')));
    assert.ok(logs.some((l) => l.includes('Runner image') && l.includes('wizard')));

    // Bond ships the layout, mods and themes: setup installs none, and takes away what older
    // versions put in herdr-app (oldInstall, before the run).
    assert.ok(!fs.existsSync(path.join(herdrAppHome, 'layouts', 'bond.json')));
    assert.ok(!fs.existsSync(path.join(herdrAppHome, 'mods', 'bond-board')));
    assert.ok(res.steps.some((st) => st.id === 'legacy-app' && /removed 6 item/.test(st.detail)), JSON.stringify(res.steps));
    // The old launcher's entry made way for Bond's own, as its install.sh writes it.
    const desktop = fs.readFileSync(path.join(xdgDataHome, 'applications', 'bond-app.desktop'), 'utf8');
    assert.match(desktop, /^StartupWMClass=bond-app$/m);
    assert.match(desktop, /^Icon=bond-app$/m);
    assert.ok(desktop.includes(`Exec=${bondAppLink}\n`), desktop);
    assert.strictEqual(fs.readFileSync(path.join(xdgDataHome, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg'), 'utf8'), '<svg/>\n');
    assert.ok(commandsRun.some((c) => c.cmd === 'update-desktop-database'));

    // Data dir 0700 & token 0600 & setup.json
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.strictEqual(fs.statSync(path.join(dataDir, 'token')).mode & 0o777, 0o600);
    }
    assert.strictEqual(openedHome, appHome);
    assert.deepStrictEqual(readSetupRecord(dataDir), res.record);

    // Idempotency: second run fetches nothing, installs nothing, keeps setup.json timestamp
    fetchCalls.length = 0;
    commandsRun.length = 0;
    const res2 = await runSetup({
      deps: {
        ...deps,
        now: () => new Date('2026-11-26T00:00:00.000Z'),
      },
    });
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(fetchCalls.length, 0);
    assert.ok(!commandsRun.some((c) => c.cmd === 'npm' && c.args[0] === 'install'));
    assert.strictEqual(readSetupRecord(dataDir)!.at, '2026-11-25T16:00:00.000Z');
  });

  it('restores Bond\'s launcher entry and icon when Bond is installed without them, and keeps an edited one', { skip: process.platform === 'win32' }, async () => {
    const installDir = path.join(xdgDataHome, 'bond-app');
    const binDir = path.join(homeDir, '.local', 'bin');
    fs.mkdirSync(installDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'bond-app'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(installDir, 'bond-app.svg'), '<svg id="bond"/>\n');
    fs.symlinkSync(path.join(installDir, 'bond-app'), path.join(binDir, 'bond-app'));
    fs.writeFileSync(path.join(binDir, 'hc'), '#!/bin/sh\n', { mode: 0o755 });

    const commandsRun: string[] = [];
    const deps = baseDeps({
      fetch: async () => {
        throw new Error('nothing to download');
      },
      runCommand: async (cmd, args) => {
        commandsRun.push(cmd);
        if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
        if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
        if (cmd === 'docker' && args[0] === 'image') return failCmd('No such image');
        if (cmd === 'bond-app' || cmd.endsWith('/bond-app')) return okCmd('bond-app 1.0.0');
        if (cmd === 'hc' || cmd.endsWith('/hc')) return okCmd('hc 0.1.22');
        if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
        if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
        return failCmd(`unexpected: ${cmd}`);
      },
    });

    const desktop = path.join(xdgDataHome, 'applications', 'bond-app.desktop');
    const icon = path.join(xdgDataHome, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg');

    const dry = await runSetup({ yes: true, dryRun: true, deps });
    assert.ok(dry.steps.some((st) => st.id === 'launcher' && st.detail.startsWith('would write')), JSON.stringify(dry.steps));
    assert.ok(!fs.existsSync(desktop));

    const res = await runSetup({ yes: true, deps });
    assert.ok(res.steps.some((st) => st.id === 'launcher' && st.ok && !st.skipped), JSON.stringify(res.steps));
    assert.match(fs.readFileSync(desktop, 'utf8'), /^StartupWMClass=bond-app$/m);
    assert.strictEqual(fs.readFileSync(icon, 'utf8'), '<svg id="bond"/>\n');
    assert.ok(commandsRun.includes('dbus-send'));

    // Bond was already there: an entry the user edited stays as it is.
    fs.writeFileSync(desktop, 'edited');
    const again = await runSetup({ yes: true, deps });
    assert.ok(!again.steps.some((st) => st.id === 'launcher'), JSON.stringify(again.steps));
    assert.strictEqual(fs.readFileSync(desktop, 'utf8'), 'edited');
  });

  it('aborts on sha256 mismatch without touching existing installed binary', { skip: process.platform === 'win32' }, async () => {
    const existingDir = path.join(xdgDataHome, 'bond-app');
    const binDir = path.join(homeDir, '.local', 'bin');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const existingBin = path.join(existingDir, 'bond-app');
    fs.writeFileSync(existingBin, 'ORIGINAL_BINARY', { mode: 0o755 });
    fs.symlinkSync(existingBin, path.join(binDir, 'bond-app'));

    const archiveWork = path.join(tmpDir, 'bad-archives');
    fs.mkdirSync(archiveWork, { recursive: true });
    const badTar = createTestTarGz(archiveWork, 'bond-app-bad.tar.gz', {
      'bond-app/bond-app': 'TAMPERED_BINARY',
    });

    const res = await runSetup({
      deps: baseDeps({
        fetch: async (url) => {
          if (url === BOND_APP_MANIFEST_URL) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                version: '0.1.21',
                targets: {
                  'linux-x86_64': {
                    url: 'https://github.com/bond-labs-hq/bond-app/releases/download/v0.1.21/bond-app-linux-x86_64.tar.gz',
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
          if (cmd === 'bond-app' || cmd.endsWith('/bond-app')) return okCmd('bond-app 0.1.19');
          return failCmd('unexpected');
        },
      }),
    });

    assert.strictEqual(res.ok, false);
    assert.match(res.steps.find((s) => s.id === 'bond-app')!.detail, /sha256 mismatch/);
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
          if (cmd === 'bond-app') return okCmd('bond-app 1.0.0');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
          return failCmd('not found');
        },
      }),
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.dryRun, true);
    assert.ok(!fs.existsSync(path.join(dataDir, 'setup.json')));
    assert.ok(!fs.existsSync(path.join(dataDir, 'token')));
    assert.ok(!fs.existsSync(path.join(xdgDataHome, 'bond-app')));
  });

  it('first-run bare invocation warns in non-TTY and prompts in TTY without running unconfirmed', async () => {
    const nonTtyLogs: string[] = [];
    const codeNonTty = await runCli([], baseDeps({ isTTY: false, log: (l) => nonTtyLogs.push(l) }));
    assert.strictEqual(codeNonTty, 0);
    assert.ok(nonTtyLogs.some((l) => l.includes('bond-orchestrator setup')));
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
          if (cmd === 'bond-app') return okCmd('bond-app 1.0.0');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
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
    assert.match(res.stdout, /Usage: bond-orchestrator setup/);
    assert.match(res.stdout, /--yes/);
    assert.doesNotMatch(res.stdout, /--no-launcher/);
    assert.match(res.stdout, /--dry-run/);
  });

  it('update updates bond-app and bond via npm, reinstalls mods, restarts installed service, and warns on outdated image without rebuilding', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-update-'));
    try {
      const dataDir = path.join(homeDir, '.bond-app');
      const herdrHome = path.join(homeDir, '.config', 'herdr-app');
      const xdgData = path.join(homeDir, '.local', 'share');
      const unitDir = path.join(homeDir, '.config', 'systemd', 'user');
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'), '[Unit]\nDescription=bond-app\n');

      const npmCalls: string[][] = [];
      const systemctlCalls: string[][] = [];
      const logs: string[] = [];

      const res = await runUpdate({
        dataDir,
        home: herdrHome,
        deps: {
          homeDir,
          xdgDataHome: xdgData,
          platform: 'linux',
          log: (l) => logs.push(l),
          runCommand: async (cmd, args) => {
            if (cmd === 'npm') {
              npmCalls.push(args);
              return okCmd('added 1 package');
            }
            if (cmd === 'bond') return okCmd('bond 1.16.9');
            if (cmd === 'systemctl') {
              systemctlCalls.push(args);
              if (args.includes('is-active')) return okCmd('active\n');
              if (args.includes('is-enabled')) return okCmd('enabled\n');
              return okCmd('');
            }
            if (cmd === 'docker' && args.includes('build')) {
              throw new Error('update must never rebuild runner image');
            }
            if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.0.0');
            if (cmd === 'docker' && args[0] === 'info') return okCmd('27.0.0');
            if (cmd === 'docker' && args[0] === 'image') return okCmd('old-recipe-hash');
            return okCmd('');
          },
          bondOrigin: async () => ({ kind: 'npm', path: '/usr/lib/node_modules/@bond-labs-hq/bond/bin/bond.mjs' }),
          // The runner's own XDG_CONFIG_HOME (GitHub Actions sets it) must not leak in.
          serviceDeps: { xdgConfigHome: path.join(homeDir, '.config') },
          doctorDeps: {
            expectedRecipeHash: () => 'new-recipe-hash',
            checkHealth: async () => ({ ok: false }),
          },
        },
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.imageOutdated, true);
      // bond first: up to 1.16.8 it owned the `bond-app` bin and npm refused bond-app over it.
      assert.deepStrictEqual(npmCalls.filter((a) => a[0] === 'install'), [
        ['install', '-g', '@bond-labs-hq/bond@latest', NPM_PUBLIC_REGISTRY_ARG],
        ['install', '-g', '@bond-labs-hq/bond-orchestrator@latest', ORCHESTRATOR_REGISTRY_ARG],
      ]);
      assert.ok(systemctlCalls.some((a) => a.includes('restart') && a.includes('bond-orchestrator.service')));
      // The unit is rewritten with this version's (the macOS PATH fix reaches existing installs).
      const unit = fs.readFileSync(path.join(unitDir, 'bond-orchestrator.service'), 'utf8');
      assert.match(unit, /^ExecStart=.* start --as-service --port \d+ --data-dir /m, 'rewritten, not the old stub');
      assert.ok(systemctlCalls.findIndex((a) => a.includes('daemon-reload')) < systemctlCalls.findIndex((a) => a.includes('restart')), 'rewrite before restart');
      assert.ok(logs.some((l) => l.includes('Runner image') && l.includes('not rebuilt automatically')));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('update installs bond only with npm: a Homebrew or binary bond is left alone with a fix, and bond-orchestrator still updates', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-update-brew-'));
    try {
      for (const [kind, binPath, fix] of [
        ['brew', '/opt/homebrew/Cellar/bond/1.16.9/bin/bond', 'brew uninstall bond, then: npm install -g @bond-labs-hq/bond@latest'],
        ['binary', '/home/a/.local/bin/bond', 'remove /home/a/.local/bin/bond, then: npm install -g @bond-labs-hq/bond@latest'],
      ] as const) {
        const calls: string[] = [];
        const logs: string[] = [];
        const res = await runUpdate({
          dataDir: path.join(homeDir, '.bond-app'),
          home: path.join(homeDir, '.config', 'herdr-app'),
          deps: {
            homeDir,
            platform: 'darwin',
            log: (l) => logs.push(l),
            bondOrigin: async () => ({ kind, path: binPath }),
            runCommand: async (cmd, args) => {
              calls.push(`${cmd} ${args.join(' ')}`);
              if (cmd === 'bond') return okCmd('bond 1.17.0');
              return okCmd('');
            },
            doctorDeps: { checkHealth: async () => ({ ok: false }) },
          },
        });
        assert.ok(!calls.some((c) => c.startsWith('brew ') || c.startsWith('bond update')), calls.join('\n'));
        assert.ok(!calls.some((c) => c.startsWith('npm install -g @bond-labs-hq/bond@')), 'never npm over a non-npm bond (EEXIST)');
        assert.ok(calls.some((c) => c.startsWith('npm install -g @bond-labs-hq/bond-orchestrator@latest')), 'bond-orchestrator is updated either way');
        assert.strictEqual(res.ok, true);
        assert.ok(logs.some((l) => l.includes('! bond CLI: not updated') && l.includes('only with npm')), logs.join('\n'));
        assert.ok(logs.some((l) => l.includes(`fix: ${fix}`)), logs.join('\n'));
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('update uninstalls the old-scope bond package before installing @bond-labs-hq/bond (both own the bond bin)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-update-legacy-bond-'));
    try {
      const calls: string[] = [];
      const res = await runUpdate({
        dataDir: path.join(homeDir, '.bond-app'),
        deps: {
          homeDir,
          platform: 'linux',
          log: () => {},
          runCommand: async (cmd, args) => {
            calls.push(`${cmd} ${args.join(' ')}`);
            if (cmd === 'npm' && args[0] === 'ls' && args.includes(LEGACY_BOND_PACKAGE)) {
              return okCmd(JSON.stringify({ dependencies: { [LEGACY_BOND_PACKAGE]: { version: '1.17.1' } } }));
            }
            return okCmd('{}');
          },
          bondOrigin: async () => ({ kind: 'npm', path: `/usr/lib/node_modules/${LEGACY_BOND_PACKAGE}/bin/bond.mjs` }),
          serviceDeps: { xdgConfigHome: path.join(homeDir, '.config') },
          doctorDeps: { checkHealth: async () => ({ ok: false }) },
        },
      });
      assert.strictEqual(res.ok, true);
      const uninstall = calls.indexOf(`npm uninstall -g ${LEGACY_BOND_PACKAGE}`);
      const install = calls.findIndex((c) => c.startsWith('npm install -g @bond-labs-hq/bond@latest'));
      assert.ok(uninstall >= 0 && install > uninstall, calls.join('\n'));
      assert.ok(res.steps.some((st) => st.id === 'legacy-bond' && st.ok));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('setup does not install bond over a Homebrew bond: it stops with the fix', async () => {
    const logs: string[] = [];
    const calls: string[] = [];
    const res = await runSetup({
      yes: true,
      deps: baseDeps({
        log: (l) => logs.push(l),
        bondOrigin: async () => ({ kind: 'brew', path: '/opt/homebrew/Cellar/bond/1.16.0/bin/bond' }),
        runCommand: async (cmd, args) => {
          calls.push(`${cmd} ${args.join(' ')}`);
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'bond-app') return okCmd('bond-app 1.0.0');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd('bond 1.16.0');
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
          return okCmd('');
        },
      }),
    });
    assert.strictEqual(res.ok, false);
    assert.ok(!calls.some((c) => c.startsWith('brew ') || c.startsWith('npm install -g @bond-labs-hq/bond@')), calls.join('\n'));
    assert.ok(logs.some((l) => l.includes('fix: brew uninstall bond, then: npm install -g @bond-labs-hq/bond@')), logs.join('\n'));
  });

  it('tells where bond comes from by its real path', async () => {
    const { classifyBondPath } = await import('../../src/core/setup-install.ts');
    assert.strictEqual(classifyBondPath('/opt/homebrew/Cellar/bond/1.17.0/bin/bond', '/opt/homebrew/lib/node_modules'), 'brew');
    assert.strictEqual(classifyBondPath('/opt/homebrew/lib/node_modules/@bond-labs-hq/bond/bin/bond.mjs', '/opt/homebrew/lib/node_modules'), 'npm');
    assert.strictEqual(classifyBondPath('/home/a/.local/lib/node_modules/@bond-labs-hq/bond/bin/bond.mjs', ''), 'npm');
    assert.strictEqual(classifyBondPath('/home/a/.local/bin/bond', '/usr/lib/node_modules'), 'binary');
  });

  it('update uninstalls the old-scope bond-app package, whose bond-app bin shadows Bond', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-update-legacy-'));
    try {
      const calls: string[] = [];
      const res = await runUpdate({
        dataDir: path.join(homeDir, '.bond-app'),
        deps: {
          homeDir,
          platform: 'linux',
          log: () => {},
          runCommand: async (cmd, args) => {
            calls.push(`${cmd} ${args.join(' ')}`);
            if (cmd === 'npm' && args[0] === 'ls' && args.includes(LEGACY_ORCHESTRATOR_PACKAGE)) {
              return okCmd(JSON.stringify({ dependencies: { [LEGACY_ORCHESTRATOR_PACKAGE]: { version: '0.3.30' } } }));
            }
            return okCmd('{}');
          },
          bondOrigin: async () => ({ kind: 'npm', path: null }),
          serviceDeps: { xdgConfigHome: path.join(homeDir, '.config') },
          doctorDeps: { checkHealth: async () => ({ ok: false }) },
        },
      });
      assert.strictEqual(res.ok, true);
      assert.ok(calls.includes(`npm uninstall -g ${LEGACY_ORCHESTRATOR_PACKAGE}`), calls.join('\n'));
      assert.ok(res.steps.some((st) => st.id === 'legacy-package' && st.ok));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('setup does not take the old orchestrator\'s bond-app bin for Bond', async () => {
    const res = await runSetup({
      dryRun: true,
      deps: baseDeps({
        fetch: async (url) => ({
          ok: true,
          status: 200,
          json: async () =>
            url === BOND_APP_MANIFEST_URL
              ? { version: '1.0.0', targets: { 'linux-x86_64': { url: 'https://example.invalid/bond-app.tar.gz', sha256: '0'.repeat(64) } } }
              : { version: '0.1.22', targets: {} },
          arrayBuffer: async () => new ArrayBuffer(0),
        }),
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'bond-app') return okCmd('0.3.30'); // the old orchestrator CLI, not Bond
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
          return failCmd('not found');
        },
      }),
    });
    assert.strictEqual(res.ok, true);
    assert.match(res.steps.find((st) => st.id === 'bond-app')!.detail, /would download Bond 1\.0\.0/);
  });

  it('update --dry-run makes no changes', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-update-dry-'));
    try {
      let ranNpm = false;
      const res = await runUpdate({
        dryRun: true,
        dataDir: path.join(homeDir, '.bond-app'),
        home: path.join(homeDir, '.config', 'herdr-app'),
        deps: {
          homeDir,
          platform: 'linux',
          log: () => {},
          runCommand: async (cmd, args) => {
            if (cmd === 'npm' && args[0] !== 'ls') ranNpm = true; // npm ls only reads
            return okCmd('');
          },
          bondOrigin: async () => ({ kind: 'npm', path: null }),
          doctorDeps: { checkHealth: async () => ({ ok: false }) },
        },
      });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.dryRun, true);
      assert.strictEqual(ranNpm, false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('uninstall removes the service and what older versions put in herdr-app (layout, mods, themes, launcher), keeps foreign files and ~/.bond-app without --purge', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-uninstall-'));
    try {
      const dataDir = path.join(homeDir, '.bond-app');
      const herdrHome = path.join(homeDir, '.config', 'herdr-app');
      const xdgData = path.join(homeDir, '.local', 'share');
      const unitDir = path.join(homeDir, '.config', 'systemd', 'user');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'token'), 'secret-token');
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'), '[Unit]\nDescription=bond-app\n');

      // What older versions installed into the sandboxed herdr-app home and XDG data dir
      oldInstall(herdrHome, xdgData);
      // Add a foreign mod and a foreign theme that must NOT be removed
      const foreignMod = path.join(herdrHome, 'mods', 'bond-custom');
      fs.mkdirSync(foreignMod, { recursive: true });
      fs.writeFileSync(path.join(foreignMod, 'main.js'), '// foreign');
      const foreignTheme = path.join(herdrHome, 'themes', 'custom.json');
      fs.writeFileSync(foreignTheme, '{}');

      const logs: string[] = [];
      const res = await runUninstall({
        dataDir,
        home: herdrHome,
        deps: {
          homeDir,
          xdgDataHome: xdgData,
          platform: 'linux',
          log: (l) => logs.push(l),
          runCommand: async () => okCmd(''),
          serviceDeps: { xdgConfigHome: path.join(homeDir, '.config') },
        },
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.purged, false);
      assert.strictEqual(fs.existsSync(path.join(unitDir, 'bond-orchestrator.service')), false);
      assert.strictEqual(fs.existsSync(path.join(herdrHome, 'mods', 'bond-board')), false);
      assert.strictEqual(fs.existsSync(path.join(herdrHome, 'layouts', 'bond.json')), false);
      assert.strictEqual(fs.existsSync(path.join(xdgData, 'applications', 'bond-app.desktop')), false);
      // Foreign files and ~/.bond-app preserved
      assert.strictEqual(fs.existsSync(foreignMod), true);
      assert.strictEqual(fs.existsSync(foreignTheme), true);
      assert.strictEqual(fs.existsSync(path.join(dataDir, 'token')), true);
      assert.ok(logs.some((l) => l.includes('Bond, hc and bond were not uninstalled')));

      // --purge without --yes in non-TTY refuses to delete ~/.bond-app
      const nonTtyPurge = await runUninstall({
        purge: true,
        dataDir,
        home: herdrHome,
        deps: {
          homeDir,
          xdgDataHome: xdgData,
          platform: 'linux',
          isTTY: false,
          log: () => {},
          runCommand: async () => okCmd(''),
        },
      });
      assert.strictEqual(nonTtyPurge.ok, false);
      assert.strictEqual(nonTtyPurge.purged, false);
      assert.strictEqual(fs.existsSync(dataDir), true);

      // --purge --yes removes ~/.bond-app
      const yesPurge = await runUninstall({
        purge: true,
        yes: true,
        dataDir,
        home: herdrHome,
        deps: {
          homeDir,
          xdgDataHome: xdgData,
          platform: 'linux',
          isTTY: false,
          log: () => {},
          runCommand: async () => okCmd(''),
        },
      });
      assert.strictEqual(yesPurge.ok, true);
      assert.strictEqual(yesPurge.purged, true);
      assert.strictEqual(fs.existsSync(dataDir), false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('removeLegacyApp never removes a foreign bond-* mod without .bond-app marker', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-remove-app-'));
    try {
      const foreignBoard = path.join(tmp, 'mods', 'bond-board');
      fs.mkdirSync(foreignBoard, { recursive: true });
      fs.writeFileSync(path.join(foreignBoard, 'main.js'), '// foreign');
      const { removed, kept } = removeLegacyApp(tmp);
      assert.deepStrictEqual(removed, []);
      assert.deepStrictEqual(kept, [foreignBoard]);
      assert.strictEqual(fs.existsSync(foreignBoard), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes update --help and uninstall --help via bin/bond-app.js', () => {
    for (const [sub, pattern] of [['update', /Usage: bond-orchestrator update/], ['uninstall', /Usage: bond-orchestrator uninstall/]] as const) {
      const res = spawnSync(process.execPath, [binScript, sub, '--help'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, pattern);
    }
  });

  it('addDirToWindowsUserPath runs powershell with escaped directory and returns command status', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ok = await addDirToWindowsUserPath("C:\\Users\\O'Brien\\AppData\\Local\\Programs\\bond", async (cmd, args) => {
      calls.push({ cmd, args });
      return okCmd('');
    });
    assert.strictEqual(ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].cmd, 'powershell');
    assert.strictEqual(calls[0].args[0], '-NoProfile');
    assert.strictEqual(calls[0].args[1], '-NonInteractive');
    assert.strictEqual(calls[0].args[2], '-Command');
    assert.match(calls[0].args[3], /O''Brien\\AppData\\Local\\Programs\\bond/);
    assert.match(calls[0].args[3], /\[Environment\]::SetEnvironmentVariable\('Path', \$newPath, 'User'\)/);

    const fail = await addDirToWindowsUserPath('C:\\Programs\\bond', async () => failCmd('denied'));
    assert.strictEqual(fail, false);
  });

  it('adds localBinDir to Windows user PATH during setup (and previews in dry-run)', async () => {
    const psCalls: string[] = [];
    const winBin = path.join(tmpDir, 'AppData', 'Local', 'Programs', 'bond');
    const deps = (dryRun: boolean, logs: string[]): SetupDeps =>
      baseDeps({
        platform: 'win32',
        localBinDir: winBin,
        pathEnv: 'C:\\Windows\\System32',
        log: (m) => logs.push(m),
        runCommand: async (cmd, args) => {
          if (cmd === 'powershell' && args.some((a) => a.includes("SetEnvironmentVariable('Path'"))) {
            psCalls.push(args.join(' '));
            return okCmd('');
          }
          if (cmd === 'docker') return okCmd('27.0.0');
          if (cmd === 'bond-app') return okCmd('bond-app 1.0.5');
          if (cmd === 'hc') return okCmd('0.1.50');
          if (cmd === 'bond') return okCmd(BOND_PIN);
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
          if (cmd === 'schtasks') return okCmd('');
          return okCmd('');
        },
        openBondApp: async () => {},
      });

    const dryLogs: string[] = [];
    const dryRes = await runSetup({ dryRun: true, yes: true, deps: deps(true, dryLogs) });
    assert.strictEqual(dryRes.ok, true);
    assert.strictEqual(psCalls.length, 0);
    assert.ok(dryLogs.some((l) => l.includes('would add') && l.includes('user PATH')));

    const realLogs: string[] = [];
    const realRes = await runSetup({ yes: true, noService: true, deps: deps(false, realLogs) });
    assert.strictEqual(realRes.ok, true);
    assert.strictEqual(psCalls.length, 1);
    assert.ok(realLogs.some((l) => l.includes('added') && l.includes('user PATH')));
  });
});
