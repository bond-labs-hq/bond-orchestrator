// bond#92 in the run: pi's compaction tuned for the small-window models of the stored
// models.json, merged into the container's ~/.pi/agent/settings.json (NAV-4588's stall).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { piCompactionCommand, piCompactionFor, piCompactionOverrides } from '../../src/core/pi-compaction.ts';

const MODELS = JSON.stringify({
  providers: {
    llamaswap: {
      baseUrl: 'http://lan:8080/v1',
      apiKey: 'sk-never-in-settings',
      models: [
        { id: 'flash-halogen', contextWindow: 131072, maxTokens: 8192 },
        { id: 'tiny', contextWindow: 32768 },
        { id: 'big', contextWindow: 1_000_000 },
        { id: 'unknown' },
      ],
    },
    broken: { models: 'nope' },
  },
});

/** Runs the merge command for real (sh + node) against a temp settings.json. */
function merge(settingsPath: string, overrides: unknown): { status: number | null; stdout: string; stderr: string } {
  const [cmd, ...args] = piCompactionCommand(settingsPath);
  return spawnSync(cmd, args, { input: JSON.stringify(overrides), encoding: 'utf8' });
}

describe('pi compaction per model (bond#92)', () => {
  it('uses the same formula as bond: 25 % free, never before pi’s 16384, never past half', () => {
    assert.deepStrictEqual(piCompactionFor(131072), { reserveTokens: 32768, keepRecentTokens: 15728 });
    assert.deepStrictEqual(piCompactionFor(32768), { reserveTokens: 16384, keepRecentTokens: 3932 });
    assert.strictEqual(piCompactionFor(16000)?.reserveTokens, 8000);
    assert.strictEqual(piCompactionFor(1_000_000), null);
    assert.strictEqual(piCompactionFor(undefined), null);
    assert.strictEqual(piCompactionFor('131072'), null);
  });

  it('reads the small-window models of a models.json (never its keys), {} when unreadable', () => {
    const o = piCompactionOverrides(MODELS);
    assert.deepStrictEqual(Object.keys(o).sort(), ['llamaswap/flash-halogen', 'llamaswap/tiny']);
    assert.ok(!JSON.stringify(o).includes('sk-never'));
    assert.deepStrictEqual(piCompactionOverrides('not json'), {});
    assert.deepStrictEqual(piCompactionOverrides('{}'), {});
  });

  it('merges into settings.json keeping every other key, and an entry already there wins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-compaction-'));
    try {
      const file = path.join(dir, '.pi', 'agent', 'settings.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const mine = { reserveTokens: 50000, keepRecentTokens: 1000 };
      fs.writeFileSync(file, JSON.stringify({ lastChangelogVersion: '1.5.1', compaction: { enabled: true, modelOverrides: { 'llamaswap/tiny': mine } } }));
      const r = merge(file, piCompactionOverrides(MODELS));
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.stdout, /added=1/);
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(s.lastChangelogVersion, '1.5.1');
      assert.strictEqual(s.compaction.enabled, true);
      assert.deepStrictEqual(s.compaction.modelOverrides['llamaswap/tiny'], mine);
      assert.deepStrictEqual(s.compaction.modelOverrides['llamaswap/flash-halogen'], { reserveTokens: 32768, keepRecentTokens: 15728 });
      if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
      // Idempotent: nothing to add the second time.
      assert.match(merge(file, piCompactionOverrides(MODELS)).stdout, /added=0/);
      // No settings.json yet (or a broken one): created with just the tuning.
      const fresh = path.join(dir, 'other', 'settings.json');
      assert.strictEqual(merge(fresh, { 'p/m': { reserveTokens: 1, keepRecentTokens: 1 } }).status, 0);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(fresh, 'utf8')), { compaction: { modelOverrides: { 'p/m': { reserveTokens: 1, keepRecentTokens: 1 } } } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
