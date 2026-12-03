/**
 * `npm run app:install` (P3, D19): install bond-app's herdr-app layout (`bond`) and mods
 * (`bond-*`) from this repo into the herdr-app home (`$HERDR_APP_HOME`, else
 * ~/.config/herdr-app).
 *
 * - Checks herdr-app and hc against the minimum versions bond-app is tested with.
 * - Writes each mod's config.js with the API URL and the PATH of the D13 token file;
 *   the token itself is never copied: the mods read it from its 0600 file.
 * - Never overwrites a mod or layout it did not install (a `.bond-app` marker in each mod
 *   folder records what it installed); --force overrides that for the layout only.
 * - Does not touch the running window: switching to the layout is the person's call
 *   (`ctrl-shift-l`, or `herdr-app do layout.switch --name bond`).
 *
 * - P6: installs bond's themes (app/themes/*.json -> <home>/themes/, never over a theme it
 *   did not install) and the brand images (app/brand/ -> mods/bond-titlebar/brand/).
 * - P6, opt-in (--launcher): a «bond» desktop launcher with bond's icon in the XDG data dir
 *   ($XDG_DATA_HOME, else ~/.local/share): applications/bond-app.desktop,
 *   icons/hicolor/scalable/apps/bond-app.svg and bond-app/bond-launch (opens herdr-app and
 *   shows the bond layout). herdr-app's own files (herdr-app.desktop, its icon) are never
 *   touched; --remove-launcher removes only what --launcher wrote.
 *
 * Options: --home <dir>, --api <url>, --token-file <path>, --check (run `herdr-app check`
 * on each installed mod), --skip-version-check, --force, --launcher, --remove-launcher.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_HC_VERSION, MIN_HERDR_APP_VERSION, compareVersions } from '../src/runner/hc-client.ts';
import {
  defaultDataDir,
  defaultHerdrAppHome,
  defaultLauncherDataHome,
  defaultLocalBinDir,
  windowsStartMenuShortcutPath,
} from '../src/core/paths.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'app');
const LAYOUT = 'bond';
// Files herdr-app check writes into a mod folder; they are the app's, not ours.
const SKIP = new Set(['gpui-kit.d.ts', 'jsconfig.json', 'node_modules', '.bond-app']);

export interface InstallOptions {
  home: string;
  api: string;
  tokenFile: string | null;
  check: boolean;
  skipVersionCheck: boolean;
  force: boolean;
  launcher: boolean;
  /** Where the launcher goes ($XDG_DATA_HOME / ~/.local/share on POSIX, %APPDATA% on Windows). */
  dataHome: string;
  /** --home or HERDR_APP_HOME given: the launcher passes it on to herdr-app. */
  customHome: boolean;
  /** Target platform override (for testing). */
  platform?: NodeJS.Platform;
  /** Injectable command runner (for testing Windows PowerShell shortcut creation). */
  runCommand?: (cmd: string, args: string[]) => void;
}

export interface InstallResult {
  home: string;
  mods: string[];
  layout: string;
  versions: { herdrApp: string | null; hc: string | null };
  checked: string[];
  themes: string[];
  launcher: LauncherPaths | null;
}

export interface LauncherPaths {
  desktop: string;
  icon: string;
  script: string;
}

