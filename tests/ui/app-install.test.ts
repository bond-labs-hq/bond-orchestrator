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
import { checkAppInstalled } from '../../scripts/app-install.ts';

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
  let dataHome: string;
  const tokenFile = '/var/empty/bond-app-test/token';
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, HERDR_APP_HOME: home, XDG_DATA_HOME: dataHome },
      encoding: 'utf8',
      timeout: 120_000,
    });

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-install-'));
    home = path.join(tmp, 'herdr-app');
    dataHome = path.join(tmp, 'xdg-data');
  });
  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('installs the bond layout and the bond-* mods, checks versions, and passes herdr-app check', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const res = run('--check', '--api', 'http://127.0.0.1:3999/api/v1', '--token-file', tokenFile);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /herdr-app check passed: bond-agents, bond-board, bond-pane, bond-settings, bond-status, bond-tabs, bond-titlebar/);
    assert.match(res.stdout, /herdr-app \d+\.\d+\.\d+ \(min 0\.1\.12\), hc \d+\.\d+\.\d+ \(min 0\.1\.17\)/);

    assert.ok(fs.existsSync(path.join(home, 'layouts', 'bond.json')));
    assert.ok(fs.existsSync(path.join(home, 'layouts', 'bond.svg')));
    for (const m of ['bond-agents', 'bond-board', 'bond-settings', 'bond-status']) {
      const dir = path.join(home, 'mods', m);
      for (const f of ['main.js', 'api.js', 'config.js', 'mod.json', '.bond-app']) {
        assert.ok(fs.existsSync(path.join(dir, f)), `${m}/${f}`);
      }
      const cfg = fs.readFileSync(path.join(dir, 'config.js'), 'utf8');
      assert.match(cfg, /api: "http:\/\/127\.0\.0\.1:3999\/api\/v1"/);
      assert.ok(cfg.includes(JSON.stringify(tokenFile)), 'token file path, not the token');
      // «Arrancar orquestador» (Ajustes): the same node and bin, the API's port, the token's data dir.
      const start = JSON.parse(/start: (\[.*\]),/.exec(cfg)![1]);
      assert.deepStrictEqual(start, [process.execPath, path.join(repoRoot, 'bin', 'bond-app.js'), 'start', '--port', '3999', '--data-dir', path.dirname(path.resolve(tokenFile))]);
    }
    assert.ok(fs.existsSync(path.join(home, 'mods', 'bond-board', 'model.js')));
    const bar = path.join(home, 'mods', 'bond-titlebar');
    for (const f of ['main.js', 'mod.json', 'close.svg', '.bond-app']) assert.ok(fs.existsSync(path.join(bar, f)), `bond-titlebar/${f}`);
    assert.strictEqual(fs.existsSync(path.join(bar, 'config.js')), false, 'the title bar does not call the API');
    // The version chip comes from package.json, not a literal in main.js.
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
    assert.ok(fs.readFileSync(path.join(bar, 'version.js'), 'utf8').includes(`export const VERSION = ${JSON.stringify(pkgVersion)};`));
    // A fresh install is up to date: the generated version.js is not compared with the "dev" placeholder.
    const check = checkAppInstalled(home);
    assert.deepStrictEqual(check.outdated, []);
    assert.strictEqual(check.upToDate, true);
    const tabsDir = path.join(home, 'mods', 'bond-tabs');
    for (const f of ['main.js', 'mod.json', 'close.svg', '.bond-app']) assert.ok(fs.existsSync(path.join(tabsDir, f)), `bond-tabs/${f}`);
    assert.strictEqual(fs.existsSync(path.join(tabsDir, 'config.js')), false, 'bond-tabs does not call the API');
    // P6: bond's themes and the brand images (the title bar's folder carries them).
    for (const t of ['bond-light.json', 'bond-dark.json']) {
      assert.strictEqual(fs.readFileSync(path.join(home, 'themes', t), 'utf8'), fs.readFileSync(path.join(repoRoot, 'app', 'themes', t), 'utf8'), t);
    }
    for (const f of ['isotype-light.svg', 'isotype-dark.svg', 'wordmark-light.svg', 'wordmark-dark.svg']) {
      assert.ok(fs.existsSync(path.join(bar, 'brand', f)), `brand/${f}`);
    }
    assert.strictEqual(fs.existsSync(path.join(bar, 'brand', 'TOKENS.md')), false, 'only the images');
    // No launcher unless asked for (opt-in).
    assert.strictEqual(fs.existsSync(path.join(dataHome, 'applications', 'bond-app.desktop')), false);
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

  it('takes back its layout with the bond-runterm blocks the old PANELES wrote, without --force (E2)', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const layout = path.join(home, 'layouts', 'bond.json');
    const doc = JSON.parse(fs.readFileSync(layout, 'utf8'));
    const consoleNode = doc.children[1].children[0].children.find((c: { id: string }) => c.id === 'console');
    consoleNode.children.push({ id: 'bond-runterm', type: 'row', children: [{ id: 'bond-runterm-x', type: 'block', content: { terminal: 'bond-x/t1' } }] });
    fs.writeFileSync(layout, JSON.stringify(doc, null, 2)); // as the mod wrote it: no final newline
    const res = run();
    assert.strictEqual(res.status, 0, res.stderr);
    assert.strictEqual(fs.readFileSync(layout, 'utf8'), fs.readFileSync(path.join(repoRoot, 'app', 'layouts', 'bond.json'), 'utf8'), 'clean copy again');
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

  it('refuses to overwrite a theme it did not install (negative)', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    // The test above left a bond-settings without marker (not ours): clear it first.
    fs.rmSync(path.join(home, 'mods', 'bond-settings'), { recursive: true, force: true });
    assert.strictEqual(run('--skip-version-check').status, 0);
    const theme = path.join(home, 'themes', 'bond-dark.json');
    fs.writeFileSync(theme, '{"background":"#000000"}');
    let res = run('--skip-version-check');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /bond-dark\.json exists and is not the copy bond-app installed/);
    assert.strictEqual(fs.readFileSync(theme, 'utf8'), '{"background":"#000000"}', 'left untouched');
    res = run('--skip-version-check', '--force');
    assert.strictEqual(res.status, 0, res.stderr);
  });

  it('--launcher adds a «bond» launcher with bond\'s icon in the XDG data dir only, and --remove-launcher takes it away', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const res = run('--skip-version-check', '--launcher');
    assert.strictEqual(res.status, 0, res.stderr);
    const desktop = path.join(dataHome, 'applications', 'bond-app.desktop');
    const icon = path.join(dataHome, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg');
    const script = path.join(dataHome, 'bond-app', 'bond-launch');
    const entry = fs.readFileSync(desktop, 'utf8');
    assert.match(entry, /^Name=bond$/m);
    assert.ok(entry.includes(`Icon=${icon}`));
    assert.ok(entry.includes(`Exec="${script}"`));
    assert.match(entry, /^X-Bond-App=true$/m);
    assert.ok(!/StartupWMClass/.test(entry), 'does not claim herdr-app\'s window');
    assert.strictEqual(fs.readFileSync(icon, 'utf8'), fs.readFileSync(path.join(repoRoot, 'app', 'brand', 'bond-app.svg'), 'utf8'));
    assert.ok((fs.statSync(script).mode & 0o111) !== 0, 'executable');
    // herdr-app's own launcher is never written.
    assert.strictEqual(fs.existsSync(path.join(dataHome, 'applications', 'herdr-app.desktop')), false);

    // The script with a fake herdr-app: no window -> opens it, waits, then shows the bond layout.
    const bin = path.join(tmp, 'fake-herdr-app');
    const log = path.join(tmp, 'calls');
    fs.writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = status ] && [ -f '${log}.up' ] && exit 0\n[ "$1" = status ] && exit 1\n[ -z "$1" ] && touch '${log}.up'\nexit 0\n`, { mode: 0o755 });
    const out = spawnSync('sh', [script], { env: { ...process.env, HERDR_APP: bin }, encoding: 'utf8', timeout: 30_000 });
    assert.strictEqual(out.status, 0, out.stderr);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.strictEqual(calls[0], 'status');
    assert.strictEqual(calls[calls.length - 1], 'do layout.switch --name bond');
    assert.ok(calls.includes(''), 'started the window (herdr-app with no arguments)');
    assert.match(fs.readFileSync(script, 'utf8'), /HERDR_APP_HOME=/, 'a custom home travels with the launcher');

    const rm = run('--remove-launcher');
    assert.strictEqual(rm.status, 0, rm.stderr);
    for (const f of [desktop, icon, script]) assert.strictEqual(fs.existsSync(f), false, f);
  });

  it('--launcher never overwrites or removes a launcher that is not its exact copy, nor writes through a symlink (negative)', { skip: !hasTools() && 'herdr-app or hc not installed' }, () => {
    const desktop = path.join(dataHome, 'applications', 'bond-app.desktop');
    fs.mkdirSync(path.dirname(desktop), { recursive: true });
    // Someone else's file, even one that carries bond-app's key.
    fs.writeFileSync(desktop, '[Desktop Entry]\nName=mine\nX-Bond-App=true\n');
    let res = run('--skip-version-check', '--launcher');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /bond-app\.desktop exists and is not the copy bond-app wrote/);
    assert.strictEqual(fs.readFileSync(desktop, 'utf8'), '[Desktop Entry]\nName=mine\nX-Bond-App=true\n');
    let rm = run('--remove-launcher');
    assert.strictEqual(rm.status, 0);
    assert.match(rm.stdout, /kept/);
    assert.ok(fs.existsSync(desktop), '--remove-launcher leaves someone else\'s file');
    fs.rmSync(desktop);

    // Its own copy, edited by the person: refused without --force, kept by --remove-launcher.
    assert.strictEqual(run('--skip-version-check', '--launcher').status, 0);
    fs.appendFileSync(desktop, 'Env=X=1\n');
    res = run('--skip-version-check', '--launcher');
    assert.notStrictEqual(res.status, 0);
    rm = run('--remove-launcher');
    assert.ok(fs.existsSync(desktop), 'an edited launcher stays');
    assert.strictEqual(fs.existsSync(path.join(dataHome, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg')), false, 'the untouched icon goes');
    fs.rmSync(desktop);

    // A symlink at one of its paths: never written through, even with --force.
    const target = path.join(tmp, 'elsewhere.desktop');
    fs.symlinkSync(target, desktop);
    res = run('--skip-version-check', '--launcher', '--force');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /is a symlink/);
    assert.strictEqual(fs.existsSync(target), false, 'nothing written at the link target');
    fs.rmSync(desktop);

    // P4 criterion 3: intermediate directories of XDG paths that are symlinks are rejected
    const appDir = path.join(dataHome, 'applications');
    fs.rmSync(appDir, { recursive: true, force: true });
    const targetDir = path.join(tmp, 'elsewhere-applications');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, appDir);
    res = run('--skip-version-check', '--launcher', '--force');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /applications is a symlink: not writing through it/);
    fs.rmSync(appDir);

    const iconsDir = path.join(dataHome, 'icons');
    fs.rmSync(iconsDir, { recursive: true, force: true });
    const targetIcons = path.join(tmp, 'elsewhere-icons');
    fs.mkdirSync(targetIcons, { recursive: true });
    fs.symlinkSync(targetIcons, iconsDir);
    res = run('--skip-version-check', '--launcher', '--force');
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /icons is a symlink: not writing through it/);
    fs.rmSync(iconsDir);

    // A data dir a .desktop file would need escaped.
    const odd = spawnSync(process.execPath, [script, '--skip-version-check', '--launcher'], {
      env: { ...process.env, HERDR_APP_HOME: home, XDG_DATA_HOME: path.join(tmp, 'a%d"b') },
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.notStrictEqual(odd.status, 0);
    assert.match(odd.stderr, /characters a \.desktop file would need escaped/);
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
