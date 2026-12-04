import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runDoctor, type DoctorDeps, type CommandOutput } from '../../src/core/doctor.ts';
import { handleDoctor } from '../../src/cli.ts';
import { readBondVersionFromEnv } from '../../src/core/doctor.ts';
/** bond's pin in runner/versions.env: the minimum setup and doctor ask for. */
const BOND_PIN = readBondVersionFromEnv();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-orchestrator.js');

function okCmd(stdout: string): CommandOutput {
  return { ok: true, stdout, stderr: '' };
}

function failCmd(stderr = '', error = 'failed'): CommandOutput {
  return { ok: false, stdout: '', stderr, error };
}

describe('bond-app doctor (P1)', () => {
  let tmpDir: string;
  let dataDir: string;
  let homeDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-doctor-test-'));
    dataDir = path.join(tmpDir, 'data-dir');
    homeDir = path.join(tmpDir, 'bond-app-home');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
    fs.mkdirSync(homeDir, { recursive: true });
    const unitDir = path.join(tmpDir, '.config', 'systemd', 'user');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(path.join(unitDir, 'bond-orchestrator.service'), '[Unit]\n', 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function healthyDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
    return {
      nodeVersion: '22.15.0',
      platform: 'linux',
      expectedRecipeHash: () => 'deadbeef01234567',
      getFreeSpaceBytes: () => 20 * 1024 * 1024 * 1024,
      checkHealth: async () => ({ ok: true, statusCode: 200 }),
      fetchSetupState: async () => null,
      serviceDeps: {
        homeDir: tmpDir,
        xdgConfigHome: path.join(tmpDir, '.config'),
      },
      runCommand: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1, build ce12230');
        if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
        if (cmd === 'docker' && args[0] === 'image') return okCmd('deadbeef01234567');
        if (cmd === 'bond-app') return okCmd('bond-app 0.1.20');
        if (cmd === 'hc') return okCmd('hc 0.1.22');
        if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
        if (cmd === 'gh') return okCmd('gh version 2.60.0');
        if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd('HOME=/tmp');
        if (cmd === 'systemctl' && args[1] === 'is-active') return okCmd('active');
        if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled');
        return failCmd('unexpected command');
      },
      ...overrides,
    };
  }

  it('reports ok=true when all checks pass', async () => {
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps(),
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.platform, 'linux');
    assert.strictEqual(report.summary.fail, 0);
    assert.strictEqual(report.summary.warn, 0);
    assert.strictEqual(report.checks.length, 10);
    assert.ok(report.checks.every((c) => c.status === 'ok'));
  });

  it('a bond-app that is not Bond (the old orchestrator package) fails with the fix', async () => {
    const healthy = healthyDeps();
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({ runCommand: async (cmd, args) => (cmd === 'bond-app' ? okCmd('0.3.30\n') : healthy.runCommand!(cmd, args)) }),
    });
    const check = report.checks.find((c) => c.id === 'bond-app')!;
    assert.strictEqual(check.status, 'fail');
    assert.match(check.detail, /is not Bond/);
    assert.match(check.fix ?? '', /npm uninstall -g @jmanuelcorral\/bond-app/);
  });

  it('says Bond is installed but cannot start when a system library is missing', async () => {
    const healthy = healthyDeps();
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({
        runCommand: async (cmd, args) =>
          cmd === 'bond-app'
            ? failCmd('bond-app: error while loading shared libraries: libxcb.so.1: cannot open shared object file: No such file or directory')
            : healthy.runCommand!(cmd, args),
      }),
    });
    const check = report.checks.find((c) => c.id === 'bond-app')!;
    assert.strictEqual(check.status, 'fail');
    assert.match(check.detail, /installed but cannot start: missing system library libxcb\.so\.1/);
    assert.match(check.fix ?? '', /apt install libxcb1 libxkbcommon0/);
    assert.match(check.fix ?? '', /pacman -S libxcb libxkbcommon/);
  });

  it('fails with platform-specific fixes on linux, darwin, and win32', async () => {
    const brokenDeps = (platform: NodeJS.Platform): DoctorDeps =>
      healthyDeps({
        platform,
        nodeVersion: '20.10.0',
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return failCmd('permission denied while trying to connect to the Docker daemon socket');
          return failCmd('not found');
        },
      });

    const linux = await runDoctor({ dataDir, home: homeDir, deps: brokenDeps('linux') });
    assert.strictEqual(linux.ok, false);
    assert.strictEqual(linux.platform, 'linux');
    assert.match(linux.checks.find((c) => c.id === 'node')!.fix!, /nvm/);
    assert.match(linux.checks.find((c) => c.id === 'docker')!.fix!, /usermod -aG docker/);
    assert.match(linux.checks.find((c) => c.id === 'bond-app')!.fix!, /linux-x86_64/);

    const macos = await runDoctor({ dataDir, home: homeDir, deps: brokenDeps('darwin') });
    assert.strictEqual(macos.ok, false);
    assert.strictEqual(macos.platform, 'macos');
    assert.match(macos.checks.find((c) => c.id === 'node')!.fix!, /brew install node@22/);
    assert.match(macos.checks.find((c) => c.id === 'docker')!.fix!, /Docker Desktop/);
    assert.match(macos.checks.find((c) => c.id === 'bond-app')!.fix!, /macos-aarch64/);

    const win = await runDoctor({ dataDir, home: homeDir, deps: brokenDeps('win32') });
    assert.strictEqual(win.ok, false);
    assert.strictEqual(win.platform, 'windows');
    assert.match(win.checks.find((c) => c.id === 'node')!.fix!, /winget/);
    assert.match(win.checks.find((c) => c.id === 'hc')!.fix!, /windows-x86_64\.zip/);
    assert.match(win.checks.find((c) => c.id === 'bond-app')!.fix!, /windows-x86_64/);
  });

  it('treats missing gh, stopped orchestrator, and missing runner image as warnings (ok=true)', async () => {
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({
        checkHealth: async () => ({ ok: false }),
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return failCmd('No such image');
          if (cmd === 'bond-app') return okCmd('bond-app 0.1.20');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'gh') return failCmd('not found');
          if (cmd === 'systemctl' && args[1] === 'show-environment') return okCmd('HOME=/tmp');
          if (cmd === 'systemctl' && args[1] === 'is-active') return okCmd('active');
          if (cmd === 'systemctl' && args[1] === 'is-enabled') return okCmd('enabled');
          return failCmd('unexpected');
        },
      }),
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.summary.fail, 0);
    assert.strictEqual(report.summary.warn, 3);
    assert.strictEqual(report.checks.find((c) => c.id === 'gh')!.status, 'warn');
    assert.strictEqual(report.checks.find((c) => c.id === 'orchestrator')!.status, 'warn');
    assert.strictEqual(report.checks.find((c) => c.id === 'runner-image')!.status, 'warn');
  });

  it('flags insecure token permissions on POSIX as fail', async () => {
    fs.chmodSync(path.join(dataDir, 'token'), 0o644);
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({ platform: 'linux' }),
    });
    assert.strictEqual(report.ok, false);
    const check = report.checks.find((c) => c.id === 'data-dir')!;
    assert.strictEqual(check.status, 'fail');
    assert.match(check.fix!, /chmod 600/);
  });

  it('flags low disk space when runner image is missing', async () => {
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({
        getFreeSpaceBytes: () => 1 * 1024 * 1024 * 1024,
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return failCmd('No such image');
          if (cmd === 'bond-app') return okCmd('bond-app 0.1.20');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'gh') return okCmd('gh 2.60.0');
          return failCmd('unexpected');
        },
      }),
    });
    assert.strictEqual(report.ok, false);
    assert.strictEqual(report.checks.find((c) => c.id === 'docker')!.status, 'fail');
  });

  it('flags outdated runner image recipe as warn', async () => {
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({
        expectedRecipeHash: () => 'newrecipe1234567',
      }),
    });
    assert.strictEqual(report.ok, true);
    const img = report.checks.find((c) => c.id === 'runner-image')!;
    assert.strictEqual(img.status, 'warn');
    assert.match(img.detail, /outdated/);
  });

  it('handleDoctor returns 0 on pass and 1 on fail with --json', async () => {
    const origLog = console.log;
    const lines: string[] = [];
    console.log = (s: unknown) => lines.push(String(s));
    try {
      const codeOk = await handleDoctor(['--json', '--data-dir', dataDir, '--home', homeDir], healthyDeps());
      assert.strictEqual(codeOk, 0);
      const parsed = JSON.parse(lines.join('\n'));
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(Array.isArray(parsed.checks), true);

      lines.length = 0;
      const codeFail = await handleDoctor(
        ['--json', '--data-dir', dataDir, '--home', homeDir],
        healthyDeps({ nodeVersion: '18.0.0' })
      );
      assert.strictEqual(codeFail, 1);
      const parsedFail = JSON.parse(lines.join('\n'));
      assert.strictEqual(parsedFail.ok, false);
    } finally {
      console.log = origLog;
    }
  });

  it('uses live orchestrator /api/v1/setup image state when running and --image is not passed', async () => {
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      deps: healthyDeps({
        fetchSetupState: async () => ({
          image: { present: true, recipe: 'deadbeef01234567' },
          recipe: 'deadbeef01234567',
        }),
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') return failCmd('default image not found');
          if (cmd === 'bond-app') return okCmd('bond-app 0.1.20');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'gh') return okCmd('gh 2.60.0');
          return failCmd('unexpected');
        },
      }),
    });
    const img = report.checks.find((c) => c.id === 'runner-image')!;
    assert.strictEqual(img.status, 'ok');
    assert.strictEqual(img.meta?.source, 'api');
  });

  it('respects --image override even when orchestrator is running', async () => {
    let inspectedImage = '';
    const report = await runDoctor({
      dataDir,
      home: homeDir,
      runnerImage: 'custom-runner:v9',
      deps: healthyDeps({
        fetchSetupState: async () => {
          throw new Error('should not be called when --image is explicit');
        },
        runCommand: async (cmd, args) => {
          if (cmd === 'docker' && args[0] === '--version') return okCmd('Docker version 27.3.1');
          if (cmd === 'docker' && args[0] === 'info') return okCmd('27.3.1');
          if (cmd === 'docker' && args[0] === 'image') {
            inspectedImage = args[2];
            return okCmd('deadbeef01234567');
          }
          if (cmd === 'bond-app') return okCmd('bond-app 0.1.20');
          if (cmd === 'hc') return okCmd('hc 0.1.22');
          if (cmd === 'bond') return okCmd(`bond ${BOND_PIN}`);
          if (cmd === 'gh') return okCmd('gh 2.60.0');
          return failCmd('unexpected');
        },
      }),
    });
    assert.strictEqual(inspectedImage, 'custom-runner:v9');
    assert.strictEqual(report.checks.find((c) => c.id === 'runner-image')!.status, 'ok');
  });

  it('CLI doctor --help exits 0 and shows usage', () => {
    const res = spawnSync(process.execPath, [binScript, 'doctor', '--help'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.strictEqual(res.status, 0);
    assert.match(res.stdout, /Usage: bond-orchestrator doctor/);
    assert.match(res.stdout, /--json/);
  });
});