export function parseInstallArgs(argv: string[]): InstallOptions {
  const get = (name: string): string | null => {
    const i = argv.indexOf(name);
    if (i === -1) return null;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  const port = process.env.BOND_APP_PORT || '6969';
  const homeArg = get('--home') || process.env.HERDR_APP_HOME || null;
  const dataDir = process.env.BOND_APP_DATA_DIR ? defaultDataDir() : null;
  return {
    home: homeArg || defaultHerdrAppHome(),
    api: get('--api') || `http://127.0.0.1:${port}/api/v1`,
    tokenFile: get('--token-file') || (dataDir ? path.join(dataDir, 'token') : null),
    check: argv.includes('--check'),
    skipVersionCheck: argv.includes('--skip-version-check'),
    force: argv.includes('--force'),
    launcher: argv.includes('--launcher'),
    dataHome: dataHome(),
    customHome: Boolean(homeArg),
  };
}

function dataHome(): string {
  return defaultLauncherDataHome();
}

function versionOf(cmd: string): string | null {
  try {
    const out = execFileSync(cmd, ['--version'], { encoding: 'utf8', timeout: 15_000 });
    const m = /(\d+\.\d+\.\d+)/.exec(out);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function validateApi(api: string): void {
  let url: URL;
  try {
    url = new URL(api);
  } catch {
    throw new Error(`--api '${api}' is not a URL`);
  }
  // D13: the orchestrator only listens on loopback; the mods send the token there only.
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error(`--api must be http on loopback (D13), got '${api}'`);
  }
}

/**
 * The layout bond-app installed may hold `bond-runterm` blocks that the Agents panel used
 * to write in PANELES before it became native splits (plan bond-app-pestanas-paneles E2).
 * Without them, re-serialised as the mod did (JSON, 2 spaces, with or without the final
 * newline), it is still our copy: these are the hashes that prove it.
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
    for (const text of [out, `${out}\n`]) hashes.push(crypto.createHash('sha256').update(text).digest('hex'));
  } catch {
    // Not JSON: only its own hash.
  }
  return hashes;
}

/** bond-app's version (package.json), for the title bar chip. */
export function appVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'dev';
  } catch {
    return 'dev';
  }
}

function versionJs(version: string): string {
  return [
    '// Written by `npm run app:install` (bond-app) from package.json.',
    `export const VERSION = ${JSON.stringify(version)};`,
    '',
  ].join('\n');
}

/** The command that starts the orchestrator these mods talk to (same node, same bin). */
export function startArgv(api: string, tokenFile: string | null): string[] {
  const url = new URL(api);
  const argv = [process.execPath, path.join(repoRoot, 'bin', 'bond-app.js'), 'start', '--port', url.port || '80'];
  if (tokenFile) argv.push('--data-dir', path.dirname(path.resolve(tokenFile)));
  return argv;
}

function configJs(api: string, tokenFile: string | null): string {
  return [
    '// Written by `npm run app:install` (bond-app). The token itself is never written here:',
    '// the mods read it from its 0600 file when they need it (D13).',
    'export const CONFIG = {',
    `  api: ${JSON.stringify(api.replace(/\/+$/, ''))},`,
    `  tokenFile: ${JSON.stringify(tokenFile)},`,
    '  // Gasto/costes fuera por defecto (decisión 2026-11-19): el orquestador sigue',
    '  // registrando cost_usd, pero la UI no lo muestra hasta que una configuración',
    '  // en Ajustes lo active. Entonces esto será el valor de esa configuración.',
    '  costs: false,',
    '  // How to start the orchestrator (Ajustes «Arrancar orquestador»).',
    `  start: ${JSON.stringify(startArgv(api, tokenFile))},`,
    '};',
    '',
  ].join('\n');
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

interface Marker {
  installed_by: 'bond-app';
  layout_sha256?: string;
  preview_sha256?: string;
  /** Theme file name -> sha256 of the copy installed (P6). */
  themes_sha256?: Record<string, string>;
}

function readMarker(modDir: string): Marker | null {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(modDir, '.bond-app'), 'utf8')) as Marker;
    return m.installed_by === 'bond-app' ? m : null;
  } catch {
    return null;
  }
}

