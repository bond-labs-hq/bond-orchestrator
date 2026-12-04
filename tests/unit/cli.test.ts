import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runCli, queryStatus, openHerdrApp, handleStart, checkHttpHealth, relaunchSelf } from '../../src/cli.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-orchestrator.js');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version as string;

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as any).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('bond-app CLI (P8)', () => {
  let tmpDir: string;
  let testHomeDir: string;
  let testDataHome: string;
  let testHome: string;
  let testDataDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-cli-test-'));
    testHomeDir = path.join(tmpDir, 'user-home');
    testDataHome = path.join(tmpDir, 'xdg-data');
    testHome = path.join(tmpDir, 'herdr-app-home');
    testDataDir = path.join(tmpDir, 'data-dir');
    fs.mkdirSync(testHomeDir, { recursive: true });
    fs.mkdirSync(testDataHome, { recursive: true });
    fs.mkdirSync(testHome, { recursive: true });
    fs.mkdirSync(testDataDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function runBin(args: string[], envOverrides: NodeJS.ProcessEnv = {}): {
    status: number | null;
    stdout: string;
    stderr: string;
  } {
    // M4: Always sandbox HOME, XDG_DATA_HOME, HERDR_APP_HOME, and BOND_APP_DATA_DIR
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: testHomeDir,
      XDG_DATA_HOME: testDataHome,
      HERDR_APP_HOME: testHome,
      BOND_APP_DATA_DIR: testDataDir,
      ...envOverrides,
    };
    const res = spawnSync(process.execPath, [binScript, ...args], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  describe('version and help', () => {
    it('--version, -v, and version output package version dynamically with exit 0 (L5)', () => {
      for (const flag of ['--version', '-v', 'version']) {
        const res = runBin([flag]);
        assert.strictEqual(res.status, 0, `failed for flag ${flag}: ${res.stderr}`);
        assert.strictEqual(res.stdout.trim(), pkgVersion);
      }
    });

    it('--help, -h, help, and bare invocation output usage with exit 0', () => {
      for (const args of [['--help'], ['-h'], ['help'], []]) {
        const res = runBin(args);
        assert.strictEqual(res.status, 0, `failed for args ${args.join(' ')}: ${res.stderr}`);
        assert.match(res.stdout, /Usage: bond-orchestrator <command> \[options\]/);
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
      assert.match(res.stdout, /Usage: bond-orchestrator/);
    });
  });

  describe('bond-app install', () => {
    it('shows help with install --help', () => {
      const res = runBin(['install', '--help']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Usage: bond-orchestrator install/);
      assert.match(res.stdout, /--home/);
      assert.match(res.stdout, /--api/);
    });

    it('installs layout, mods, and themes into specified home with --skip-version-check', () => {
      const installHome = path.join(tmpDir, 'install-home');
      const res = runBin(['install', '--home', installHome, '--skip-version-check']);
      assert.strictEqual(res.status, 0, res.stderr);
      assert.match(res.stdout, /bond-orchestrator: installed in/);
      assert.ok(fs.existsSync(path.join(installHome, 'layouts', 'bond.json')));
      assert.ok(fs.existsSync(path.join(installHome, 'mods', 'bond-board', '.bond-app')));
      assert.ok(fs.existsSync(path.join(installHome, 'themes', 'bond-dark.json')));
    });

    it('removes launcher cleanly with --remove-launcher in sandboxed XDG (M4)', () => {
      // Must run with sandboxed XDG_DATA_HOME so it never touches real user state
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
      assert.match(res.stdout, new RegExp(`bond-orchestrator: running \\(http://127\\.0\\.0\\.1:${mockPort}\\)`));
    });

    it('reports running with --json with exit 0 and valid JSON', () => {
      const res = runBin(['status', '--port', String(mockPort), '--data-dir', testDataDir, '--home', testHome, '--json']);
      assert.strictEqual(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.running, true);
      assert.strictEqual(parsed.url, `http://127.0.0.1:${mockPort}`);
    });

    it('reports stopped with exit 1 when orchestrator port is down (human mode, L5 dynamic port)', async () => {
      const unusedPort = await getFreePort();
      const res = runBin(['status', '--port', String(unusedPort), '--data-dir', testDataDir, '--home', testHome]);
      assert.strictEqual(res.status, 1);
      assert.match(res.stdout, /bond-orchestrator: stopped/);
    });

    it('reports stopped with exit 0 and { running: false } when using --json (L5 dynamic port)', async () => {
      const unusedPort = await getFreePort();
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
      assert.match(res.stdout, /Usage: bond-orchestrator open/);
      assert.match(res.stdout, /--timeout/);
    });

    it('fails with exit 1 when herdr-app is not on PATH', () => {
      const res = runBin(['open'], { PATH: '/var/empty' });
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

      const res = runBin(['open'], { PATH: `${mockBinDir}:${process.env.PATH}` });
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
        PATH: `${mockBinDir}:${process.env.PATH}`,
      });
      assert.strictEqual(res.status, 1);
      assert.match(res.stderr, /Timed out waiting for herdr-app/);
    });
  });

  describe('bond-app start (unit test with stub bootstrap - M4, L6, L7)', () => {
    it('shows help with start --help', () => {
      const res = runBin(['start', '--help']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Usage: bond-orchestrator start/);
      assert.match(res.stdout, /--port/);
      assert.match(res.stdout, /--data-dir/);
    });

    it('rejects unknown start options', async () => {
      await assert.rejects(
        () => handleStart(['--unknown-flag']),
        /unknown option '--unknown-flag' for start/
      );
    });

    it('parses flags, registers signal handlers early, and shuts down cleanly on SIGINT (no Docker required)', async () => {
      let stoppedServer = false;
      let stoppedOrchestrator = false;
      let receivedOverrides: any = null;

      const fakeBootstrap = async (overrides: any) => {
        receivedOverrides = overrides;
        const fakeServer = {
          close(cb?: () => void) {
            stoppedServer = true;
            cb?.();
          },
        };
        const fakeOrchestrator = {
          async stop() {
            stoppedOrchestrator = true;
          },
        };
        return { server: fakeServer, orchestrator: fakeOrchestrator, port: overrides.port || 3000 };
      };

      const startDataDir = path.join(tmpDir, 'unit-start-data');
      const startPromise = handleStart(
        ['--port', '4567', '--host', '127.0.0.1', '--data-dir', startDataDir],
        fakeBootstrap
      );

      // Wait a tick for bootstrap to resolve
      await new Promise((r) => setTimeout(r, 50));

      assert.strictEqual(receivedOverrides.port, 4567);
      assert.strictEqual(receivedOverrides.host, '127.0.0.1');
      assert.strictEqual(receivedOverrides.dataDir, startDataDir);

      // Emit SIGINT to test clean graceful shutdown
      process.emit('SIGINT');

      const code = await startPromise;
      assert.strictEqual(code, 0);
      assert.strictEqual(stoppedServer, true, 'server should have been closed');
      assert.strictEqual(stoppedOrchestrator, true, 'orchestrator should have been stopped');
    });

    it('restart hook: stops like Ctrl+C and relaunches with the data dir', async () => {
      let stoppedServer = false;
      let hooksSeen: any = null;
      const relaunched: string[] = [];
      const fakeBootstrap = async (_overrides: any, hooks: any) => {
        hooksSeen = hooks;
        return {
          server: { close: (cb?: () => void) => { stoppedServer = true; cb?.(); } },
          orchestrator: { config: { dataDir: '/tmp/restart-data' }, stop: async () => {} },
          port: 3000,
        };
      };
      const startPromise = handleStart([], fakeBootstrap, (dir) => { relaunched.push(dir); });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(hooksSeen?.onRestart, 'the server gets an onRestart hook');
      hooksSeen.onRestart();
      assert.strictEqual(await startPromise, 0);
      assert.strictEqual(stoppedServer, true);
      assert.deepStrictEqual(relaunched, ['/tmp/restart-data']);
    });

    it('relaunchSelf spawns the same command detached, logging to the data dir', () => {
      const dir = path.join(tmpDir, 'relaunch-data');
      const calls: any[] = [];
      const fakeSpawn: any = (cmd: string, args: string[], opts: any) => {
        calls.push({ cmd, args, opts });
        return { pid: 4242, unref() {} };
      };
      assert.strictEqual(relaunchSelf(dir, fakeSpawn), 4242);
      assert.strictEqual(calls[0].cmd, process.execPath);
      assert.deepStrictEqual(calls[0].args, [...process.execArgv, ...process.argv.slice(1)]);
      assert.strictEqual(calls[0].opts.detached, true);
      assert.strictEqual(calls[0].opts.env, process.env);
      assert.ok(fs.existsSync(path.join(dir, 'orchestrator.log')));
    });

    it('handles early SIGINT before bootstrap completes without crashing (L6)', async () => {
      let stoppedServer = false;
      let stoppedOrchestrator = false;

      const slowBootstrap = async () => {
        await new Promise((r) => setTimeout(r, 100));
        return {
          server: { close: (cb?: () => void) => { stoppedServer = true; cb?.(); } },
          orchestrator: { stop: async () => { stoppedOrchestrator = true; } },
          port: 3000,
        };
      };

      const startPromise = handleStart([], slowBootstrap);

      // Emit SIGINT immediately, before bootstrap finishes
      process.emit('SIGINT');

      const code = await startPromise;
      assert.strictEqual(code, 0);
      assert.strictEqual(stoppedServer, true);
      assert.strictEqual(stoppedOrchestrator, true);
    });
  });

  describe('packaging and global install (criterion 5)', () => {
    it('packs with npm pack and installs globally into a temporary prefix', async () => {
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

      const installedBin = path.join(globalPrefix, 'bin', 'bond-orchestrator');
      assert.ok(fs.existsSync(installedBin), `Installed binary does not exist at ${installedBin}`);

      // Run the globally installed binary - version check is dynamic (L5)
      const verRes = spawnSync(installedBin, ['--version'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.strictEqual(verRes.status, 0, `Installed binary --version failed: ${verRes.stderr}`);
      assert.strictEqual(verRes.stdout.trim(), pkgVersion);

      const helpRes = spawnSync(installedBin, ['--help'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.strictEqual(helpRes.status, 0, `Installed binary --help failed: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /Usage: bond-orchestrator <command> \[options\]/);
      assert.match(helpRes.stdout, /start/);
      assert.match(helpRes.stdout, /install/);
      assert.match(helpRes.stdout, /open/);
      assert.match(helpRes.stdout, /status/);

      // Check status using dynamic port (L5)
      const unusedPort = await getFreePort();
      const statusRes = spawnSync(installedBin, ['status', '--port', String(unusedPort), '--json'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.strictEqual(statusRes.status, 0, `status --json failed: ${statusRes.stderr}`);
      const parsed = JSON.parse(statusRes.stdout);
      assert.strictEqual(parsed.running, false);
    });
  });
});
