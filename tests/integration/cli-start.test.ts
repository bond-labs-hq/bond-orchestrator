import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkHttpHealth } from '../../src/cli.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binScript = path.join(repoRoot, 'bin', 'bond-orchestrator.js');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as any).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('bond-app start integration (Docker / orchestrator)', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-start-integration-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts orchestrator with real bootstrap, responds to health check, and stops cleanly on SIGINT', async () => {
    const startPort = await getFreePort();
    const startDataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(startDataDir, { recursive: true });

    const child = spawn(
      process.execPath,
      [binScript, 'start', '--port', String(startPort), '--data-dir', startDataDir],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          HOME: tmpDir,
          XDG_DATA_HOME: path.join(tmpDir, 'xdg-data'),
          HERDR_APP_HOME: path.join(tmpDir, 'bond-app-home'),
          BOND_APP_DATA_DIR: startDataDir,
        },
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
    while (Date.now() - start < 15_000) {
      await new Promise((r) => setTimeout(r, 200));
      const check = await checkHttpHealth('127.0.0.1', startPort, 500);
      if (check.ok) {
        up = true;
        break;
      }
    }

    assert.strictEqual(up, true, `Server failed to start within 15s: stdout=${stdout}, stderr=${stderr}`);

    // Send SIGINT to simulate Ctrl+C
    child.kill('SIGINT');

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code));
    });

    assert.strictEqual(exitCode, 0, `Expected clean exit 0 on SIGINT, got ${exitCode}`);
    assert.match(stdout, /Orchestrator stopped cleanly/);
  });
});
