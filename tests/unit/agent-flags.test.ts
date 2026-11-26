// LOOP P0 (issue #2): every launch is unattended with the same options per agent kind, the hub
// leader gru included (before, a claude/codex/copilot/agy gru stopped at its first permission).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promptArgs, unattendedFlags } from '../../src/core/agent-flags.ts';
import { leaderInvocation } from '../../src/core/hub-session.ts';

describe('unattended flags per agent kind', () => {
  it('has the options that keep each agent from asking for permission', () => {
    assert.deepStrictEqual(unattendedFlags('pi').before, []);
    assert.deepStrictEqual(unattendedFlags('claude').before, ['--dangerously-skip-permissions']);
    assert.deepStrictEqual(unattendedFlags('codex').before, ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust']);
    assert.deepStrictEqual(unattendedFlags('agy').before, ['--dangerously-skip-permissions']);
    assert.deepStrictEqual(unattendedFlags('copilot').before, ['--yolo']);
  });

  it('agy and copilot take the first message after -i, and never a bare -i', () => {
    assert.deepStrictEqual(promptArgs('agy', ['hola']), ['-i', 'hola']);
    assert.deepStrictEqual(promptArgs('copilot', ['hola']), ['-i', 'hola']);
    assert.deepStrictEqual(promptArgs('agy', []), []);
    assert.deepStrictEqual(promptArgs('claude', ['hola']), ['hola']);
  });
});

describe('the hub leader gru starts unattended (LOOP P0)', () => {
  it('builds <agent> <options> [--model] [-i] "$(cat prompt)" per kind', () => {
    const p = '/home/runner/.bond/orchestrator-prompt.txt';
    assert.strictEqual(leaderInvocation('pi', "--model 'lan/m' ", p), `pi --model 'lan/m' "$(cat ${p})"`);
    assert.strictEqual(leaderInvocation('claude', '', p), `claude --dangerously-skip-permissions "$(cat ${p})"`);
    assert.strictEqual(leaderInvocation('codex', '', p), `codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust "$(cat ${p})"`);
    assert.strictEqual(leaderInvocation('agy', '', p), `agy --dangerously-skip-permissions -i "$(cat ${p})"`);
    assert.strictEqual(leaderInvocation('copilot', '', p), `copilot --yolo -i "$(cat ${p})"`);
  });

  it('the shell line passes the prompt file as one argument after the options', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-'));
    try {
      const promptFile = path.join(dir, 'prompt.txt');
      fs.writeFileSync(promptFile, 'línea 1\nlínea "2" con $HOME');
      // A fake `agy` that prints its argv one per line.
      const bin = path.join(dir, 'agy');
      fs.writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\n', { mode: 0o755 });
      const r = spawnSync('sh', ['-c', `PATH=${dir}:$PATH; exec ${leaderInvocation('agy', '', promptFile)}`], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(r.stdout, '[--dangerously-skip-permissions]\n[-i]\n[línea 1\nlínea "2" con $HOME]\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