export function install(opts: InstallOptions): InstallResult {
  validateApi(opts.api);
  if (opts.tokenFile !== null && !path.isAbsolute(opts.tokenFile)) {
    throw new Error(`--token-file must be an absolute path, got '${opts.tokenFile}'`);
  }

  const versions = { herdrApp: versionOf('herdr-app'), hc: versionOf('hc') };
  if (!opts.skipVersionCheck) {
    const problems: string[] = [];
    if (!versions.herdrApp) problems.push('herdr-app not found');
    else if (compareVersions(versions.herdrApp, MIN_HERDR_APP_VERSION) < 0) {
      problems.push(`herdr-app ${versions.herdrApp} < ${MIN_HERDR_APP_VERSION}`);
    }
    if (!versions.hc) problems.push('hc not found');
    else if (compareVersions(versions.hc, MIN_HC_VERSION) < 0) problems.push(`hc ${versions.hc} < ${MIN_HC_VERSION}`);
    if (problems.length) throw new Error(`Version check failed: ${problems.join('; ')}`);
  }

  const modsSrc = path.join(appDir, 'mods');
  const modNames = fs.readdirSync(modsSrc).filter((n) => n.startsWith('bond-')).sort();
  const modsDest = path.join(opts.home, 'mods');
  const layoutsDest = path.join(opts.home, 'layouts');
  const layoutSrc = path.join(appDir, 'layouts', `${LAYOUT}.json`);
  const previewSrc = path.join(appDir, 'layouts', `${LAYOUT}.svg`);
  const layoutDest = path.join(layoutsDest, `${LAYOUT}.json`);
  const previewDest = path.join(layoutsDest, `${LAYOUT}.svg`);

  // Refuse before writing anything: someone else's mod or layout under our names.
  const previous = modNames.map((n) => readMarker(path.join(modsDest, n))).find((m) => m) ?? null;
  for (const name of modNames) {
    const dest = path.join(modsDest, name);
    if (fs.existsSync(dest) && !readMarker(dest)) {
      throw new Error(`${dest} exists and was not installed by bond-app: not overwriting it`);
    }
  }
  for (const [dest, key] of [[layoutDest, 'layout_sha256'], [previewDest, 'preview_sha256']] as const) {
    if (!fs.existsSync(dest) || opts.force) continue;
    const ours = key === 'layout_sha256' ? layoutHashes(dest) : [sha256(dest)];
    if (!ours.includes(previous?.[key] ?? '')) {
      throw new Error(`${dest} exists and is not the copy bond-app installed (edited, or someone else's): use --force to replace it`);
    }
  }

  const themesSrc = path.join(appDir, 'themes');
  const themesDest = path.join(opts.home, 'themes');
  const themeNames = fs.readdirSync(themesSrc).filter((n) => n.endsWith('.json')).sort();
  for (const name of themeNames) {
    const dest = path.join(themesDest, name);
    if (fs.existsSync(dest) && !opts.force && previous?.themes_sha256?.[name] !== sha256(dest)) {
      throw new Error(`${dest} exists and is not the copy bond-app installed (edited, or someone else's): use --force to replace it`);
    }
  }
  const platform = opts.platform ?? process.platform;
  if (opts.launcher) checkLauncher(opts.dataHome, opts.force, platform);

  fs.mkdirSync(modsDest, { recursive: true });
  fs.mkdirSync(layoutsDest, { recursive: true });
  fs.mkdirSync(themesDest, { recursive: true });
  const themesSha: Record<string, string> = {};
  for (const name of themeNames) {
    const dest = path.join(themesDest, name);
    fs.copyFileSync(path.join(themesSrc, name), dest);
    themesSha[name] = sha256(dest);
  }
  fs.copyFileSync(layoutSrc, layoutDest);
  fs.copyFileSync(previewSrc, previewDest);
  const marker: Marker = {
    installed_by: 'bond-app',
    layout_sha256: sha256(layoutDest),
    preview_sha256: sha256(previewDest),
    themes_sha256: themesSha,
  };

  for (const name of modNames) {
    const dest = path.join(modsDest, name);
    fs.rmSync(dest, { recursive: true, force: true });
    copyDir(path.join(modsSrc, name), dest);
    // The brand images live once in app/brand; the title bar's folder carries them.
    if (name === 'bond-titlebar') {
      fs.mkdirSync(path.join(dest, 'brand'), { recursive: true });
      for (const f of fs.readdirSync(path.join(appDir, 'brand')).filter((n) => n.endsWith('.svg'))) {
        fs.copyFileSync(path.join(appDir, 'brand', f), path.join(dest, 'brand', f));
      }
      fs.writeFileSync(path.join(dest, 'version.js'), versionJs(appVersion()));
    }
    // Only mods that talk to the API carry a config.js (bond-titlebar doesn't).
    if (fs.existsSync(path.join(modsSrc, name, 'config.js'))) {
      fs.writeFileSync(path.join(dest, 'config.js'), configJs(opts.api, opts.tokenFile));
    }
    fs.writeFileSync(path.join(dest, '.bond-app'), JSON.stringify(marker, null, 2) + '\n');
  }

  // The launcher before --check, so a failing check never leaves it half done.
  const launcher = opts.launcher ? writeLauncher(opts) : null;
  const checked: string[] = [];
  if (opts.check) {
    for (const name of modNames) {
      const dest = path.join(modsDest, name);
      execFileSync('herdr-app', ['check', dest], {
        env: { ...process.env, HERDR_APP_HOME: opts.home },
        stdio: 'pipe',
        timeout: 60_000,
      });
      checked.push(name);
    }
  }

  return { home: opts.home, mods: modNames, layout: layoutDest, versions, checked, themes: themeNames, launcher };
}

