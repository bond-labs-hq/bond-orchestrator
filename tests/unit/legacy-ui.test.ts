// Bond ships the bond layout, mods and themes: setup and uninstall only remove what versions up
// to 0.3.30 installed into herdr-app, and only what they marked as theirs.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { launcherPaths, removeLegacyApp, removeLegacyLauncher } from '../../src/core/legacy-ui.ts';

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

describe('legacy cleanup of the old herdr-app integration', () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-legacy-ui-'));
    home = path.join(tmp, '.config', 'herdr-app');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /** What `bond-app install` (≤ 0.3.30) left: marked mods, the layout and themes it hashed. */
  function oldInstall(layout: string, themes: Record<string, string>): void {
    const marker = { installed_by: 'bond-app', layout_sha256: sha(layout), themes_sha256: Object.fromEntries(Object.entries(themes).map(([n, t]) => [n, sha(t)])) };
    for (const mod of ['bond-board', 'bond-status']) {
      fs.mkdirSync(path.join(home, 'mods', mod), { recursive: true });
      fs.writeFileSync(path.join(home, 'mods', mod, 'main.js'), '// mod');
      fs.writeFileSync(path.join(home, 'mods', mod, '.bond-app'), JSON.stringify(marker));
    }
    fs.mkdirSync(path.join(home, 'layouts'), { recursive: true });
    fs.writeFileSync(path.join(home, 'layouts', 'bond.json'), layout);
    fs.mkdirSync(path.join(home, 'themes'), { recursive: true });
    for (const [n, t] of Object.entries(themes)) fs.writeFileSync(path.join(home, 'themes', n), t);
  }

  it('removes the marked mods, the layout and the themes it installed', () => {
    oldInstall('{"root":{}}', { 'bond-dark.json': '{"dark":1}', 'bond-light.json': '{"light":1}' });
    const { removed, kept } = removeLegacyApp(home);
    assert.strictEqual(removed.length, 5);
    assert.deepStrictEqual(kept, []);
    assert.ok(!fs.existsSync(path.join(home, 'mods', 'bond-board')));
    assert.ok(!fs.existsSync(path.join(home, 'layouts', 'bond.json')));
    assert.ok(!fs.existsSync(path.join(home, 'themes', 'bond-dark.json')));
  });

  it('takes back a layout with the bond-runterm blocks the old Agents panel wrote', () => {
    const layout = JSON.stringify({ children: [{ id: 'a' }] }, null, 2);
    oldInstall(layout, {});
    const withRunterm = JSON.stringify({ children: [{ id: 'a' }, { id: 'bond-runterm' }] }, null, 2);
    fs.writeFileSync(path.join(home, 'layouts', 'bond.json'), withRunterm);
    removeLegacyApp(home);
    assert.ok(!fs.existsSync(path.join(home, 'layouts', 'bond.json')));
  });

  it('never deletes what it did not install: unmarked mods, edited layout or theme, symlinks (negative)', () => {
    oldInstall('{"root":{}}', { 'bond-dark.json': '{"dark":1}' });
    fs.writeFileSync(path.join(home, 'layouts', 'bond.json'), '{"root":{"edited":true}}');
    fs.writeFileSync(path.join(home, 'themes', 'bond-dark.json'), '{"dark":2}');
    fs.mkdirSync(path.join(home, 'mods', 'bond-mine'));
    fs.writeFileSync(path.join(home, 'mods', 'bond-mine', 'main.js'), '// mine');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, '.bond-app'), JSON.stringify({ installed_by: 'bond-app' }));
    fs.symlinkSync(outside, path.join(home, 'mods', 'bond-linked'));

    const { kept } = removeLegacyApp(home);
    for (const p of ['layouts/bond.json', 'themes/bond-dark.json', 'mods/bond-mine', 'mods/bond-linked']) {
      assert.ok(fs.existsSync(path.join(home, p)), `${p} stays`);
      assert.ok(kept.includes(path.join(home, p)), `${p} listed as kept`);
    }
    assert.ok(fs.existsSync(path.join(outside, '.bond-app')), 'never follows a symlink');
  });

  it('a home without the old integration (or none at all) is left as it is', () => {
    assert.deepStrictEqual(removeLegacyApp(path.join(tmp, 'nothing')), { removed: [], kept: [] });
    fs.mkdirSync(path.join(home, 'mods', 'bond-board'), { recursive: true }); // Bond's copy: no marker
    assert.deepStrictEqual(removeLegacyApp(home).removed, []);
    assert.ok(fs.existsSync(path.join(home, 'mods', 'bond-board')));
  });

  it('removes the old «bond» launcher by its manifest, and keeps Bond\'s own files at the same paths', () => {
    const data = path.join(tmp, 'share');
    const p = launcherPaths(data, 'linux');
    assert.strictEqual(p.desktop, path.join(data, 'applications', 'bond-app.desktop'));
    const files: Record<string, string> = {};
    for (const f of [p.desktop, p.icon, p.script]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `old ${path.basename(f)}`);
      files[f] = sha(`old ${path.basename(f)}`);
    }
    fs.writeFileSync(path.join(data, 'bond-app', '.installed'), JSON.stringify({ installed_by: 'bond-app', files }));
    // Bond's installer has since written its own .desktop at the same path.
    fs.writeFileSync(p.desktop, '[Desktop Entry]\nName=Bond\n');

    const { removed, kept } = removeLegacyLauncher(data, { platform: 'linux' });
    assert.deepStrictEqual(removed.sort(), [p.icon, p.script].sort());
    assert.deepStrictEqual(kept, [p.desktop]);
    assert.ok(fs.existsSync(p.desktop), 'Bond\'s launcher stays');

    // Without a manifest there is nothing of ours: Bond's files are not even reported.
    assert.deepStrictEqual(removeLegacyLauncher(path.join(tmp, 'clean'), { platform: 'linux' }), { removed: [], kept: [] });
  });
});
