import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  defaultDataDir,
  defaultHerdrAppHome,
  defaultHerdrAppInstallDir,
  defaultLauncherDataHome,
  defaultLocalBinDir,
  windowsStartMenuShortcutPath,
} from '../../src/core/paths.ts';
import {
  buildIcaclsGrantArgs,
  checkIcaclsOutput,
  restrictPath,
  restrictPathSync,
} from '../../src/core/permissions.ts';
import { runDoctor, type CommandOutput, type DoctorDeps } from '../../src/core/doctor.ts';
import {
  HERDR_APP_MANIFEST_URL,
  HERDR_CORE_MANIFEST_URL,
  runSetup,
} from '../../src/core/setup-install.ts';
import {
  buildCreateArgs,
  buildDeleteArgs,
  buildEndArgs,
  buildQueryArgs,
  buildRunArgs,
  buildTaskCommand,
  installWindowsTask,
  parseSchtasksQuery,
  queryWindowsTask,
  startWindowsTask,
  stopWindowsTask,
  uninstallWindowsTask,
} from '../../src/core/service-windows.ts';
import {

  buildWindowsShortcutPs,
  install,
  launcherPaths,
  removeLauncher,
} from '../../scripts/app-install.ts';
import { readBondVersionFromEnv } from '../../src/core/doctor.ts';
/** bond's pin in runner/versions.env: the minimum setup and doctor ask for. */
const BOND_PIN = readBondVersionFromEnv();
/** What `npm ls -g --json <pkg>` prints with bond-app at `version` in the global install. */
const npmLsGlobal = (version: string) => JSON.stringify({ dependencies: { '@bond-labs-hq/bond-orchestrator': { version } } });

/** The package's own version: a faked installed bond-app is never older than this checkout. */
const PKG_VERSION: string = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

function okCmd(stdout: string): CommandOutput {
  return { ok: true, stdout, stderr: '' };
}

