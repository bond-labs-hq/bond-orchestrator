import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runCli, queryStatus, openHerdrApp, findExecutable, checkHttpHealth } from '../../src/cli.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-app.js');

function runBin(args: string[], env: NodeJS.ProcessEnv = process.env): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(process.execPath, [binScript, ...args], {
    cwd: repoRoot,
    env: { ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('bond-app CLI (P8)', () => {
  let tmpDir: string;
  let testHome: string;
  let testDataDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-cli-test-'));
    testHome = path.join(tmpDir, 'herdr-app-home');
    testDataDir = path.join(tmpDir, 'data-dir');
    fs.mkdirSync(testHome, { recursive: true });
    fs.mkdirSync(testDataDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('version and help', () => {
    it('--version, -v, and version output version 0.1.0 with exit 0', () => {
      for (const flag of ['--version', '-v', 'version']) {
        const res = runBin([flag]);
        assert.strictEqual(res.status, 0, `failed for flag ${flag}: ${res.stderr}`);
        assert.strictEqual(res.stdout.trim(), '0.1.0');
      }
    });

    it('--help, -h, help, and bare invocation output usage with exit 0', () => {
      for (const args of [['--help'], ['-h'], ['help'], []]) {
        const res = runBin(args);
        assert.strictEqual(res.status, 0, `failed for args ${args.join(' ')}: ${res.stderr}`);
        assert.match(res.stdout, /Usage: bond-app <command> \[options\]/);
        assert.match(res.stdout, /start/);
        assert.match(res.stdout, /install/);
        assert.match(res.stdout, /open/);
        assert.match(res.stdout, /status/);
      }
    });

    it('rejects unknown commands with exit 1 and usage', () => {
      const res = runBin(['unknown-subcommand']);
      assert.strictEqual(res.status, 1);
      assert.match(res.stderr, /unknown command 'unknown-subcommand'/);
      assert.match(res.stdout, /Usage: bond-app/);
    });
  });

  describe('bond-app install', () => {
    it('shows help with install --help', () => {
      const res = runBin(['install', '--help']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Usage: bond-app install/);
      assert.match(res.stdout, /--home/);
      assert.match(res.stdout, /--api/);
    });

    it('installs layout, mods, and themes into specified home with --skip-version-check', () => {
      const installHome = path.join(tmpDir, 'install-home');
      const res = runBin(['install', '--home', installHome, '--skip-version-check']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /bond-app: installed in/);
      assert.ok(fs.existsSync(path.join(installHome, 'layouts', 'bond.json')));
      assert.ok(fs.existsSync(path.join(installHome, 'mods', 'bond-board', '.bond-app')));
      assert.ok(fs.existsSync(path.join(installHome, 'themes', 'bond-dark.json')));
    });

    it('removes launcher cleanly with --remove-launcher', () => {
      const res = runBin(['install', '--remove-launcher']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /launcher/);
    });
  });

  describe('bond-app status', () => {
    let mockServerProc: ReturnType<typeof spawn>;
    let mockPort: number;

    before(async () => {
      mockServerProc = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        `
        import http from 'node:http';
        const server = http.createServer((req, res) => {
          if (req.url === '/health' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
          } else {
            res.writeHead(404);
            res.end();
          }
        });
        server.listen(0, '127.0.0.1', () => {
          console.log(server.address().port);
        });
        `,
      ]);

      mockPort = await new Promise<number>((resolve, reject) => {
        mockServerProc.stdout?.once('data', (d) => {
          const p = parseInt(d.toString().trim(), 10);
          resolve(p);
        });
        mockServerProc.once('error', reject);
      });
    });

    after(() => {
      mockServerProc.kill();
    });

    it('reports running with exit 0 when orchestrator /health responds 200', () => {
      const res = runBin(['status', '--port', String(mockPort), '--data-dir', testDataDir, '--home', testHome]);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, new RegExp(`bond-app: running \\(http://127\\.0\\.0\\.1:${mockPort}\\)`));
    });

    it('reports running with --json with exit 0 and valid JSON', () => {
      const res = runBin(['status', '--port', String(mockPort), '--data-dir', testDataDir, '--home', testHome, '--json']);
      assert.strictEqual(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.running, true);
      assert.strictEqual(parsed.url, `http://127.0.0.1:${mockPort}`);
    });

    it('reports stopped with exit 1 when orchestrator port is down (human mode)', () => {
      // Pick an unused port
      const unusedPort = 39987;
      const res = runBin(['status', '--port', String(unusedPort), '--data-dir', testDataDir, '--home', testHome]);
      assert.strictEqual(res.status, 1);
      assert.match(res.stdout, /bond-app: stopped/);
    });

    it('reports stopped with exit 0 and { running: false } when using --json', () => {
      const unusedPort = 39988;
      const res = runBin(['status', '--port', String(unusedPort), '--data-dir', testDataDir, '--home', testHome, '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.running, false);
    });
  });

  describe('bond-app open', () => {
    it('shows help with open --help', () => {
      const res = runBin(['open', '--help']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Usage: bond-app open/);
      assert.match(res.stdout, /--timeout/);
    });

    it('fails with exit 1 when herdr-app is not on PATH', () => {
      const emptyPathEnv = { ...process.env, PATH: '/var/empty' };
      const res = runBin(['open'], emptyPathEnv);
      assert.strictEqual(res.status, 1);
      assert.match(res.stderr, /herdr-app not found on PATH/);
    });

    it('switches layout directly when herdr-app is already running (status returns 0)', async () => {
      const mockBinDir = path.join(tmpDir, 'mock-bin-running');
      fs.mkdirSync(mockBinDir, { recursive: true });
      const mockHerdrApp = path.join(mockBinDir, 'herdr-app');
      const logFile = path.join(mockBinDir, 'calls.log');

      fs.writeFileSync(
        mockHerdrApp,
        `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "status" ]; then
  exit 0
fi
if [ "$1" = "do" ] && [ "$2" = "layout.switch" ]; then
  exit 0
fi
exit 0
`,
        { mode: 0o755 }
      );

      const res = runBin(['open'], { ...process.env, PATH: `${mockBinDir}:${process.env.PATH}` });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /opened herdr-app with layout bond/);

      const logs = fs.readFileSync(logFile, 'utf8');
      assert.match(logs, /status/);
      assert.match(logs, /do layout\.switch --name bond/);
    });

    it('launches herdr-app in background and waits if not currently running', async () => {
      const mockBinDir = path.join(tmpDir, 'mock-bin-cold');
      fs.mkdirSync(mockBinDir, { recursive: true });
      const mockHerdrApp = path.join(mockBinDir, 'herdr-app');
      const stateFile = path.join(mockBinDir, 'state.txt');
      const logFile = path.join(mockBinDir, 'calls.log');

      fs.writeFileSync(
        mockHerdrApp,
        `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "status" ]; then
  if [ -f "${stateFile}" ]; then
    exit 0
  else
    exit 1
  fi
fi
if [ "$#" -eq 0 ]; then
  # Spawned to start window
  touch "${stateFile}"
  exit 0
fi
if [ "$1" = "do" ] && [ "$2" = "layout.switch" ]; then
  exit 0
fi
exit 0
`,
        { mode: 0o755 }
      );

      const res = runBin(['open', '--timeout', '5000'], {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH}`,
      });
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /opened herdr-app with layout bond/);

      const logs = fs.readFileSync(logFile, 'utf8');
      assert.match(logs, /status/);
      assert.match(logs, /do layout\.switch --name bond/);
    });

    it('times out and exits 1 if herdr-app never becomes ready', async () => {
      const mockBinDir = path.join(tmpDir, 'mock-bin-timeout');
      fs.mkdirSync(mockBinDir, { recursive: true });
      const mockHerdrApp = path.join(mockBinDir, 'herdr-app');

      fs.writeFileSync(
        mockHerdrApp,
        `#!/bin/sh
if [ "$1" = "status" ]; then
  exit 1
fi
exit 0
`,
        { mode: 0o755 }
      );

      const res = runBin(['open', '--timeout', '600'], {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH}`,
      });
      assert.strictEqual(res.status, 1);
      assert.match(res.stderr, /Timed out waiting for herdr-app/);
    });
  });

  describe('bond-app start', () => {
    it('shows help with start --help', () => {
      const res = runBin(['start', '--help']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Usage: bond-app start/);
      assert.match(res.stdout, /--port/);
      assert.match(res.stdout, /--data-dir/);
    });

    it('starts orchestrator, responds to health check, and stops cleanly on SIGINT', async () => {
      const startPort = 39876;
      const startDataDir = path.join(tmpDir, 'start-test-data');
      fs.mkdirSync(startDataDir, { recursive: true });

      const child = spawn(
        process.execPath,
        [binScript, 'start', '--port', String(startPort), '--data-dir', startDataDir],
        {
          cwd: repoRoot,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      // Poll until /health responds 200
      let up = false;
      const start = Date.now();
      while (Date.now() - start < 10_000) {
        await new Promise((r) => setTimeout(r, 200));
        const check = await checkHttpHealth('127.0.0.1', startPort, 500);
        if (check.ok) {
          up = true;
          break;
        }
      }

      assert.strictEqual(up, true, `Server failed to start within 10s: stdout=${stdout}, stderr=${stderr}`);

      // Now send SIGINT to simulate Ctrl+C
      child.kill('SIGINT');

      const exitCode = await new Promise<number | null>((resolve) => {
        child.on('exit', (code) => resolve(code));
      });

      assert.strictEqual(exitCode, 0, `Expected clean exit 0 on SIGINT, got ${exitCode}`);
      assert.match(stdout, /Orchestrator stopped cleanly/);
    });
  });

  describe('packaging and global install (criterion 5)', () => {
    it('packs with npm pack and installs globally into a temporary prefix', () => {
      const packDest = path.join(tmpDir, 'npm-pack-dest');
      fs.mkdirSync(packDest, { recursive: true });

      // Run npm pack
      const packRes = spawnSync('npm', ['pack', '--pack-destination', packDest], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.strictEqual(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);
      const tarballName = packRes.stdout.trim().split(/\s+/).pop();
      assert.ok(tarballName && tarballName.endsWith('.tgz'), `Invalid tarball name: ${tarballName}`);
      const tarballPath = path.join(packDest, tarballName);
      assert.ok(fs.existsSync(tarballPath), `Tarball does not exist: ${tarballPath}`);

      // Install globally into throwaway prefix
      const globalPrefix = path.join(tmpDir, 'global-prefix');
      fs.mkdirSync(globalPrefix, { recursive: true });

      const installRes = spawnSync(
        'npm',
        ['install', '-g', '--prefix', globalPrefix, tarballPath],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          timeout: 60_000,
        }
      );
      assert.strictEqual(installRes.status, 0, `npm install -g failed: ${installRes.stderr}`);

      const installedBin = path.join(globalPrefix, 'bin', 'bond-app');
      assert.ok(fs.existsSync(installedBin), `Installed binary does not exist at ${installedBin}`);

      // Run the globally installed binary
      const verRes = spawnSync(installedBin, ['--version'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.strictEqual(verRes.status, 0, `Installed binary --version failed: ${verRes.stderr}`);
      assert.strictEqual(verRes.stdout.trim(), '0.1.0');

      const helpRes = spawnSync(installedBin, ['--help'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.strictEqual(helpRes.status, 0, `Installed binary --help failed: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /Usage: bond-app <command> \[options\]/);
      assert.match(helpRes.stdout, /start/);
      assert.match(helpRes.stdout, /install/);
      assert.match(helpRes.stdout, /open/);
      assert.match(helpRes.stdout, /status/);
    });
  });
});
