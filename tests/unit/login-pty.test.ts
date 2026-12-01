import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CONTAINER_PTY_SCRIPT, mapKeyToPtyBytes } from '../../src/core/login-pty.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe('login-pty (tmux-less fallback for macOS/hosts without tmux)', () => {
  it('maps tmux key names and preserves literal strings', () => {
    assert.strictEqual(mapKeyToPtyBytes('Escape'), '\x1b');
    assert.strictEqual(mapKeyToPtyBytes('Enter'), '\r');
    assert.strictEqual(mapKeyToPtyBytes('Down'), '\x1b[B');
    assert.strictEqual(mapKeyToPtyBytes('Space'), ' ');
    assert.strictEqual(mapKeyToPtyBytes('Escape', true), 'Escape');
    assert.strictEqual(mapKeyToPtyBytes('abc#123', true), 'abc#123');
  });

  it('runs a 512x60 PTY daemon with python3, handles ANSI and FIFO input, and keeps screen after exit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-login-pty-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const longUrl = 'https://claude.ai/oauth/authorize?' + 'x=1&'.repeat(45) + 'end=1';
    const cmd = `printf '\\033[2J\\033[H%s\\nPaste code: ' '${longUrl}'; IFS= read -r code; printf '\\nTOKEN:%s\\n' "$code"`;
    const child = spawn('python3', ['-c', CONTAINER_PTY_SCRIPT, dir, cmd], { stdio: 'ignore' });
    cleanups.push(() => {
      try { child.kill('SIGTERM'); } catch {}
    });

    const screenFile = path.join(dir, 'screen.txt');
    const fifoFile = path.join(dir, 'in.fifo');
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 60; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('Timed out waiting for PTY screen');
    };

    await waitFor(() => fs.existsSync(screenFile) && fs.readFileSync(screenFile, 'utf8').includes(longUrl));
    // Verify 512-col width kept the long URL on one unbroken line.
    const firstScreen = fs.readFileSync(screenFile, 'utf8');
    assert.ok(firstScreen.split('\n').some((line) => line.includes(longUrl)));

    // Send code + Enter via FIFO (simulating sendTmuxKeys).
    const fd = fs.openSync(fifoFile, 'w');
    fs.writeSync(fd, 'mycode#state\r');
    fs.closeSync(fd);

    await waitFor(() => fs.readFileSync(screenFile, 'utf8').includes('TOKEN:mycode#state'));
    // Still alive after child shell exited (remain-on-exit).
    assert.strictEqual(child.exitCode, null);
  });
});