export interface AppIntegrationCheckResult {
  installed: boolean;
  upToDate: boolean;
  missing: string[];
  outdated: string[];
  foreign: string[];
}

/**
 * Read-only check of layout, mods and themes in `home` against the copies in `app/`.
 * Never writes or modifies files in `home`.
 */
export function checkAppInstalled(home: string): AppIntegrationCheckResult {
  const modsSrc = path.join(appDir, 'mods');
  const modNames = fs.readdirSync(modsSrc).filter((n) => n.startsWith('bond-')).sort();
  const modsDest = path.join(home, 'mods');
  const layoutsDest = path.join(home, 'layouts');
  const themesSrc = path.join(appDir, 'themes');
  const themesDest = path.join(home, 'themes');
  const themeNames = fs.readdirSync(themesSrc).filter((n) => n.endsWith('.json')).sort();

  const missing: string[] = [];
  const outdated: string[] = [];
  const foreign: string[] = [];

  const layoutSrc = path.join(appDir, 'layouts', `${LAYOUT}.json`);
  const layoutDest = path.join(layoutsDest, `${LAYOUT}.json`);
  if (!fs.existsSync(layoutDest)) {
    missing.push(`layout:${LAYOUT}`);
  } else if (!layoutHashes(layoutDest).includes(sha256(layoutSrc))) {
    outdated.push(`layout:${LAYOUT}`);
  }

  for (const name of themeNames) {
    const dest = path.join(themesDest, name);
    if (!fs.existsSync(dest)) {
      missing.push(`theme:${name}`);
    } else if (sha256(dest) !== sha256(path.join(themesSrc, name))) {
      outdated.push(`theme:${name}`);
    }
  }

  const expectedVersion = appVersion();
  for (const name of modNames) {
    const srcMod = path.join(modsSrc, name);
    const destMod = path.join(modsDest, name);
    if (!fs.existsSync(destMod)) {
      missing.push(`mod:${name}`);
      continue;
    }
    if (!readMarker(destMod)) {
      foreign.push(`mod:${name}`);
      continue;
    }
    if (name === 'bond-titlebar') {
      const verFile = path.join(destMod, 'version.js');
      if (!fs.existsSync(verFile) || fs.readFileSync(verFile, 'utf8') !== versionJs(expectedVersion)) {
        outdated.push(`mod:${name}`);
        continue;
      }
    }
    if (!dirFilesMatch(srcMod, destMod)) {
      outdated.push(`mod:${name}`);
    }
  }

  const installed = missing.length === 0;
  const upToDate = installed && outdated.length === 0 && foreign.length === 0;
  return { installed, upToDate, missing, outdated, foreign };
}

function dirFilesMatch(src: string, dest: string): boolean {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    // config.js and version.js are written per install (API, token path, the real version):
    // the source copies are placeholders, and the version is checked on its own above.
    if (SKIP.has(entry.name) || entry.name === 'config.js' || entry.name === 'version.js') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      if (!fs.existsSync(to) || !dirFilesMatch(from, to)) return false;
    } else if (entry.isFile()) {
      if (!fs.existsSync(to) || sha256(from) !== sha256(to)) return false;
    }
  }
  return true;
}

// ---- P6: the opt-in «bond» desktop launcher ----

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