function failCmd(stderr = '', error = 'failed'): CommandOutput {
  return { ok: false, stdout: '', stderr, error };
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('P5 Windows platform support', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-win-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('paths.ts', () => {
    it('resolves Windows and POSIX defaults and honours env overrides', () => {
      const home = path.join(tmpDir, 'Users', 'jose');
      const appData = path.join(home, 'AppData', 'Roaming');
      const localAppData = path.join(home, 'AppData', 'Local');

      assert.strictEqual(
        defaultDataDir({ platform: 'win32', homeDir: home, env: {} }),
        path.join(home, '.bond-app')
      );
      assert.strictEqual(
        defaultDataDir({ platform: 'win32', homeDir: home, env: { BOND_APP_DATA_DIR: path.join(tmpDir, 'custom-data') } }),
        path.join(tmpDir, 'custom-data')
      );

      assert.strictEqual(
        defaultHerdrAppHome({ platform: 'win32', homeDir: home, env: { APPDATA: appData } }),
        path.join(home, '.config', 'herdr-app')
      );
      assert.strictEqual(
        defaultHerdrAppHome({ platform: 'win32', homeDir: home, env: { APPDATA: appData, HERDR_APP_HOME: path.join(tmpDir, 'custom-herdr') } }),
        path.join(tmpDir, 'custom-herdr')
      );
      assert.strictEqual(
        defaultHerdrAppHome({ platform: 'linux', homeDir: home, env: {} }),
        path.join(home, '.config', 'herdr-app')
      );

      assert.strictEqual(
        defaultLocalBinDir({ platform: 'win32', homeDir: home, env: { LOCALAPPDATA: localAppData } }),
        path.join(localAppData, 'Programs', 'bond')
      );
      assert.strictEqual(
        defaultHerdrAppInstallDir({ platform: 'win32', homeDir: home, env: { LOCALAPPDATA: localAppData } }),
        path.join(localAppData, 'Programs', 'bond', 'herdr-app')
      );
      assert.strictEqual(
        defaultLauncherDataHome({ platform: 'win32', homeDir: home, env: { APPDATA: appData } }),
        appData
      );
      assert.strictEqual(
        windowsStartMenuShortcutPath({ homeDir: home, env: { APPDATA: appData } }),
        path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'bond.lnk')
      );
    });
  });

  describe('permissions.ts (icacls ACLs)', () => {
    it('builds icacls args and runs them via injectable sync/async runners on win32', async () => {
      const target = path.join(tmpDir, 'token');
      fs.writeFileSync(target, 'secret');

      assert.deepStrictEqual(buildIcaclsGrantArgs(target, 'jose'), [
        target,
        '/inheritance:r',
        '/grant:r',
        'jose:F',
      ]);

      const syncCalls: Array<{ cmd: string; args: string[] }> = [];
      restrictPathSync(target, 0o600, {
        platform: 'win32',
        username: 'jose',
        runSync: (cmd, args) => {
          syncCalls.push({ cmd, args });
          return { ok: true, stdout: '', stderr: '' };
        },
      });
      assert.strictEqual(syncCalls.length, 1);
      assert.strictEqual(syncCalls[0].cmd, 'icacls');
      assert.deepStrictEqual(syncCalls[0].args, [target, '/inheritance:r', '/grant:r', 'jose:F']);

      const asyncCalls: Array<{ cmd: string; args: string[] }> = [];
      await restrictPath(target, 0o600, {
        platform: 'win32',
        username: 'jose',
        runCommand: async (cmd, args) => {
          asyncCalls.push({ cmd, args });
          return { ok: true, stdout: '', stderr: '' };
        },
      });
      assert.strictEqual(asyncCalls.length, 1);
      assert.deepStrictEqual(asyncCalls[0].args, [target, '/inheritance:r', '/grant:r', 'jose:F']);
    });

    it('parses icacls output for user-only ACLs vs overly permissive ACLs', () => {
      const goodEn = [
        'C:\\Users\\jose\\.bond-app\\token DESKTOP-PC\\jose:(F)',
        'Successfully processed 1 files; Failed processing 0 files',
      ].join('\r\n');
      assert.deepStrictEqual(checkIcaclsOutput(goodEn, 'jose'), {
        ok: true,
        principals: ['DESKTOP-PC\\jose'],
      });

      const goodEs = [
        'C:\\Users\\jose\\.bond-app jose:(F)',
        'Se procesaron correctamente 1 archivos; error al procesar 0 archivos',
      ].join('\n');
      assert.deepStrictEqual(checkIcaclsOutput(goodEs, 'jose'), {
        ok: true,
        principals: ['jose'],
      });

      const bad = [
        'C:\\Users\\jose\\.bond-app\\token DESKTOP-PC\\jose:(F)',
        '                                 BUILTIN\\Users:(R)',
        'Successfully processed 1 files; Failed processing 0 files',
      ].join('\r\n');
      assert.deepStrictEqual(checkIcaclsOutput(bad, 'jose'), {
        ok: false,
        principals: ['DESKTOP-PC\\jose', 'BUILTIN\\Users'],
      });

      assert.deepStrictEqual(checkIcaclsOutput('', 'jose'), { ok: false, principals: [] });
    });
  });

  describe('doctor.ts on Windows', () => {
    function baseWinDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
      return {
        platform: 'win32',
        username: 'jose',
        nodeVersion: '22.15.0',
        expectedRecipeHash: () => 'deadbeef01234567',
        getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
        checkHealth: async () => ({ ok: true, statusCode: 200 }),
        fetchSetupState: async () => null,
        checkApp: () => ({ installed: true, upToDate: true, missing: [], outdated: [], foreign: [] }),
        ...overrides,
      };
    }

    it('checks Windows ACLs via icacls and passes when restricted to current user', async () => {
      const dataDir = path.join(tmpDir, 'data');
      const homeDir = path.join(tmpDir, 'herdr');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'token'), 'a'.repeat(64));
      fs.mkdirSync(homeDir, { recursive: true });

      const report = await runDoctor({
        dataDir,
        home: homeDir,
        deps: baseWinDeps({
          runCommand: async (cmd, args) => {
            if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
            if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
            if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
            if (cmd === 'herdr-app') return okCmd('herdr-app 0.1.18');
            if (cmd === 'hc') return okCmd('hc 0.1.22');
            if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
            if (cmd === 'gh') return okCmd('gh version 2.60.0');
            if (cmd === 'icacls') return okCmd(`${args[0]} DESKTOP\\jose:(F)\nSuccessfully processed 1 files`);
            return failCmd('unexpected');
          },
        }),
      });

      assert.strictEqual(report.platform, 'windows');
      assert.strictEqual(report.ok, true);
      assert.strictEqual(report.checks.find((c) => c.id === 'data-dir')!.status, 'ok');
    });

    it('fails data-dir with icacls fix when another principal has access on Windows', async () => {
      const dataDir = path.join(tmpDir, 'data-open');
      const homeDir = path.join(tmpDir, 'herdr-open');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'token'), 'a'.repeat(64));
      fs.mkdirSync(homeDir, { recursive: true });

      const report = await runDoctor({
        dataDir,
        home: homeDir,
        deps: baseWinDeps({
          runCommand: async (cmd, args) => {
            if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
            if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
            if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
            if (cmd === 'herdr-app') return okCmd('herdr-app 0.1.18');
            if (cmd === 'hc') return okCmd('hc 0.1.22');
            if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
            if (cmd === 'gh') return okCmd('gh version 2.60.0');
            if (cmd === 'icacls') {
              return okCmd(`${args[0]} DESKTOP\\jose:(F)\nBUILTIN\\Users:(R)\nSuccessfully processed 1 files`);
            }
            return failCmd('unexpected');
          },
        }),
      });

      const dataCheck = report.checks.find((c) => c.id === 'data-dir')!;
      assert.strictEqual(report.ok, false);
      assert.strictEqual(dataCheck.status, 'fail');
      assert.match(dataCheck.fix!, /icacls .* \/inheritance:r \/grant:r "%USERNAME%:F"/);
    });
  });

  describe('scripts/app-install.ts Windows .lnk launcher', () => {
    it('creates Start Menu .lnk via PowerShell WScript.Shell and removes it cleanly', () => {
      const home = path.join(tmpDir, 'herdr-home');
      const appData = path.join(tmpDir, 'AppData', 'Roaming');
      const psCalls: Array<{ cmd: string; args: string[] }> = [];

      const res = install({
        home,
        api: 'http://127.0.0.1:3000/api/v1',
        tokenFile: path.join(tmpDir, 'token'),
        check: false,
        skipVersionCheck: true,
        force: false,
        launcher: true,
        dataHome: appData,
        customHome: true,
        platform: 'win32',
        runCommand: (cmd, args) => {
          psCalls.push({ cmd, args });
          // Simulate PowerShell creating the .lnk file
          const lnk = launcherPaths(appData, 'win32').desktop;
          fs.mkdirSync(path.dirname(lnk), { recursive: true });
          fs.writeFileSync(lnk, 'FAKE_LNK');
        },
      });

      const expected = launcherPaths(appData, 'win32');
      assert.strictEqual(expected.desktop, path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'bond.lnk'));
      assert.strictEqual(expected.icon, path.join(appData, 'bond-app', 'bond-app.ico'));
      assert.ok(res.launcher);
      assert.strictEqual(res.launcher!.desktop, expected.desktop);
      assert.ok(fs.existsSync(expected.desktop));
      assert.ok(fs.existsSync(expected.icon));
      assert.ok(fs.existsSync(expected.script));
      assert.ok(fs.readFileSync(expected.script, 'utf8').includes(`set "HERDR_APP_HOME=${home}"`));
      assert.strictEqual(psCalls.length, 1);
      assert.strictEqual(psCalls[0].cmd, 'powershell');
      assert.ok(psCalls[0].args.join(' ').includes('WScript.Shell'));
      assert.ok(psCalls[0].args.join(' ').includes('bond.lnk'));
      assert.ok(psCalls[0].args.join(' ').includes('IconLocation'));
      assert.ok(psCalls[0].args.join(' ').includes('bond-app.ico,0'));

      const ps = buildWindowsShortcutPs(expected.desktop, expected.script, expected.icon);
      assert.ok(ps.includes('CreateShortcut'));
      assert.ok(ps.includes('$s.IconLocation'));
      assert.ok(ps.includes('bond-app.ico,0'));

      const removed = removeLauncher(appData, { platform: 'win32' });
      assert.ok(removed.removed.includes(expected.desktop));
      assert.ok(removed.removed.includes(expected.script));
      assert.strictEqual(removed.kept.length, 0);
      assert.ok(!fs.existsSync(expected.desktop));
    });
  });

  describe('setup-install.ts on Windows', () => {
    it('extracts .zip archives via Expand-Archive, copies .exe without symlinks, and applies icacls', async () => {
      const winHome = path.join(tmpDir, 'Users', 'jose');
      const dataDir = path.join(winHome, '.bond-app');
      const herdrHome = path.join(winHome, '.config', 'herdr-app');
      const appData = path.join(winHome, 'AppData', 'Roaming');
      const localBinDir = path.join(winHome, 'AppData', 'Local', 'Programs', 'bond');
      const herdrInstallDir = path.join(localBinDir, 'herdr-app');
      fs.mkdirSync(winHome, { recursive: true });

      const appZipBuf = Buffer.from('FAKE_APP_ZIP');
      const hcZipBuf = Buffer.from('FAKE_HC_ZIP');
      const commands: Array<{ cmd: string; args: string[] }> = [];
      let appInstalled = false;
      let hcInstalled = false;

      const res = await runSetup({
        noLauncher: true,
        deps: {
          platform: 'win32',
          arch: 'x64',
          homeDir: winHome,
          dataDir,
          herdrAppHome: herdrHome,
          xdgDataHome: appData,
          localBinDir,
          herdrAppInstallDir: herdrInstallDir,
          nodeVersion: '22.15.0',
          pathEnv: localBinDir,
          isTTY: false,
          log: () => {},
          errorLog: () => {},
          openHerdrApp: async () => {},
          now: () => new Date('2026-11-25T16:00:00.000Z'),
          doctorDeps: {
            expectedRecipeHash: () => 'deadbeef01234567',
            getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
            checkHealth: async () => ({ ok: false }),
            fetchSetupState: async () => null,
          },
          fetch: async (url) => {
            if (url === HERDR_APP_MANIFEST_URL) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  version: '0.1.18',
                  targets: {
                    'windows-x86_64': {
                      url: 'https://releases.herdr.dev/app/0.1.18/herdr-app-windows-x86_64.zip',
                      sha256: sha256Hex(appZipBuf),
                    },
                  },
                }),
                arrayBuffer: async () => appZipBuf.buffer.slice(appZipBuf.byteOffset, appZipBuf.byteOffset + appZipBuf.byteLength),
              };
            }
            if (url === HERDR_CORE_MANIFEST_URL) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  version: '0.1.22',
                  targets: {
                    'windows-x86_64': {
                      url: 'https://releases.herdr.dev/core/0.1.22/herdr-core-windows-x86_64.zip',
                      sha256: sha256Hex(hcZipBuf),
                    },
                  },
                }),
                arrayBuffer: async () => hcZipBuf.buffer.slice(hcZipBuf.byteOffset, hcZipBuf.byteOffset + hcZipBuf.byteLength),
              };
            }
            if (url === 'https://releases.herdr.dev/app/0.1.18/herdr-app-windows-x86_64.zip') {
              return {
                ok: true,
                status: 200,
                json: async () => ({}),
                arrayBuffer: async () => appZipBuf.buffer.slice(appZipBuf.byteOffset, appZipBuf.byteOffset + appZipBuf.byteLength),
              };
            }
            if (url === 'https://releases.herdr.dev/core/0.1.22/herdr-core-windows-x86_64.zip') {
              return {
                ok: true,
                status: 200,
                json: async () => ({}),
                arrayBuffer: async () => hcZipBuf.buffer.slice(hcZipBuf.byteOffset, hcZipBuf.byteOffset + hcZipBuf.byteLength),
              };
            }
            throw new Error(`unexpected URL ${url}`);
          },
          runCommand: async (cmd, args) => {
            commands.push({ cmd, args });
            if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
            if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
            if (cmd === 'docker' && args[0] === 'image') return failCmd('not found');
            if (cmd === 'powershell' && args.join(' ').includes('Expand-Archive')) {
              const joined = args.join(' ');
              const m = /-DestinationPath '([^']+)'/.exec(joined);
              assert.ok(m, 'Expand-Archive destination path');
              const dest = m[1];
              fs.mkdirSync(dest, { recursive: true });
              if (joined.includes('herdr-app.zip')) {
                fs.mkdirSync(path.join(dest, 'herdr-app'), { recursive: true });
                fs.writeFileSync(path.join(dest, 'herdr-app', 'herdr-app.exe'), 'WIN_HERDR_APP');
                appInstalled = true;
              } else if (joined.includes('herdr-core.zip')) {
                fs.writeFileSync(path.join(dest, 'herdr-core.exe'), 'WIN_HERDR_CORE');
                hcInstalled = true;
              }
              return okCmd('');
            }
            if (cmd === 'herdr-app') return appInstalled ? okCmd('herdr-app 0.1.18') : failCmd('missing');
            if (cmd === 'hc') return hcInstalled ? okCmd('hc 0.1.22') : failCmd('missing');
            if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
            if (cmd === 'bond-app') return okCmd(PKG_VERSION);
          if (cmd === 'npm' && args[0] === 'ls') return okCmd(npmLsGlobal(PKG_VERSION));
            if (cmd === 'icacls') return okCmd('processed');
            return failCmd(`unexpected ${cmd}`);
          },
        },
      });

      assert.strictEqual(res.ok, true);
      assert.ok(fs.existsSync(path.join(herdrInstallDir, 'herdr-app.exe')));
      assert.ok(fs.existsSync(path.join(localBinDir, 'herdr-app.exe')));
      assert.ok(fs.existsSync(path.join(localBinDir, 'herdr-core.exe')));
      assert.ok(fs.existsSync(path.join(localBinDir, 'hc.exe')));
      // No symlinks on Windows: hc.exe is a copy of herdr-core.exe
      assert.strictEqual(fs.lstatSync(path.join(localBinDir, 'hc.exe')).isSymbolicLink(), false);
      assert.strictEqual(fs.readFileSync(path.join(localBinDir, 'hc.exe'), 'utf8'), 'WIN_HERDR_CORE');
      // icacls applied to dataDir, token, and setup.json
      const icaclsTargets = commands.filter((c) => c.cmd === 'icacls').map((c) => c.args[0]);
      assert.ok(icaclsTargets.includes(dataDir));
      assert.ok(icaclsTargets.includes(path.join(dataDir, 'token')));
      assert.ok(icaclsTargets.includes(path.join(dataDir, 'setup.json')));
    });
  });

  describe('service-windows.ts (schtasks)', () => {
    it('builds schtasks /Create, /Delete, /Query, /Run, /End commands with node and absolute bin path', async () => {
      const binPath = path.join(tmpDir, 'bin', 'bond-orchestrator.js');
      const dataDir = path.join(tmpDir, 'data dir');
      const cmdStr = buildTaskCommand({
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        binPath,
        port: 3123,
        host: '127.0.0.1',
        dataDir,
      });
      assert.ok(cmdStr.includes('"C:\\Program Files\\nodejs\\node.exe"'));
      assert.ok(cmdStr.includes(`"${path.resolve(binPath)}" start --as-service --port 3123 --host "127.0.0.1" --data-dir "${path.resolve(dataDir)}"`));

      const createArgs = buildCreateArgs({ nodePath: 'node.exe', binPath });
      assert.deepStrictEqual(createArgs.slice(0, 6), ['/Create', '/SC', 'ONLOGON', '/TN', 'bond-orchestrator', '/TR']);
      assert.strictEqual(createArgs[7], '/F');

      assert.deepStrictEqual(buildDeleteArgs(), ['/Delete', '/TN', 'bond-orchestrator', '/F']);
      assert.deepStrictEqual(buildQueryArgs(), ['/Query', '/TN', 'bond-orchestrator', '/FO', 'LIST', '/V']);
      assert.deepStrictEqual(buildRunArgs(), ['/Run', '/TN', 'bond-orchestrator']);
      assert.deepStrictEqual(buildEndArgs(), ['/End', '/TN', 'bond-orchestrator']);

      assert.deepStrictEqual(parseSchtasksQuery('TaskName: \\bond-app\r\nStatus:   Running\r\n'), {
        installed: true,
        running: true,
        state: 'Running',
      });
      assert.deepStrictEqual(parseSchtasksQuery('Nombre de tarea: \\bond-app\r\nEstado:          Listo\r\n'), {
        installed: true,
        running: false,
        state: 'Listo',
      });

      const calls: Array<{ cmd: string; args: string[] }> = [];
      const runner = async (cmd: string, args: string[]): Promise<CommandOutput> => {
        calls.push({ cmd, args });
        if (args[0] === '/Query') return okCmd('Status: Running');
        return okCmd('SUCCESS');
      };

      const inst = await installWindowsTask({ nodePath: 'node.exe', binPath, runCommand: runner });
      assert.strictEqual(inst.ok, true);
      const st = await queryWindowsTask({ runCommand: runner });
      assert.strictEqual(st.installed, true);
      assert.strictEqual(st.running, true);
      assert.strictEqual((await startWindowsTask({ runCommand: runner })).ok, true);
      assert.strictEqual((await stopWindowsTask({ runCommand: runner })).ok, true);
      assert.strictEqual((await uninstallWindowsTask({ runCommand: runner })).ok, true);
      assert.deepStrictEqual(
        calls.map((c) => `${c.cmd} ${c.args[0]}`),
        ['schtasks /Create', 'schtasks /Query', 'schtasks /Run', 'schtasks /End', 'schtasks /Delete']
      );
    });
  });
});
