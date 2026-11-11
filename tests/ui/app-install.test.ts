/**
 * P3: `npm run app:install` into a throwaway HERDR_APP_HOME (never the user's
 * ~/.config/herdr-app): layout and mods copied, config written without the token,
 * idempotent, refuses to overwrite what it did not install, and `--check` passes.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'scripts', 'app-install.ts');

function hasTools(): boolean {
  try {
    execFileSync('herdr-app', ['--version'], { stdio: 'pipe' });
    execFileSync('hc', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe('npm run app:install (P3)', () => {
  let tmp: string;
  let home: string;
  const tokenFile = '/var/empty/bond-app-test/token';
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, HERDR_APP_HOME: home },
      encoding: 'utf8',
      timeout: 120_000,
    });

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-install-'));
    home = path.join(tmp, 'herdr-app');
  });
  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('installs the bond layout and the bond-* mods, checks versions, and passes herdr-app check', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const res = run('--check', '--api', 'http://127.0.0.1:3999/api/v1', '--token-file', tokenFile);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /herdr-app check passed: bond-board, bond-settings, bond-titlebar/);
    assert.match(res.stdout, /herdr-app \d+\.\d+\.\d+ \(min 0\.1\.12\), hc \d+\.\d+\.\d+ \(min 0\.1\.17\)/);

    assert.ok(fs.existsSync(path.join(home, 'layouts', 'bond.json')));
    assert.ok(fs.existsSync(path.join(home, 'layouts', 'bond.svg')));
    for (const m of ['bond-board', 'bond-settings']) {
      const dir = path.join(home, 'mods', m);
      for (const f of ['main.js', 'api.js', 'config.js', 'mod.json', '.bond-app']) {
        assert.ok(fs.existsSync(path.join(dir, f)), `${m}/${f}`);
      }
      const cfg = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
      assert.match(cfg, /api: "http:\/\/127\.0\.0\.1:3999\/api\/v1"/);
      assert.ok(cfg.includes(JSON.stringify(tokenFile)), 'token file path, not the token');
    }
    assert.ok(fs.existsSync(path.join(home, 'mods', 'bond-board', 'model.js')));
    const bar = path.join(home, 'mods', 'bond-titlebar');
    for (const f of ['main.js', 'mod.json', 'close.svg', '.bond-app']) assert.ok(fs.existsSync(path.join(bar, f)), `bond-titlebar/${f}`);
    assert.strictEqual(fs.existsSync(path.join(bar, 'config.js')), false, 'the title bar does not call the API');
    // Nothing else of the user's kind is created (no settings, keys, other mods).
    assert.deepStrictEqual(fs.readdirSync(path.join(home, 'mods')).filter((n) => !n.startsWith('bond-')), []);
  });

  it('is idempotent: a second install replaces its own copies', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const res = run('--api', 'http://localhost:3000/api/v1');
    assert.strictEqual(res.status, 0, res.stderr);
    const cfg = fs.readFileSync(path.join(home, 'mods', 'bond-board', 'config.js'), 'utf8');
    assert.match(cfg, /api: "http:\/\/localhost:3000\/api\/v1"/);
    assert.match(cfg, /tokenFile: null/);
  });

  it('refuses to overwrite an edited layout or a mod it did not install (negative)', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const layout = path.join(home, 'layouts', 'bond.json');
    fs.appendFileSync(layout, '\n');
    let res = run();
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /bond\.json exists and is not the copy bond-app installed/);
    res = run('--force');
    assert.strictEqual(res.status, 0, res.stderr);

    const marker = path.join(home, 'mods', 'bond-settings', '.bond-app');
    fs.rmSync(marker);
    res = run();
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /bond-settings exists and was not installed by bond-app/);
    assert.strictEqual(fs.existsSync(path.join(home, 'mods', 'bond-settings', 'main.js')), true, 'left untouched');
  });

  it('only accepts a loopback http API and an absolute token path (D13)', () => {
    for (const args of [
      ['--api', 'http://example.com/api/v1'],
      ['--api', 'https://127.0.0.1/api/v1'],
      ['--token-file', 'relative/token'],
    ]) {
      const res = run('--skip-version-check', '--home', path.join(tmp, 'other'), ...args);
      assert.notStrictEqual(res.status, 0, args.join(' '));
    }
    assert.strictEqual(fs.existsSync(path.join(tmp, 'other')), false, 'nothing written on refusal');
  });
});