/** What --launcher wrote: file -> sha256 (only those copies are ours to replace or remove). */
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

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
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

/** Is `file` the exact copy --launcher wrote? */
function ours(file: string, manifest: Record<string, string>, dataDir?: string): boolean {
  if (isSymlink(file)) return false;
  if (dataDir) {
    for (const dir of intermediateDirsOf(file, dataDir)) {
      if (isSymlink(dir)) return false;
    }
  }
  return fs.existsSync(file) && manifest[file] === sha256(file);
}

/**
 * Refuse before writing: an unsafe data dir (it goes into a .desktop file and a sh script),
 * a symlink at any of our paths or their intermediate directories, or a file there that is not
 * the copy bond-app wrote (someone else's, or edited: --force replaces an edited one).
 */
function checkLauncher(dataDir: string, force: boolean, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') {
    if (/[\r\n\0]/.test(dataDir)) {
      throw new Error(`the Windows data dir '${dataDir}' contains invalid control characters: not writing a launcher there`);
    }
  } else if (!/^[A-Za-z0-9/._ -]+$/.test(dataDir)) {
    throw new Error(`the XDG data dir '${dataDir}' has characters a .desktop file would need escaped: not writing a launcher there`);
  }
  const p = launcherPaths(dataDir, platform);
  const manifest = readManifest(dataDir);
  const filesToCheck = [p.desktop, p.icon, p.script, manifestPath(dataDir)];
  const checkedDirs = new Set<string>();
  for (const file of filesToCheck) {
    for (const dir of intermediateDirsOf(file, dataDir)) {
      if (!checkedDirs.has(dir)) {
        checkedDirs.add(dir);
        if (isSymlink(dir)) throw new Error(`${dir} is a symlink: not writing through it`);
      }
    }
    if (isSymlink(file)) throw new Error(`${file} is a symlink: not writing through it`);
  }
  for (const file of [p.desktop, p.icon, p.script]) {
    if (fs.existsSync(file) && !force && !ours(file, manifest, dataDir)) {
      throw new Error(`${file} exists and is not the copy bond-app wrote (edited, or someone else's): use --force to replace it`);
    }
  }
}

/** herdr-app's absolute path on PATH, so the launcher works from a desktop session's PATH. */
function herdrAppPath(platform: NodeJS.Platform = process.platform): string {
  const exe = platform === 'win32' ? 'herdr-app.exe' : 'herdr-app';
  const searchDirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)),
    defaultLocalBinDir({ platform }),
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, exe);
    try {
      fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  return exe;
}

