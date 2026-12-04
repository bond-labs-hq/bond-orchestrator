/**
 * What versions up to 0.3.30 installed into herdr-app, and only that: Bond (`bond-app`) ships
 * the `bond` layout, the `bond-*` mods and the bond themes itself now, so this CLI no longer
 * installs them. `setup` and `uninstall` remove the old copies:
 *
 * - from the herdr-app home (`~/.config/herdr-app`): each `bond-*` mod folder that carries the
 *   `.bond-app` marker those versions wrote, and the layout and themes whose sha256 the marker
 *   recorded (an edited layout or theme, a foreign mod or a symlink stays);
 * - the optional «bond» desktop launcher: only the exact files listed in its manifest.
 *
 * Nothing without the marker or a matching hash is ever deleted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { windowsStartMenuShortcutPath } from './paths.ts';

const LAYOUT = 'bond';

export interface LegacyRemoval {
  removed: string[];
  kept: string[];
}

export interface LauncherPaths {
  desktop: string;
  icon: string;
  script: string;
}

interface Marker {
  installed_by: 'bond-app';
  layout_sha256?: string;
  preview_sha256?: string;
  /** Theme file name -> sha256 of the copy installed. */
  themes_sha256?: Record<string, string>;
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function readMarker(modDir: string): Marker | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(modDir, '.bond-app'), 'utf8')) as Marker;
    return m.installed_by === 'bond-app' ? m : null;
  } catch {
    return null;
  }
}

/**
 * The installed layout may hold `bond-runterm` blocks the Agents panel used to write into it.
 * Without them, re-serialised as the mod did (JSON, 2 spaces, with or without the final
 * newline), it is still the copy that was installed: these are the hashes that prove it.
 */
export function layoutHashes(file: string): string[] {
  const hashes = [sha256(file)];
  try {
    const text = fs.readFileSync(file, 'utf8');
    // Only a layout that carries those blocks: any other edit, even whitespace, is the person's.
    if (!text.includes('"bond-runterm"')) return hashes;
    const doc = JSON.parse(text);
    const strip = (n: { children?: unknown[] }) => {
      if (n && Array.isArray(n.children)) {
        n.children = n.children.filter((c) => (c as { id?: string })?.id !== 'bond-runterm');
        n.children.forEach((c) => strip(c as { children?: unknown[] }));
      }
    };
    strip(doc);
    const out = JSON.stringify(doc, null, 2);
    for (const t of [out, `${out}\n`]) hashes.push(crypto.createHash('sha256').update(t).digest('hex'));
  } catch {
    // Not JSON: only its own hash.
  }
  return hashes;
}

