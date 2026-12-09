import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  getServiceStatus,
  readServiceTarget,
  installService,
  renderLaunchdPlist,
  renderSystemdUnit,
  restartService,
  startService,
  stopService,
  uninstallService,
  type ServiceDeps,
} from '../../src/core/service.ts';
import { runDoctor, type CommandOutput, type DoctorDeps } from '../../src/core/doctor.ts';
import { runSetup, type FetchLike, type SetupDeps } from '../../src/core/setup-install.ts';
import { handleStart, runCli } from '../../src/cli.ts';
import { readBondVersionFromEnv } from '../../src/core/doctor.ts';
/** bond's pin in runner/versions.env: the minimum setup and doctor ask for. */
const BOND_PIN = readBondVersionFromEnv();

/** The package's own version: a faked installed bond-app is never older than this checkout. */
const PKG_VERSION: string = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-orchestrator.js');

function okCmd(stdout = ''): CommandOutput {
  return { ok: true, stdout, stderr: '' };
}

function failCmd(stderr = 'failed', error = 'failed'): CommandOutput {
  return { ok: false, stdout: '', stderr, error };
}

describe('bond-app service (P3)', () => {
  let tmpDir: string;
  let homeDir: string;
  let xdgConfigHome: string;
  let dataDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-service-test-'));
    homeDir = path.join(tmpDir, 'home');
    xdgConfigHome = path.join(homeDir, '.config');
    dataDir = path.join(homeDir, '.bond-app');
    fs.mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Linux systemd --user: generates exact unit file with env vars and runs daemon-reload + enable --now', async () => {
    const calls: string[] = [];
    const deps: ServiceDeps = {
      platform: 'linux',
      homeDir,
      xdgConfigHome,
      nodePath: '/usr/local/bin/node',
      binPath: '/opt/bond-app/bin/bond-app.js',
      env: {
        BOND_APP_DATA_DIR: dataDir,
        RUNNER_IMAGE: 'custom-runner:v2',
        PATH: '/home/me/.local/bin:/usr/bin:relative/ignored',
      },
      runCommand: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd('HOME=/tmp');
        if (cmd === 'systemctl' && args[1] === 'daemon-reload') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'enable') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'is-active') return okCmd('active\n');
        if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled\n');
        if (cmd === 'systemctl' && args[1] === 'start') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'stop') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'restart') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'disable') return okCmd();
        return failCmd('unexpected');
      },
    };

    const installRes = await installService({ port: 3456, dataDir, deps });
    assert.strictEqual(installRes.ok, true);
    assert.strictEqual(installRes.manager, 'systemd');
    const expectedUnitPath = path.join(xdgConfigHome, 'systemd', 'user', 'bond-orchestrator.service');
    assert.strictEqual(installRes.unitPath, expectedUnitPath);
    assert.ok(fs.existsSync(expectedUnitPath));

    const unitContent = fs.readFileSync(expectedUnitPath, 'utf8');
    const expectedContent = renderSystemdUnit({
      nodePath: '/usr/local/bin/node',
      binPath: '/opt/bond-app/bin/bond-app.js',
      port: 3456,
      dataDir,
      runnerImage: 'custom-runner:v2',
      servicePath: `/home/me/.local/bin:/usr/bin:/usr/local/bin:${homeDir}/.local/bin:/bin:/usr/sbin:/sbin`,
    });
    assert.strictEqual(unitContent, expectedContent);
    assert.ok(unitContent.includes('Environment=PATH=/home/me/.local/bin:/usr/bin:/usr/local/bin:'), 'the installer\'s PATH first, node and the usual folders after');
    assert.ok(unitContent.includes(`ExecStart=/usr/local/bin/node /opt/bond-app/bin/bond-app.js start --as-service --port 3456 --data-dir ${dataDir}`));
    assert.ok(unitContent.includes('Restart=on-failure'));
    assert.ok(unitContent.includes('WantedBy=default.target'));
    assert.ok(unitContent.includes(`Environment=BOND_APP_DATA_DIR=${dataDir}`));
    assert.ok(unitContent.includes('Environment=RUNNER_IMAGE=custom-runner:v2'));

    assert.deepStrictEqual(calls, [
      'systemctl --user show-environment',
      'systemctl --user daemon-reload',
      'systemctl --user enable --now bond-orchestrator.service',
    ]);

    calls.length = 0;
    const statusRes = await getServiceStatus({ dataDir, deps });
    assert.strictEqual(statusRes.installed, true);
    assert.strictEqual(statusRes.active, true);
    assert.strictEqual(statusRes.enabled, true);

    assert.strictEqual((await stopService({ dataDir, deps })).ok, true);
    assert.strictEqual((await startService({ dataDir, deps })).ok, true);
    assert.strictEqual((await restartService({ dataDir, deps })).ok, true);
    assert.strictEqual((await uninstallService({ dataDir, deps })).ok, true);
    assert.strictEqual(fs.existsSync(expectedUnitPath), false);

    assert.deepStrictEqual(calls, [
      'systemctl --user show-environment',
      'systemctl --user is-active bond-orchestrator.service',
      'systemctl --user is-enabled bond-orchestrator.service',
      'systemctl --user show-environment',
      'systemctl --user stop bond-orchestrator.service',
      'systemctl --user show-environment',
      'systemctl --user start bond-orchestrator.service',
      'systemctl --user show-environment',
      'systemctl --user restart bond-orchestrator.service',
      'systemctl --user show-environment',
      'systemctl --user disable --now bond-orchestrator.service',
      'systemctl --user daemon-reload',
    ]);
  });

  it('Linux without systemd --user: reports unavailable cleanly without writing unit', async () => {
    const deps: ServiceDeps = {
      platform: 'linux',
      homeDir,
      xdgConfigHome,
      runCommand: async () => failCmd('Failed to connect to bus: No medium found'),
    };

    const res = await installService({ dataDir, deps });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.available, false);
    assert.match(res.detail, /systemd --user is not available/i);
    assert.strictEqual(fs.existsSync(path.join(xdgConfigHome, 'systemd', 'user', 'bond-orchestrator.service')), false);
  });

  it('install and uninstall remove the legacy bond-app service (systemd, launchd, Windows)', async () => {
    const calls: string[] = [];
    const runCommand = async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return okCmd('');
    };
    // systemd: the old unit goes before the new one starts; status says it is there.
    const legacyUnit = path.join(xdgConfigHome, 'systemd', 'user', 'bond-app.service');
    fs.mkdirSync(path.dirname(legacyUnit), { recursive: true });
    fs.writeFileSync(legacyUnit, '[Unit]\n');
    const linux: ServiceDeps = { platform: 'linux', homeDir, xdgConfigHome, nodePath: '/n', binPath: '/b.js', runCommand };
    assert.strictEqual((await getServiceStatus({ dataDir, deps: linux })).legacy, true);
    const inst = await installService({ dataDir, deps: linux });
    assert.strictEqual(inst.ok, true);
    assert.match(inst.detail, /removed legacy .*bond-app\.service/);
    assert.strictEqual(fs.existsSync(legacyUnit), false);
    assert.ok(calls.indexOf('systemctl --user disable --now bond-app.service') < calls.indexOf('systemctl --user enable --now bond-orchestrator.service'));
    assert.strictEqual((await getServiceStatus({ dataDir, deps: linux })).legacy, undefined);

    // A custom --name has no legacy twin: the old unit is left alone.
    fs.writeFileSync(legacyUnit, '[Unit]\n');
    calls.length = 0;
    await uninstallService({ dataDir, serviceName: 'mine', deps: linux });
    assert.ok(fs.existsSync(legacyUnit));
    await uninstallService({ dataDir, deps: linux });
    assert.strictEqual(fs.existsSync(legacyUnit), false);
    assert.ok(calls.includes('systemctl --user disable --now bond-app.service'));

    // launchd
    const legacyPlist = path.join(homeDir, 'Library', 'LaunchAgents', 'dev.bond-app.orchestrator.plist');
    fs.mkdirSync(path.dirname(legacyPlist), { recursive: true });
    fs.writeFileSync(legacyPlist, '<plist/>');
    calls.length = 0;
    await uninstallService({ dataDir, deps: { platform: 'darwin', homeDir, uid: 502, runCommand } });
    assert.strictEqual(fs.existsSync(legacyPlist), false);
    assert.ok(calls.includes(`launchctl bootout gui/502 ${legacyPlist}`));

    // Windows: the old scheduled task is ended and deleted.
    const winCalls: string[] = [];
    const winRun = async (cmd: string, args: string[]) => {
      winCalls.push(`${cmd} ${args.join(' ')}`);
      if (args[0] === '/Query') return args[2] === 'bond-app' ? okCmd('TaskName: \\bond-app\nStatus: Running\n') : failCmd('ERROR: not found');
      return okCmd('');
    };
    const win = await uninstallService({ dataDir, deps: { platform: 'win32', homeDir, runCommand: winRun } });
    assert.match(win.detail, /removed legacy task 'bond-app'/);
    assert.ok(winCalls.includes('schtasks /End /TN bond-app'));
    assert.ok(winCalls.includes('schtasks /Delete /TN bond-app /F'));
  });

  it('macOS launchd: generates exact plist with RunAtLoad/KeepAlive/logs and runs launchctl bootstrap/bootout', async () => {
    const calls: string[] = [];
    const deps: ServiceDeps = {
      platform: 'darwin',
      homeDir,
      uid: 502,
      nodePath: '/opt/homebrew/bin/node',
      binPath: '/opt/bond-app/bin/bond-app.js',
      env: {
        BOND_APP_DATA_DIR: dataDir,
        RUNNER_IMAGE: 'bond-app-runner:p5',
        PATH: '/usr/bin:/bin',
      },
      runCommand: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        if (cmd === 'launchctl' && args[0] === 'bootout') return okCmd();
        if (cmd === 'launchctl' && args[0] === 'bootstrap') return okCmd();
        if (cmd === 'launchctl' && args[0] === 'print') return okCmd('state = running');
        if (cmd === 'launchctl' && args[0] === 'kickstart') return okCmd();
        return failCmd('unexpected');
      },
    };

    const installRes = await installService({ port: 3000, dataDir, deps });
    assert.strictEqual(installRes.ok, true);
    assert.strictEqual(installRes.manager, 'launchd');
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', 'io.github.bond-labs-hq.orchestrator.plist');
    assert.strictEqual(installRes.unitPath, plistPath);
    assert.ok(fs.existsSync(plistPath));

    const content = fs.readFileSync(plistPath, 'utf8');
    const expectedPlist = renderLaunchdPlist({
      label: 'io.github.bond-labs-hq.orchestrator',
      nodePath: '/opt/homebrew/bin/node',
      binPath: '/opt/bond-app/bin/bond-app.js',
      port: 3000,
      dataDir,
      runnerImage: 'bond-app-runner:p5',
      servicePath: `/usr/bin:/bin:/opt/homebrew/bin:${homeDir}/.local/bin:${homeDir}/.orbstack/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/local/bin:/usr/sbin:/sbin`,
    });
    assert.strictEqual(content, expectedPlist);
    // launchd starts the service with a minimal PATH: docker (OrbStack, Docker Desktop), hc and bond must be found.
    assert.match(content, /<key>PATH<\/key>\n    <string>[^<]*\/\.orbstack\/bin[^<]*<\/string>/);
    assert.ok(content.includes('<key>RunAtLoad</key>'));
    assert.ok(content.includes('<key>KeepAlive</key>'));
    assert.ok(content.includes(`<string>${path.join(dataDir, 'orchestrator.log')}</string>`));
    assert.ok(content.includes('<key>RUNNER_IMAGE</key>'));
    assert.ok(content.includes('<string>bond-app-runner:p5</string>'));

    assert.deepStrictEqual(calls, [
      `launchctl bootout gui/502 ${plistPath}`,
      `launchctl bootstrap gui/502 ${plistPath}`,
    ]);

    calls.length = 0;
    const statusRes = await getServiceStatus({ dataDir, deps });
    assert.strictEqual(statusRes.installed, true);
    assert.strictEqual(statusRes.active, true);

    assert.strictEqual((await restartService({ dataDir, deps })).ok, true);
    assert.strictEqual((await stopService({ dataDir, deps })).ok, true);
    assert.strictEqual((await uninstallService({ dataDir, deps })).ok, true);
    assert.strictEqual(fs.existsSync(plistPath), false);

    assert.deepStrictEqual(calls, [
      'launchctl print gui/502/io.github.bond-labs-hq.orchestrator',
      'launchctl kickstart -k gui/502/io.github.bond-labs-hq.orchestrator',
      `launchctl bootout gui/502 ${plistPath}`,
      `launchctl bootout gui/502 ${plistPath}`,
    ]);
  });

  it('Windows: the service is a scheduled task at logon (schtasks), installed, started, queried and removed', async () => {
    const calls: string[][] = [];
    let installed = false;
    let running = false;
    const runCommand = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd !== 'schtasks') return { ok: false, stdout: '', stderr: 'unexpected' };
      if (args[0] === '/Create') { installed = true; return { ok: true, stdout: 'SUCCESS', stderr: '' }; }
      if (args[0] === '/Run') { running = installed; return { ok: installed, stdout: '', stderr: '' }; }
      if (args[0] === '/End') { running = false; return { ok: true, stdout: '', stderr: '' }; }
      if (args[0] === '/Delete') { installed = false; return { ok: true, stdout: '', stderr: '' }; }
      if (args[0] === '/Query') return installed ? { ok: true, stdout: `TaskName: \\bond-app\nStatus: ${running ? 'Running' : 'Ready'}\n`, stderr: '' } : { ok: false, stdout: '', stderr: 'ERROR: not found' };
      return { ok: false, stdout: '', stderr: '' };
    };
    const deps: ServiceDeps = { platform: 'win32', homeDir, runCommand, nodePath: 'C:\\node\\node.exe', binPath: 'C:\\bond-app\\bin\\bond-app.js' };
    const before = await getServiceStatus({ deps });
    assert.deepStrictEqual([before.supported, before.installed], [true, false]);
    const inst = await installService({ deps, port: 3000, dataDir: 'C:\\Users\\u\\.bond-app' });
    assert.deepStrictEqual([inst.ok, inst.installed, inst.active], [true, true, true]);
    const create = calls.find((c) => c[1] === '/Create')!;
    assert.ok(create.includes('ONLOGON') && create.join(' ').includes('bond-app.js'), create.join(' '));
    assert.strictEqual((await stopService({ deps })).active, false);
    assert.strictEqual((await restartService({ deps })).active, true);
    const gone = await uninstallService({ deps });
    assert.deepStrictEqual([gone.ok, gone.installed], [true, false]);
  });

  it('bond-app start detects port occupied by active user service and prints stop command', async () => {
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(' '));
    let bootstrapCalled = false;
    try {
      const unitDir = path.join(xdgConfigHome, 'systemd', 'user');
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'), '[Unit]\n', 'utf8');
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dataDir, 'setup.json'), JSON.stringify({ version: '0.1.6', at: '2026-11-25T00:00:00Z' }));

      const code = await handleStart(
        ['--port', '3000', '--data-dir', dataDir],
        async () => {
          bootstrapCalled = true;
          return { server: {}, orchestrator: {}, port: 3000 };
        },
        () => undefined,
        {
          isTTY: false,
          serviceDeps: {
            platform: 'linux',
            homeDir,
            xdgConfigHome,
            runCommand: async (cmd, args) => {
              if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd();
              if (cmd === 'systemctl' && args[1] === 'is-active') return okCmd('active\n');
              if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled\n');
              return failCmd();
            },
          },
        }
      );
      assert.strictEqual(code, 1);
      assert.strictEqual(bootstrapCalled, false);
      const out = errors.join('\n');
      assert.match(out, /already in use by the bond-orchestrator user service/i);
      assert.match(out, /bond-orchestrator service stop/);
    } finally {
      console.error = origErr;
    }
  });

  it('readServiceTarget reads --port and --data-dir from a systemd unit or a plist; null when they are missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-target-'));
    try {
      const unit = path.join(dir, 'a.service');
      fs.writeFileSync(unit, '[Service]\nExecStart=/usr/bin/node "/a b/x.js" start --as-service --port 6969 --data-dir "/h/my \\"data\\""\n');
      assert.deepStrictEqual(readServiceTarget(unit), { port: 6969, dataDir: '/h/my "data"' });
      const plist = path.join(dir, 'a.plist');
      fs.writeFileSync(plist, '<key>ProgramArguments</key>\n<array>\n<string>/n</string>\n<string>--port</string>\n<string>7000</string>\n<string>--data-dir</string>\n<string>/d&amp;e</string>\n</array>');
      assert.deepStrictEqual(readServiceTarget(plist), { port: 7000, dataDir: '/d&e' });
      fs.writeFileSync(unit, '[Unit]\n');
      assert.strictEqual(readServiceTarget(unit), null);
      assert.strictEqual(readServiceTarget(path.join(dir, 'missing.service')), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a foreground start next to the active service: refused on its port or its data dir, allowed elsewhere', async () => {
    const unitDir = path.join(xdgConfigHome, 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    const svcData = path.join(homeDir, 'svc data');
    fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'),
      `[Service]\nExecStart=/usr/bin/node /x/bond-orchestrator.js start --as-service --port 6969 --data-dir "${svcData}"\n`, 'utf8');
    const serviceDeps = {
      platform: 'linux' as const,
      homeDir,
      xdgConfigHome,
      runCommand: async (cmd: string, args: string[]) => {
        if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'is-active') return okCmd('active\n');
        if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled\n');
        return failCmd();
      },
    };
    const otherData = path.join(homeDir, 'other');
    const errors: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(' '));
    try {
      const run = async (args: string[]) => {
        let booted = false;
        const p = handleStart(args, async () => {
          booted = true;
          return { server: { close: (cb?: () => void) => cb?.() }, orchestrator: { stop: async () => {} }, port: 1 };
        }, () => undefined, { isTTY: false, checkHealth: async () => ({ ok: false }), serviceDeps });
        await new Promise((r) => setTimeout(r, 50));
        if (booted) {
          process.emit('SIGINT');
        }
        return { code: await p, booted };
      };
      errors.length = 0;
      assert.deepStrictEqual(await run(['--port', '6969', '--data-dir', otherData]), { code: 1, booted: false });
      assert.match(errors.join('\n'), /port 6969 is already in use by the bond-orchestrator user service/);
      errors.length = 0;
      assert.deepStrictEqual(await run(['--port', '6970', '--data-dir', svcData]), { code: 1, booted: false });
      assert.match(errors.join('\n'), /two orchestrators cannot share it/);
      errors.length = 0;
      assert.deepStrictEqual(await run(['--port', '6970', '--data-dir', otherData]), { code: 0, booted: true });
      assert.doesNotMatch(errors.join('\n'), /user service/);
    } finally {
      console.error = origErr;
    }
  });

  it('the service starting itself (--as-service, or launchd naming the job) is not «port in use by the service» (issue #5)', async () => {
    for (const [args, env] of [[['--as-service'], undefined], [[], 'dev.bond-app.orchestrator']] as const) {
      const prev = process.env.XPC_SERVICE_NAME;
      if (env) process.env.XPC_SERVICE_NAME = env;
      else delete process.env.XPC_SERVICE_NAME;
      let bootstrapCalled = false;
      const startPromise = handleStart(
        [...args, '--port', '3000', '--data-dir', dataDir],
        async () => {
          bootstrapCalled = true;
          return { server: { close: (cb?: () => void) => cb?.() }, orchestrator: { stop: async () => {} }, port: 3000 };
        },
        () => undefined,
        {
          isTTY: false,
          checkHealth: async () => ({ ok: false }),
          serviceDeps: {
            platform: 'darwin',
            homeDir,
            uid: 501,
            runCommand: async (cmd, a) => (cmd === 'launchctl' && a[0] === 'print' ? okCmd('state = running') : failCmd()),
          },
        }
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(bootstrapCalled, true, `starts with ${args.join(' ') || `XPC_SERVICE_NAME=${env}`}`);
      process.emit('SIGINT');
      assert.strictEqual(await startPromise, 0);
      if (prev === undefined) delete process.env.XPC_SERVICE_NAME;
      else process.env.XPC_SERVICE_NAME = prev;
    }
  });

  it('bond-app doctor reports user service installed/active and installed/inactive states', async () => {
    const unitDir = path.join(xdgConfigHome, 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'), '[Unit]\n', 'utf8');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    const herdrHome = path.join(homeDir, '.config', 'bond-app');
    fs.mkdirSync(herdrHome, { recursive: true });

    const makeDoctorDeps = (svcActive: boolean): DoctorDeps => ({
      nodeVersion: '22.15.0',
      platform: 'linux',
      expectedRecipeHash: () => 'deadbeef01234567',
      getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
      checkHealth: async () => ({ ok: svcActive }),
      fetchSetupState: async () => null,
      serviceDeps: { homeDir, xdgConfigHome },
      runCommand: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
        if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
        if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
        if (cmd === 'bond-app') return okCmd('bond-app 1.0.0');
        if (cmd === 'hc') return okCmd('hc 0.1.22');
        if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
        if (cmd === 'gh') return okCmd('gh version 2.60.0');
        if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd();
        if (cmd === 'systemctl' && args[1] === 'is-active') return svcActive ? okCmd('active') : failCmd('inactive');
        if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled');
        return failCmd();
      },
    });

    const activeReport = await runDoctor({ dataDir, home: herdrHome, deps: makeDoctorDeps(true) });
    const activeCheck = activeReport.checks.find((c) => c.id === 'service')!;
    assert.strictEqual(activeCheck.status, 'ok');
    assert.match(activeCheck.detail, /installed and active/);

    const inactiveReport = await runDoctor({ dataDir, home: herdrHome, deps: makeDoctorDeps(false) });
    const inactiveCheck = inactiveReport.checks.find((c) => c.id === 'service')!;
    assert.strictEqual(inactiveCheck.status, 'warn');
    assert.match(inactiveCheck.detail, /installed but not active/);
    assert.strictEqual(inactiveCheck.fix, 'bond-orchestrator service start');
  });

  it('bond-app setup installs service by default with --yes, waits for API before opening Bond, and skips with --no-service', async () => {
    const order: string[] = [];
    let healthPolls = 0;

    const commonDeps: SetupDeps = {
      homeDir,
      dataDir,
      appHome: path.join(homeDir, '.config', 'bond-app'),
      xdgDataHome: path.join(homeDir, '.local', 'share'),
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '22.15.0',
      pathEnv: '/usr/local/bin:/usr/bin',
      isTTY: false,
      log: () => {},
      errorLog: () => {},
      fetch: (async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) })) as unknown as FetchLike,
      doctorDeps: {
        expectedRecipeHash: () => 'deadbeef01234567',
        getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
        fetchSetupState: async () => null,
      },
      runCommand: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
        if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
        if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
        if (cmd === 'bond-app') return okCmd('bond-app 1.0.0');
        if (cmd === 'hc') return okCmd('hc 0.1.22');
        if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
        if (cmd === 'bond-app') return okCmd(`bond-app ${PKG_VERSION}`);
        if (cmd === 'npm' && args[0] === 'ls') return okCmd(JSON.stringify({ dependencies: { '@bond-labs-hq/bond-orchestrator': { version: PKG_VERSION } } }));
        if (cmd === 'gh') return okCmd('gh version 2.60.0');
        return failCmd();
      },
      installService: async () => {
        order.push('installService');
        return {
          ok: true,
          action: 'install',
          manager: 'systemd',
          supported: true,
          available: true,
          installed: true,
          active: true,
          unitPath: path.join(xdgConfigHome, 'systemd', 'user', 'bond-orchestrator.service'),
          serviceName: 'bond-orchestrator',
          detail: 'installed and started',
        };
      },
      checkHealth: async () => {
        healthPolls++;
        order.push(`checkHealth#${healthPolls}`);
        return { ok: healthPolls >= 2 };
      },
      openBondApp: async () => {
        order.push('openBondApp');
      },
    };

    const withService = await runSetup({ yes: true, deps: commonDeps });
    assert.strictEqual(withService.ok, true);
    assert.deepStrictEqual(order, ['installService', 'checkHealth#1', 'checkHealth#2', 'openBondApp']);
    assert.strictEqual(withService.steps.find((s) => s.id === 'service')?.ok, true);
    assert.strictEqual(withService.steps.find((s) => s.id === 'service')?.skipped, undefined);

    order.length = 0;
    const withoutService = await runSetup({ yes: true, noService: true, deps: commonDeps });
    assert.strictEqual(withoutService.ok, true);
    assert.deepStrictEqual(order, ['openBondApp']);
    assert.strictEqual(withoutService.steps.find((s) => s.id === 'service')?.skipped, true);
  });

  it('CLI routes bond-app service --help and subcommands cleanly', async () => {
    const res = spawnSync(process.execPath, [binScript, 'service', '--help'], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /bond-orchestrator service <action>/);

    const winCode = await runCli(['service', 'status'], {
      serviceDeps: { platform: 'win32', homeDir },
    });
    assert.strictEqual(winCode, 1);
  });

  it('stableBinPath: from npx, the service points at the global install; otherwise the copy itself', async () => {
    const { stableBinPath } = await import('../../src/core/service.ts');
    const fsm = await import('node:fs');
    const osm = await import('node:os');
    const pm = await import('node:path');
    const root = fsm.mkdtempSync(pm.join(osm.tmpdir(), 'bond-npmroot-'));
    try {
      const npx = '/home/u/.npm/_npx/ab12/node_modules/@bond-labs-hq/bond-orchestrator/bin/bond-orchestrator.js';
      assert.strictEqual(stableBinPath(npx, () => root), npx, 'no global install yet: keep the copy');
      const global = pm.join(root, '@bond-labs-hq', 'bond-orchestrator', 'bin', 'bond-orchestrator.js');
      fsm.mkdirSync(pm.dirname(global), { recursive: true });
      fsm.writeFileSync(global, '');
      assert.strictEqual(stableBinPath(npx, () => root), global);
      assert.strictEqual(stableBinPath('/usr/lib/node_modules/@bond-labs-hq/bond-orchestrator/bin/bond-orchestrator.js', () => { throw new Error('not called'); }), '/usr/lib/node_modules/@bond-labs-hq/bond-orchestrator/bin/bond-orchestrator.js');
    } finally {
      fsm.rmSync(root, { recursive: true, force: true });
    }
  });
});