/** Single-quote for sh. */
function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quote an Exec= argument for a .desktop file (spec: double quotes, escape " ` $ \\). */
function desktopq(value: string): string {
  return `"${value.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;
}

function launchScript(herdrApp: string, home: string | null): string {
  return [
    '#!/bin/sh',
    '# bond-app launcher (written by \`npm run app:install -- --launcher\`; --remove-launcher removes it).',
    '# Opens herdr-app (or uses the open window) and shows the bond layout.',
    `HERDR_APP=\${HERDR_APP:-${shq(herdrApp)}}`,
    ...(home ? [`HERDR_APP_HOME=${shq(home)}`, 'export HERDR_APP_HOME'] : []),
    'if ! "$HERDR_APP" status >/dev/null 2>&1; then',
    '  "$HERDR_APP" >/dev/null 2>&1 &',
    '  i=0',
    '  while [ "$i" -lt 50 ] && ! "$HERDR_APP" status >/dev/null 2>&1; do sleep 0.2; i=$((i + 1)); done',
    'fi',
    'exec "$HERDR_APP" do layout.switch --name bond',
    '',
  ].join('\n');
}

function desktopEntry(p: LauncherPaths): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=bond',
    'Comment=bond-app: tickets en hub-contenedores con agentes de código (herdr-app, layout bond)',
    `Exec=${desktopq(p.script)}`,
    `Icon=${p.icon}`,
    'Terminal=false',
    'Categories=Development;',
    'X-Bond-App=true',
    '',
  ].join('\n');
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function windowsLaunchScript(herdrApp: string, home: string | null): string {
  return [
    '@echo off',
    'setlocal',
    `if not defined HERDR_APP set "HERDR_APP=${herdrApp}"`,
    ...(home ? [`set "HERDR_APP_HOME=${home}"`] : []),
    '"%HERDR_APP%" status >nul 2>&1',
    'if errorlevel 1 (',
    '  start "" "%HERDR_APP%"',
    '  for /l %%i in (1,1,50) do (',
    '    "%HERDR_APP%" status >nul 2>&1 && goto :switch',
    '    powershell -NoProfile -Command "Start-Sleep -Milliseconds 200" >nul 2>&1',
    '  )',
    ')',
    ':switch',
    '"%HERDR_APP%" do layout.switch --name bond',
    '',
  ].join('\r\n');
}

export function buildWindowsShortcutPs(lnkPath: string, targetPath: string, iconPath?: string): string {
  return [
    '$ws = New-Object -ComObject WScript.Shell',
    `$s = $ws.CreateShortcut(${psQuote(lnkPath)})`,
    `$s.TargetPath = ${psQuote(targetPath)}`,
    `$s.WorkingDirectory = ${psQuote(path.dirname(targetPath))}`,
    ...(iconPath ? [`$s.IconLocation = ${psQuote(`${iconPath},0`)}`] : []),
    '$s.WindowStyle = 7',
    "$s.Description = 'bond-app: tickets en hub-contenedores con agentes de código (herdr-app, layout bond)'",
    '$s.Save()',
  ].join('; ');
}

function writeLauncher(opts: InstallOptions): LauncherPaths {
  const platform = opts.platform ?? process.platform;
  const p = launcherPaths(opts.dataHome, platform);
  for (const f of [p.desktop, p.icon, p.script]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.copyFileSync(path.join(appDir, 'brand', platform === 'win32' ? 'bond-app.ico' : 'bond-app.svg'), p.icon);
  const herdrBin = herdrAppPath(platform);
  if (platform === 'win32') {
    fs.writeFileSync(p.script, windowsLaunchScript(herdrBin, opts.customHome ? opts.home : null), 'utf8');
    const psScript = buildWindowsShortcutPs(p.desktop, p.script, p.icon);
    const run = opts.runCommand ?? ((cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: 'pipe', timeout: 15_000 }));
    run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript]);
  } else {
    fs.writeFileSync(p.script, launchScript(herdrBin, opts.customHome ? opts.home : null), { mode: 0o755 });
    fs.chmodSync(p.script, 0o755);
    fs.writeFileSync(p.desktop, desktopEntry(p));
  }
  const files = Object.fromEntries(
    [p.desktop, p.icon, p.script].filter((f) => fs.existsSync(f)).map((f) => [f, sha256(f)])
  );
  fs.writeFileSync(manifestPath(opts.dataHome), JSON.stringify({ installed_by: 'bond-app', files }, null, 2) + '\n');
  return p;
}

/**
 * Remove layout, mods and themes that bond-app installed in `home`.
 * Never removes foreign mods, edited layouts, or themes not matching bond-app's marker.
 */
export function removeApp(home: string): { removed: string[]; kept: string[] } {
  const modsSrc = path.join(appDir, 'mods');
  const modsDest = path.join(home, 'mods');
  const layoutsDest = path.join(home, 'layouts');
  const themesSrc = path.join(appDir, 'themes');
  const themesDest = path.join(home, 'themes');

  const srcModNames = fs.existsSync(modsSrc)
    ? fs.readdirSync(modsSrc).filter((n) => n.startsWith('bond-')).sort()
    : [];
  const destModNames = fs.existsSync(modsDest)
    ? fs.readdirSync(modsDest).filter((n) => n.startsWith('bond-')).sort()
    : [];
  const modNames = [...new Set([...srcModNames, ...destModNames])].sort();

  const previous = modNames.map((n) => readMarker(path.join(modsDest, n))).find((m) => m) ?? null;

  const removed: string[] = [];
  const kept: string[] = [];

  for (const name of modNames) {
    const dest = path.join(modsDest, name);
    if (!fs.existsSync(dest) && !isSymlink(dest)) continue;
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
      const ours = key === 'layout_sha256' ? layoutHashes(dest) : [sha256(dest)];
      if (ours.includes(previous[key]!)) {
        fs.rmSync(dest);
        removed.push(dest);
        continue;
      }
    }
    kept.push(dest);
  }

  const srcThemeNames = fs.existsSync(themesSrc)
    ? fs.readdirSync(themesSrc).filter((n) => n.endsWith('.json'))
    : [];
  const markerThemeNames = Object.keys(previous?.themes_sha256 ?? {});
  const themeNames = [...new Set([...srcThemeNames, ...markerThemeNames])].sort();
  for (const name of themeNames) {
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

/**
 * Remove what --launcher wrote: only the exact copies in its manifest. An edited or foreign
 * file stays (and is listed in `kept`).
 */
export function removeLauncher(dataDir: string, opts: { platform?: NodeJS.Platform } = {}): { removed: string[]; kept: string[] } {
  const platform = opts.platform ?? process.platform;
  const p = launcherPaths(dataDir, platform);
  const manifest = readManifest(dataDir);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const file of [p.desktop, p.icon, p.script]) {
    if (ours(file, manifest, dataDir)) {
      fs.rmSync(file);
      removed.push(file);
    } else if (fs.existsSync(file) || isSymlink(file)) {
      kept.push(file);
    }
  }
  if (kept.length === 0 && !isSymlink(manifestPath(dataDir))) fs.rmSync(manifestPath(dataDir), { force: true });
  try {
    fs.rmdirSync(path.dirname(p.script));
  } catch {
    // not empty, or gone
  }
  return { removed, kept };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const argv = process.argv.slice(2);
    const wantsRemove = argv.includes('--remove');
    const wantsRemoveLauncher = argv.includes('--remove-launcher');
    if (wantsRemove || wantsRemoveLauncher) {
      if (wantsRemove) {
        const homeArg = (() => {
          const i = argv.indexOf('--home');
          return i !== -1 && argv[i + 1] ? argv[i + 1] : null;
        })() || process.env.HERDR_APP_HOME || defaultHerdrAppHome();
        const { removed, kept } = removeApp(homeArg);
        console.log(removed.length ? `bond-app: app integration removed:\n  ${removed.join('\n  ')}` : 'bond-app: no bond-app integration to remove');
        if (kept.length) console.log(`  kept (edited, or not bond-app's):\n  ${kept.join('\n  ')}`);
      }
      if (wantsRemoveLauncher) {
        const { removed, kept } = removeLauncher(dataHome());
        console.log(removed.length ? `bond-app: launcher removed:\n  ${removed.join('\n  ')}` : 'bond-app: no bond launcher to remove');
        if (kept.length) console.log(`  kept (edited, or not bond-app's):\n  ${kept.join('\n  ')}`);
      }
      process.exit(0);
    }
    const res = install(parseInstallArgs(argv));
    console.log(`bond-app: installed in ${res.home}`);
    console.log(`  layout: ${res.layout}`);
    console.log(`  mods: ${res.mods.join(', ')}`);
    console.log(`  themes: ${res.themes.join(', ')}`);
    if (res.launcher) {
      console.log(`  launcher «bond»: ${res.launcher.desktop}`);
      console.log('  (the open window keeps herdr-app\'s own taskbar icon: see README, «Lanzador bond»)');
    }
    console.log(`  herdr-app ${res.versions.herdrApp ?? '?'} (min ${MIN_HERDR_APP_VERSION}), hc ${res.versions.hc ?? '?'} (min ${MIN_HC_VERSION})`);
    if (process.env.BOND_APP_AUTH_TOKEN) {
      console.warn('  warning: BOND_APP_AUTH_TOKEN is set; the mods read the token FILE, so the orchestrator must use that same token or every call returns 401');
    }
    if (res.checked.length) console.log(`  herdr-app check passed: ${res.checked.join(', ')}`);
    console.log("  Switch to it in herdr-app with ctrl-shift-l, or: herdr-app do layout.switch --name bond");
  } catch (err) {
    console.error(`bond-app: ${(err as Error).message}`);
    process.exit(1);
  }
}