/** Remove the layout, mods and themes older versions installed in a herdr-app home. */
export function removeLegacyApp(home: string): LegacyRemoval {
  const modsDest = path.join(home, 'mods');
  const layoutsDest = path.join(home, 'layouts');
  const themesDest = path.join(home, 'themes');

  const modNames = fs.existsSync(modsDest)
    ? fs.readdirSync(modsDest).filter((n) => n.startsWith('bond-')).sort()
    : [];
  const previous = modNames.map((n) => readMarker(path.join(modsDest, n))).find((m) => m) ?? null;

  const removed: string[] = [];
  const kept: string[] = [];

  for (const name of modNames) {
    const dest = path.join(modsDest, name);
    if (!isSymlink(dest) && readMarker(dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
      removed.push(dest);
    } else {
      kept.push(dest);
    }
  }

  const layoutDest = path.join(layoutsDest, `${LAYOUT}.json`);
  const previewDest = path.join(layoutsDest, `${LAYOUT}.svg`);
  for (const [dest, key] of [[layoutDest, 'layout_sha256'], [previewDest, 'preview_sha256']] as const) {
    if (!fs.existsSync(dest) && !isSymlink(dest)) continue;
    if (!isSymlink(dest) && previous?.[key]) {
      const hashes = key === 'layout_sha256' ? layoutHashes(dest) : [sha256(dest)];
      if (hashes.includes(previous[key]!)) {
        fs.rmSync(dest);
        removed.push(dest);
        continue;
      }
    }
    kept.push(dest);
  }

  for (const name of Object.keys(previous?.themes_sha256 ?? {}).sort()) {
    const dest = path.join(themesDest, name);
    if (!fs.existsSync(dest) && !isSymlink(dest)) continue;
    if (!isSymlink(dest) && previous?.themes_sha256?.[name] === sha256(dest)) {
      fs.rmSync(dest);
      removed.push(dest);
    } else {
      kept.push(dest);
    }
  }

  return { removed, kept };
}

/** Where the old «bond» launcher went ($XDG_DATA_HOME or ~/.local/share; %APPDATA% on Windows). */
export function launcherPaths(dataDir: string, platform: NodeJS.Platform = process.platform): LauncherPaths {
  if (platform === 'win32') {
    return {
      desktop: windowsStartMenuShortcutPath({ env: { APPDATA: dataDir } }),
      icon: path.join(dataDir, 'bond-app', 'bond-app.ico'),
      script: path.join(dataDir, 'bond-app', 'bond-launch.cmd'),
    };
  }
  return {
    desktop: path.join(dataDir, 'applications', 'bond-app.desktop'),
    icon: path.join(dataDir, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg'),
    script: path.join(dataDir, 'bond-app', 'bond-launch'),
  };
}

/** What the launcher wrote: file -> sha256 (only those copies are ours to remove). */
function manifestPath(dataDir: string): string {
  return path.join(dataDir, 'bond-app', '.installed');
}

function readManifest(dataDir: string): Record<string, string> {
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath(dataDir), 'utf8')) as { installed_by?: string; files?: Record<string, string> };
    return m.installed_by === 'bond-app' && m.files ? m.files : {};
  } catch {
    return {};
  }
}

/** All intermediate directories from dataDir down to filePath (inclusive). */
function intermediateDirsOf(filePath: string, dataDir: string): string[] {
  const dirs: string[] = [];
  const resolvedDataDir = path.resolve(dataDir);
  let d = path.dirname(path.resolve(filePath));
  while (d.startsWith(resolvedDataDir)) {
    dirs.push(d);
    if (d === resolvedDataDir) break;
    d = path.dirname(d);
  }
  return dirs;
}

/** Is `file` the exact copy the launcher wrote? */
function ours(file: string, manifest: Record<string, string>, dataDir: string): boolean {
  if (isSymlink(file)) return false;
  for (const dir of intermediateDirsOf(file, dataDir)) {
    if (isSymlink(dir)) return false;
  }
  return fs.existsSync(file) && manifest[file] === sha256(file);
}

/**
 * Remove the old «bond» launcher: only the exact copies in its manifest. Bond's own launcher
 * uses some of the same paths (bond-app.desktop, its icon, ~/.local/share/bond-app): its files
 * never match the manifest's hashes, so they stay (listed in `kept`).
 */
export function removeLegacyLauncher(dataDir: string, opts: { platform?: NodeJS.Platform } = {}): LegacyRemoval {
  const platform = opts.platform ?? process.platform;
  const p = launcherPaths(dataDir, platform);
  const manifest = readManifest(dataDir);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const file of [p.desktop, p.icon, p.script]) {
    if (ours(file, manifest, dataDir)) {
      fs.rmSync(file);
      removed.push(file);
    } else if (Object.keys(manifest).length && (fs.existsSync(file) || isSymlink(file))) {
      kept.push(file);
    }
  }
  if (kept.length === 0 && !isSymlink(manifestPath(dataDir))) fs.rmSync(manifestPath(dataDir), { force: true });
  try {
    fs.rmdirSync(path.dirname(p.script));
  } catch {
    // not empty (Bond lives there), or gone
  }
  return { removed, kept };
}
