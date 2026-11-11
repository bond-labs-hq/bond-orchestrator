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
 * Options: --home <dir>, --api <url>, --token-file <path>, --check (run `herdr-app check`
 * on each installed mod), --skip-version-check, --force.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_HC_VERSION, MIN_HERDR_APP_VERSION, compareVersions } from '../src/runner/hc-client.ts';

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
}

export interface InstallResult {
  home: string;
  mods: string[];
  layout: string;
  versions: { herdrApp: string | null; hc: string | null };
  checked: string[];
}

function parseArgs(argv: string[]): InstallOptions {
  const get = (name: string): string | null => {
    const i = argv.indexOf(name);
    if (i === -1) return null;
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  const port = process.env.BOND_APP_PORT || '3000';
  const dataDir = process.env.BOND_APP_DATA_DIR || null;
  return {
    home: get('--home') || process.env.HERDR_APP_HOME || path.join(os.homedir(), '.config', 'herdr-app'),
    api: get('--api') || `http://127.0.0.1:${port}/api/v1`,
    tokenFile: get('--token-file') || (dataDir ? path.join(dataDir, 'token') : null),
    check: argv.includes('--check'),
    skipVersionCheck: argv.includes('--skip-version-check'),
    force: argv.includes('--force'),
  };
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

function configJs(api: string, tokenFile: string | null): string {
  return [
    '// Written by `npm run app:install` (bond-app). The token itself is never written here:',
    '// the mods read it from its 0600 file when they need it (D13).',
    'export const CONFIG = {',
    `  api: ${JSON.stringify(api.replace(/\/+$/, ''))},`,
    `  tokenFile: ${JSON.stringify(tokenFile)},`,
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
    if (fs.existsSync(dest) && !opts.force && previous?.[key] !== sha256(dest)) {
      throw new Error(`${dest} exists and is not the copy bond-app installed (edited, or someone else's): use --force to replace it`);
    }
  }

  fs.mkdirSync(modsDest, { recursive: true });
  fs.mkdirSync(layoutsDest, { recursive: true });
  fs.copyFileSync(layoutSrc, layoutDest);
  fs.copyFileSync(previewSrc, previewDest);
  const marker: Marker = {
    installed_by: 'bond-app',
    layout_sha256: sha256(layoutDest),
    preview_sha256: sha256(previewDest),
  };

  for (const name of modNames) {
    const dest = path.join(modsDest, name);
    fs.rmSync(dest, { recursive: true, force: true });
    copyDir(path.join(modsSrc, name), dest);
    // Only mods that talk to the API carry a config.js (bond-titlebar doesn't).
    if (fs.existsSync(path.join(modsSrc, name, 'config.js'))) {
      fs.writeFileSync(path.join(dest, 'config.js'), configJs(opts.api, opts.tokenFile));
    }
    fs.writeFileSync(path.join(dest, '.bond-app'), JSON.stringify(marker, null, 2) + '\n');
  }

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

  return { home: opts.home, mods: modNames, layout: layoutDest, versions, checked };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const res = install(parseArgs(process.argv.slice(2)));
    console.log(`bond-app: installed in ${res.home}`);
    console.log(`  layout: ${res.layout}`);
    console.log(`  mods: ${res.mods.join(', ')}`);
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
