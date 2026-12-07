import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.ts';
import { HC_VERSION, MIN_BOND_APP_VERSION, MIN_HC_VERSION, bondAppVersion, compareVersions } from '../runner/hc-client.ts';
import { removeLegacyApp, removeLegacyLauncher, type LegacyRemoval } from './legacy-ui.ts';
import {
  normalizePlatform,
  readBondVersionFromEnv,
  runDoctor,
  type CommandOutput,
  type DoctorDeps,
  type DoctorPlatform,
} from './doctor.ts';
import {
  getServiceStatus,
  installService,
  restartService,
  uninstallService,
  type ServiceActionResult,
  type ServiceDeps,
  type ServiceOptions,
} from './service.ts';
import {
  defaultDataDir,
  appExecutableIn,
  defaultAppHome,
  defaultAppInstallDir,
  defaultLauncherDataHome,
  defaultLocalBinDir,
  legacyHerdrAppHome,
} from './paths.ts';
import { restrictPath } from './permissions.ts';
import { installLinuxLauncher, linuxLauncherPaths } from './linux-launcher.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Bond's release manifest (herdr's latest.json format: version + targets{key: {url, sha256}}). */
export const BOND_APP_MANIFEST_URL = 'https://github.com/bond-labs-hq/bond-app/releases/latest/download/latest.json';
/** herdr-core (`hc`) is still upstream's. */
export const HERDR_CORE_MANIFEST_URL = `https://releases.herdr.dev/core/${HC_VERSION}/manifest.json`;
/** bond and this CLI share the npm scope; this pins it to the public registry over any `.npmrc`. */
export const NPM_PUBLIC_REGISTRY_ARG = '--@bond-labs-hq:registry=https://registry.npmjs.org/';
/** This CLI on npm, and the name it had up to 0.3.30 (its `bond-app` bin now clashes with Bond's). */
export const ORCHESTRATOR_PACKAGE = '@bond-labs-hq/bond-orchestrator';
export const LEGACY_ORCHESTRATOR_PACKAGE = '@jmanuelcorral/bond-app';
export const ORCHESTRATOR_REGISTRY_ARG = NPM_PUBLIC_REGISTRY_ARG;
/**
 * bond on npm (the only way it is installed: no release binaries, curl installers or Homebrew),
 * and its old name: both own a `bond` bin, so npm refuses one over the other (EEXIST).
 */
export const BOND_PACKAGE = '@bond-labs-hq/bond';
export const LEGACY_BOND_PACKAGE = '@jmanuelcorral/bond';

export interface ReleaseTarget {
  url: string;
  sha256: string;
}

export interface ReleaseManifest {
  version: string;
  targets: Record<string, ReleaseTarget>;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export type FetchLike = (url: string) => Promise<FetchResponseLike>;

export interface SetupRecord {
  version: string;
  at: string;
  /** Bond's version (`bond-app --version`). */
  bond_app: string | null;
  hc: string | null;
  bond: string | null;
  platform: DoctorPlatform;
}

export interface SetupOptions {
  yes?: boolean;
  noService?: boolean;
  dryRun?: boolean;
  port?: number;
  host?: string;
  dataDir?: string;
  home?: string;
  runnerImage?: string;
  deps?: SetupDeps;
}

export interface SetupDeps {
  fetch?: FetchLike;
  runCommand?: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  /** Where the installed bond comes from (npm, or an old Homebrew/binary install); tests fake it. */
  bondOrigin?: (runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>, platform: NodeJS.Platform) => Promise<BondOrigin>;
  homeDir?: string;
  dataDir?: string;
  /** Bond's home (default ~/.config/bond-app or $HERDR_APP_HOME). */
  appHome?: string;
  xdgDataHome?: string;
  localBinDir?: string;
  appInstallDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  pathEnv?: string;
  isTTY?: boolean;
  prompt?: (question: string) => Promise<string>;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
  openBondApp?: (opts: { home?: string | null; bondAppBin?: string | null }) => Promise<void>;
  /** The herdr-app home older versions installed into (default ~/.config/herdr-app). */
  legacyHerdrAppHome?: string;
  removeLegacyApp?: (home: string) => LegacyRemoval;
  removeLegacyLauncher?: (dataDir: string, opts?: { platform?: NodeJS.Platform }) => LegacyRemoval;
  doctorDeps?: Partial<DoctorDeps>;
  serviceDeps?: ServiceDeps;
  installService?: (opts: ServiceOptions) => Promise<ServiceActionResult>;
  restartService?: (opts: ServiceOptions) => Promise<ServiceActionResult>;
  uninstallService?: (opts: ServiceOptions) => Promise<ServiceActionResult>;
  checkHealth?: (host: string, port: number, timeoutMs?: number) => Promise<{ ok: boolean; statusCode?: number; data?: unknown }>;
  serviceWaitTimeoutMs?: number;
  now?: () => Date;
  bondAppVersion?: string;
}

export interface SetupStepResult {
  id: string;
  ok: boolean;
  skipped?: boolean;
  detail: string;
}

export interface SetupResult {
  ok: boolean;
  dryRun: boolean;
  steps: SetupStepResult[];
  record: SetupRecord | null;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function defaultRunCommand(cmd: string, args: string[], timeoutMs = 120_000): Promise<CommandOutput> {
  try {
    const needsShell = process.platform === 'win32' && (cmd === 'npm' || cmd === 'bond' || cmd === 'bond-orchestrator');
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: needsShell,
    });
    return { ok: true, stdout: stdout || '', stderr: stderr || '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
      error: e.message || String(err),
    };
  }
}

async function defaultPrompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function extractSemver(text: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(text);
  return m ? m[1] : null;
}

/**
 * The version of a package in npm's global install, or null when it is not there. Asking
 * `bond-orchestrator --version` is not enough: under `npx` the PATH holds npx's own copy, and bond up to
 * 1.16.8 shipped a `bond-app` shim that ran its own, older copy of this CLI.
 */
export async function globalNpmVersion(
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>,
  name: string
): Promise<string | null> {
  // `npm ls` exits 1 when the package is missing but still prints its JSON.
  const res = await runCommand('npm', ['ls', '-g', '--depth=0', '--json', name], 30_000);
  try {
    const tree = JSON.parse(res.stdout || '{}') as { dependencies?: Record<string, { version?: unknown }> };
    const version = tree.dependencies?.[name]?.version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/**
 * Up to 0.3.30 this CLI was the old-scope `bond-app` package, whose `bond-app` bin now shadows
 * Bond's `bond-app` on the PATH: setup and update uninstall it when npm's global install still has it.
 */
async function removeLegacyOrchestrator(
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>,
  dryRun: boolean,
  logStep: (icon: '✓' | '✗' | '!', label: string, detail: string, fix?: string) => void,
  steps: SetupStepResult[]
): Promise<void> {
  const legacy = await globalNpmVersion(runCommand, LEGACY_ORCHESTRATOR_PACKAGE);
  if (legacy === null) return;
  const args = ['uninstall', '-g', LEGACY_ORCHESTRATOR_PACKAGE];
  if (dryRun) {
    const detail = `would run: npm ${args.join(' ')} (${legacy}, its bond-app command clashes with Bond)`;
    logStep('✓', 'Old bond-app CLI', detail);
    steps.push({ id: 'legacy-package', ok: true, skipped: true, detail });
    return;
  }
  const res = await runCommand('npm', args, 120_000);
  if (res.ok) {
    const detail = `uninstalled ${LEGACY_ORCHESTRATOR_PACKAGE} ${legacy} (its bond-app command clashed with Bond)`;
    logStep('✓', 'Old bond-app CLI', detail);
    steps.push({ id: 'legacy-package', ok: true, detail });
  } else {
    const detail = `could not uninstall ${LEGACY_ORCHESTRATOR_PACKAGE}: ${(res.stderr.trim() || res.error || 'failed').split('\n').pop()}`;
    logStep('!', 'Old bond-app CLI', detail, `npm ${args.join(' ')}`);
    steps.push({ id: 'legacy-package', ok: true, skipped: true, detail });
  }
}

/**
 * bond had another npm scope before the org (LEGACY_BOND_PACKAGE): its `bond` bin makes npm refuse
 * BOND_PACKAGE (EEXIST), so it goes first. False when it is there and could not be removed.
 */
async function removeLegacyBond(
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>,
  dryRun: boolean,
  logStep: (icon: '✓' | '✗' | '!', label: string, detail: string, fix?: string) => void,
  steps: SetupStepResult[]
): Promise<boolean> {
  const legacy = await globalNpmVersion(runCommand, LEGACY_BOND_PACKAGE);
  if (legacy === null) return true;
  const args = ['uninstall', '-g', LEGACY_BOND_PACKAGE];
  if (dryRun) {
    const detail = `would run: npm ${args.join(' ')} (${legacy}, bond moved to ${BOND_PACKAGE})`;
    logStep('✓', 'Old bond package', detail);
    steps.push({ id: 'legacy-bond', ok: true, skipped: true, detail });
    return true;
  }
  const res = await runCommand('npm', args, 120_000);
  if (res.ok) {
    const detail = `uninstalled ${LEGACY_BOND_PACKAGE} ${legacy} (bond moved to ${BOND_PACKAGE})`;
    logStep('✓', 'Old bond package', detail);
    steps.push({ id: 'legacy-bond', ok: true, detail });
    return true;
  }
  const detail = `could not uninstall ${LEGACY_BOND_PACKAGE}: ${(res.stderr.trim() || res.error || 'failed').split('\n').pop()}`;
  logStep('!', 'Old bond package', detail, `npm ${args.join(' ')}`);
  steps.push({ id: 'legacy-bond', ok: true, skipped: true, detail });
  return false;
}

/**
 * A bond that is not npm's (an old Homebrew formula or release binary): bond only installs with
 * npm now, and npm would hit EEXIST on that file or leave it first on the PATH. Setup and update
 * do not remove it themselves; this is the fix they print.
 */
export function nonNpmBondFix(origin: BondOrigin, installArgs: string[]): string {
  const remove = origin.kind === 'brew' ? 'brew uninstall bond' : `remove ${origin.path ?? 'the bond binary'}`;
  return `${remove}, then: npm ${installArgs.join(' ')}`;
}

export function resolveTargetKey(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x86_64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-aarch64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-aarch64';
  if (platform === 'darwin' && arch === 'x64') return 'macos-x86_64';
  if (platform === 'win32' && arch === 'x64') return 'windows-x86_64';
  return null;
}

function isYesAnswer(answer: string, defaultYes = false): boolean {
  const norm = answer.trim().toLowerCase();
  if (!norm) return defaultYes;
  return norm === 'y' || norm === 'yes' || norm === 's' || norm === 'si' || norm === 'sí';
}

function isDirInPath(dir: string, pathEnv: string, platform: NodeJS.Platform = process.platform): boolean {
  const resolved = path.resolve(dir);
  const norm = platform === 'win32' ? resolved.toLowerCase() : resolved;
  return pathEnv
    .split(path.delimiter)
    .filter(Boolean)
    .some((entry) => {
      const r = path.resolve(entry);
      return (platform === 'win32' ? r.toLowerCase() : r) === norm;
    });
}

/** Append `dir` to the Windows user `PATH` environment variable if not already present. */
export async function addDirToWindowsUserPath(
  dir: string,
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>
): Promise<boolean> {
  const esc = dir.replace(/'/g, "''");
  const script = [
    `$dir = '${esc}'`,
    `$norm = $dir.TrimEnd('\\')`,
    `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
    `$entries = if ($cur) { $cur -split ';' | Where-Object { $_ } } else { @() }`,
    `if (-not ($entries | Where-Object { $_.TrimEnd('\\') -ieq $norm })) {`,
    `  $newPath = if ($cur) { "$($cur.TrimEnd(';'));$dir" } else { $dir }`,
    `  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')`,
    `}`,
  ].join('; ');
  const res = await runCommand('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 15_000);
  return res.ok;
}

async function detectBinaryVersion(
  name: string,
  localBinDir: string,
  platform: NodeJS.Platform,
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>
): Promise<{ version: string | null; binPath: string | null }> {
  const direct = await runCommand(name, ['--version'], 10_000);
  if (direct.ok) {
    return { version: extractSemver(direct.stdout), binPath: name };
  }
  const exe = platform === 'win32' ? `${name}.exe` : name;
  const candidate = path.join(localBinDir, exe);
  if (fs.existsSync(candidate)) {
    const localRes = await runCommand(candidate, ['--version'], 10_000);
    if (localRes.ok) {
      return { version: extractSemver(localRes.stdout), binPath: candidate };
    }
  }
  return { version: null, binPath: null };
}

async function fetchManifest(fetchFn: FetchLike, url: string): Promise<ReleaseManifest> {
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''} fetching ${url}`);
  }
  const data = (await res.json()) as Partial<ReleaseManifest>;
  if (!data || typeof data.version !== 'string' || !data.targets || typeof data.targets !== 'object') {
    throw new Error(`Invalid release manifest format from ${url}`);
  }
  return data as ReleaseManifest;
}

async function downloadAndVerify(
  fetchFn: FetchLike,
  url: string,
  expectedSha256: string
): Promise<{ ok: true; buffer: Buffer } | { ok: false; actualSha256: string; error: string }> {
  const res = await fetchFn(url);
  if (!res.ok) {
    return {
      ok: false,
      actualSha256: '',
      error: `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''} downloading ${url}`,
    };
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  const expected = expectedSha256.trim().toLowerCase();
  if (actual !== expected) {
    return {
      ok: false,
      actualSha256: actual,
      error: `sha256 mismatch (expected ${expected}, got ${actual})`,
    };
  }
  return { ok: true, buffer };
}

async function extractArchive(
  archivePath: string,
  destDir: string,
  platform: NodeJS.Platform,
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith('.zip')) {
    if (platform === 'win32') {
      const esc = (p: string) => p.replace(/'/g, "''");
      const res = await runCommand(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${esc(archivePath)}' -DestinationPath '${esc(destDir)}' -Force`],
        60_000
      );
      if (!res.ok) throw new Error(res.stderr || res.error || 'Expand-Archive failed');
      return;
    }
    const res = await runCommand('unzip', ['-q', archivePath, '-d', destDir], 60_000);
    if (!res.ok) throw new Error(res.stderr || res.error || 'unzip failed');
    return;
  }
  const res = await runCommand('tar', ['-xzf', archivePath, '-C', destDir], 60_000);
  if (!res.ok) throw new Error(res.stderr || res.error || 'tar extraction failed');
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(from, to);
    } else if (entry.isSymbolicLink()) {
      const target = fs.readlinkSync(from);
      fs.rmSync(to, { force: true });
      fs.symlinkSync(target, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

function findFileRecursive(rootDir: string, fileName: string): string | null {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name === fileName) return full;
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, fileName);
      if (found) return found;
    }
  }
  return null;
}

function replaceSymlinkOrCopy(target: string, linkPath: string, isWindows: boolean): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.rmSync(linkPath, { force: true });
  if (isWindows) {
    fs.copyFileSync(target, linkPath);
  } else {
    fs.symlinkSync(target, linkPath);
  }
}

type RunCommand = (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;

/**
 * What Bond's own `install.sh` does to `Bond.app` before it goes into ~/Applications. Bond
 * ships without a certificate (decision: no signing), and editing the bundle breaks the
 * signature it has, so a bundle that isn't Developer ID signed gets, as in `install.sh`:
 * `LSEnvironment:PATH` with `localBinDir` first (opened from Finder, Bond must find `hc` and
 * `bond`), then an ad hoc signature over the whole bundle. A Developer ID bundle is never
 * changed (macOS permissions follow its signing identity): its signature is only verified.
 */
export async function prepareMacBundle(
  bundle: string,
  localBinDir: string,
  runCommand: RunCommand,
): Promise<{ ok: true; signature: 'developer-id' | 'adhoc' } | { ok: false; error: string }> {
  const codesign = '/usr/bin/codesign';
  const shown = await runCommand(codesign, ['-dvv', bundle]);
  // codesign -d prints its report on stderr.
  const report = `${shown.stdout}\n${shown.stderr}\n${shown.error ?? ''}`;
  let developerId = false;
  if (shown.ok) {
    if (/^Authority=Developer ID Application:/m.test(report)) developerId = true;
    else if (!/^Signature=adhoc$/m.test(report)) {
      return { ok: false, error: `cannot determine Bond.app's signature: ${report.trim()}` };
    }
  } else if (!/: code object is not signed at all$/m.test(report)) {
    return { ok: false, error: `cannot determine Bond.app's signature: ${report.trim()}` };
  }

  if (developerId) {
    const verified = await runCommand(codesign, ['--verify', '--deep', '--strict', bundle]);
    if (!verified.ok) {
      return { ok: false, error: `invalid Bond.app signature: ${(verified.stderr || verified.error || '').trim()}` };
    }
    return { ok: true, signature: 'developer-id' };
  }

  const plist = path.join(bundle, 'Contents', 'Info.plist');
  const pathValue = `${localBinDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const plistBuddy = '/usr/libexec/PlistBuddy';
  // `Add` fails when the key is already there (a bundle that carries one): then `Set`.
  const added = await runCommand(plistBuddy, ['-c', `Add :LSEnvironment:PATH string ${pathValue}`, plist]);
  if (!added.ok) {
    const set = await runCommand(plistBuddy, ['-c', `Set :LSEnvironment:PATH ${pathValue}`, plist]);
    if (!set.ok) {
      return { ok: false, error: `could not set PATH in Bond.app's Info.plist: ${(set.stderr || set.error || added.stderr || '').trim()}` };
    }
  }
  const signed = await runCommand(codesign, ['--force', '--sign', '-', bundle]);
  if (!signed.ok) {
    return { ok: false, error: `ad hoc signing of Bond.app failed: ${(signed.stderr || signed.error || '').trim()}` };
  }
  return { ok: true, signature: 'adhoc' };
}

/**
 * Install Bond from its release manifest, as Bond's own installers do: Linux into
 * ~/.local/share/bond-app (archive folder `bond-app/`) linked from ~/.local/bin/bond-app;
 * macOS `Bond.app` into ~/Applications, linked from ~/.local/bin/bond-app; Windows into
 * %LOCALAPPDATA%\Programs\bond-app, which goes on the user PATH.
 */
async function installBondAppFromManifest(params: {
  fetchFn: FetchLike;
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  platform: NodeJS.Platform;
  arch: string;
  appInstallDir: string;
  localBinDir: string;
  installedVersion: string | null;
  dryRun: boolean;
}): Promise<{ ok: boolean; version: string | null; installed: boolean; detail: string; binPath?: string }> {
  const { fetchFn, runCommand, platform, arch, appInstallDir, localBinDir, installedVersion, dryRun } = params;
  const targetKey = resolveTargetKey(platform, arch);
  if (!targetKey) {
    return { ok: false, version: installedVersion, installed: false, detail: `unsupported platform ${platform}/${arch}` };
  }

  let manifest: ReleaseManifest;
  try {
    manifest = await fetchManifest(fetchFn, BOND_APP_MANIFEST_URL);
  } catch (err: unknown) {
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const target = manifest.targets[targetKey];
  if (!target || typeof target.url !== 'string' || typeof target.sha256 !== 'string') {
    const hint =
      platform === 'darwin' && arch === 'x64'
        ? ' (macOS Intel is not published; Apple Silicon only)'
        : '';
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: `no Bond release target for '${targetKey}'${hint}`,
    };
  }

  if (installedVersion && compareVersions(installedVersion, manifest.version) >= 0) {
    return {
      ok: true,
      version: installedVersion,
      installed: false,
      detail: `${installedVersion} already >= ${manifest.version}`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      version: manifest.version,
      installed: false,
      detail: `would download Bond ${manifest.version} (${targetKey}) and verify sha256`,
    };
  }

  const dl = await downloadAndVerify(fetchFn, target.url, target.sha256);
  if (!dl.ok) {
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: `aborted without modifying installed files: ${dl.error}`,
    };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-orchestrator-bond-app-'));
  try {
    const ext = target.url.endsWith('.zip') ? '.zip' : '.tar.gz';
    const archivePath = path.join(tmpRoot, `bond-app${ext}`);
    const extractDir = path.join(tmpRoot, 'extract');
    fs.writeFileSync(archivePath, dl.buffer);
    await extractArchive(archivePath, extractDir, platform, runCommand);

    // The archive's top folder: `Bond.app` on macOS, `bond-app/` elsewhere.
    const srcDir = path.join(extractDir, platform === 'darwin' ? 'Bond.app' : 'bond-app');
    const srcExe = appExecutableIn(srcDir, platform);
    if (!fs.existsSync(srcExe)) {
      return {
        ok: false,
        version: installedVersion,
        installed: false,
        detail: `archive did not contain '${path.relative(extractDir, srcExe)}'`,
      };
    }

    const installDir = appInstallDir;
    const stageDir = path.join(path.dirname(installDir), `.bond-app.tmp-${process.pid}`);
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(installDir), { recursive: true });
    copyDirRecursive(srcDir, stageDir);
    if (platform !== 'win32') {
      fs.chmodSync(appExecutableIn(stageDir, platform), 0o755);
    }
    let signNote = '';
    if (platform === 'darwin') {
      const prepared = await prepareMacBundle(stageDir, localBinDir, runCommand);
      if (!prepared.ok) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        return {
          ok: false,
          version: installedVersion,
          installed: false,
          detail: `aborted without modifying installed files: ${prepared.error}`,
        };
      }
      signNote = prepared.signature === 'adhoc' ? ', signed ad hoc' : ', Developer ID signature verified';
    }
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.renameSync(stageDir, installDir);
    if (platform === 'darwin') {
      // So Finder and Spotlight know the new bundle; harmless if it fails.
      await runCommand(
        '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
        ['-f', installDir],
      );
    }

    const installedBin = appExecutableIn(installDir, platform);
    if (platform === 'win32') {
      // The folder holds the exe and what it needs: it goes on the PATH as it is.
      const onPath = await addDirToWindowsUserPath(installDir, runCommand);
      return {
        ok: true,
        version: manifest.version,
        installed: true,
        detail: `installed ${manifest.version} to ${installDir}${onPath ? ' (added to user PATH)' : ''}`,
        binPath: installedBin,
      };
    }
    const linkPath = path.join(localBinDir, 'bond-app');
    replaceSymlinkOrCopy(installedBin, linkPath, false);

    return {
      ok: true,
      version: manifest.version,
      installed: true,
      detail: `installed ${manifest.version} to ${installDir} (linked ${linkPath}${signNote})`,
      binPath: linkPath,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/** Bond's version and executable: `bond-app` on the PATH, else in ~/.local/bin or its install dir. */
async function detectBondApp(
  localBinDir: string,
  appInstallDir: string,
  platform: NodeJS.Platform,
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>
): Promise<{ version: string | null; binPath: string | null }> {
  const candidates = ['bond-app', path.join(localBinDir, 'bond-app'), appExecutableIn(appInstallDir, platform)];
  for (const bin of candidates) {
    if (bin !== 'bond-app' && !fs.existsSync(bin)) continue;
    const res = await runCommand(bin, ['--version'], 10_000);
    // Only Bond counts: the old orchestrator's own `bond-app` answers a bare version.
    const version = res.ok ? bondAppVersion(res.stdout) : null;
    if (version) return { version, binPath: bin };
  }
  return { version: null, binPath: null };
}

async function installHcFromManifest(params: {
  fetchFn: FetchLike;
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  platform: NodeJS.Platform;
  arch: string;
  localBinDir: string;
  installedVersion: string | null;
  dryRun: boolean;
}): Promise<{ ok: boolean; version: string | null; installed: boolean; detail: string }> {
  const { fetchFn, runCommand, platform, arch, localBinDir, installedVersion, dryRun } = params;
  const targetKey = resolveTargetKey(platform, arch);
  if (!targetKey) {
    return { ok: false, version: installedVersion, installed: false, detail: `unsupported platform ${platform}/${arch}` };
  }

  let manifest: ReleaseManifest;
  try {
    manifest = await fetchManifest(fetchFn, HERDR_CORE_MANIFEST_URL);
  } catch (err: unknown) {
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const target = manifest.targets[targetKey];
  if (!target || typeof target.url !== 'string' || typeof target.sha256 !== 'string') {
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: `no herdr-core release target for '${targetKey}'`,
    };
  }

  if (installedVersion && compareVersions(installedVersion, manifest.version) >= 0) {
    return {
      ok: true,
      version: installedVersion,
      installed: false,
      detail: `${installedVersion} already >= ${manifest.version}`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      version: manifest.version,
      installed: false,
      detail: `would download herdr-core ${manifest.version} (${targetKey}) and verify sha256`,
    };
  }

  const dl = await downloadAndVerify(fetchFn, target.url, target.sha256);
  if (!dl.ok) {
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: `aborted without modifying installed files: ${dl.error}`,
    };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-orchestrator-hc-'));
  try {
    const ext = target.url.endsWith('.zip') ? '.zip' : '.tar.gz';
    const archivePath = path.join(tmpRoot, `herdr-core${ext}`);
    const extractDir = path.join(tmpRoot, 'extract');
    fs.writeFileSync(archivePath, dl.buffer);
    await extractArchive(archivePath, extractDir, platform, runCommand);

    const coreName = platform === 'win32' ? 'herdr-core.exe' : 'herdr-core';
    const hcName = platform === 'win32' ? 'hc.exe' : 'hc';
    const extractedCore = findFileRecursive(extractDir, coreName);
    if (!extractedCore) {
      return {
        ok: false,
        version: installedVersion,
        installed: false,
        detail: `archive did not contain '${coreName}'`,
      };
    }

    fs.mkdirSync(localBinDir, { recursive: true });
    const coreDest = path.join(localBinDir, coreName);
    const coreStage = path.join(localBinDir, `.${coreName}.tmp-${process.pid}`);
    fs.copyFileSync(extractedCore, coreStage);
    if (platform !== 'win32') {
      fs.chmodSync(coreStage, 0o755);
    }
    fs.renameSync(coreStage, coreDest);

    const hcLink = path.join(localBinDir, hcName);
    if (platform === 'win32') {
      replaceSymlinkOrCopy(coreDest, hcLink, true);
    } else {
      replaceSymlinkOrCopy(coreName, hcLink, false);
    }

    return {
      ok: true,
      version: manifest.version,
      installed: true,
      detail: `installed ${manifest.version} to ${coreDest} (linked ${hcLink} -> ${coreName})`,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function readSetupRecord(dataDir: string): SetupRecord | null {
  const filePath = path.join(dataDir, 'setup.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<SetupRecord>;
    if (parsed && typeof parsed.version === 'string' && typeof parsed.at === 'string') {
      return parsed as SetupRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function sameSetupRecord(a: SetupRecord | null, b: SetupRecord): boolean {
  if (!a) return false;
  return (
    a.version === b.version &&
    a.bond_app === b.bond_app &&
    a.hc === b.hc &&
    a.bond === b.bond &&
    a.platform === b.platform
  );
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const deps = options.deps ?? {};
  const fetchFn: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const normPlatform = normalizePlatform(platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const pathCtx = { platform, homeDir };
  const dataDir = options.dataDir ?? deps.dataDir ?? defaultDataDir(pathCtx);
  const appHome = options.home ?? deps.appHome ?? defaultAppHome(pathCtx);
  const xdgDataHome = deps.xdgDataHome ?? defaultLauncherDataHome(pathCtx);
  const localBinDir = deps.localBinDir ?? defaultLocalBinDir(pathCtx);
  const appInstallDir = deps.appInstallDir ?? defaultAppInstallDir(pathCtx);
  const pathEnv = deps.pathEnv ?? process.env.PATH ?? '';
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptFn = deps.prompt ?? defaultPrompt;
  const log = deps.log ?? console.log;
  const errorLog = deps.errorLog ?? console.error;
  const nowFn = deps.now ?? (() => new Date());
  const dryRun = Boolean(options.dryRun);
  const port = options.port ?? parseInt(process.env.BOND_APP_PORT || '6969', 10);
  const host = options.host ?? process.env.BOND_APP_HOST ?? '127.0.0.1';
  const bondAppVersion = deps.bondAppVersion ?? readPackageVersion();

  const steps: SetupStepResult[] = [];
  const logStep = (icon: '✓' | '✗' | '!', label: string, detail: string, fix?: string) => {
    log(`  ${icon} ${label}: ${detail}`);
    if (fix) log(`    fix: ${fix}`);
  };

  log(`bond-orchestrator setup (${normPlatform}${dryRun ? ', dry-run' : ''})`);

  // Step 1: Requirements (Node >= 22.15, Docker usable without sudo) via doctor
  const doctorReport = await runDoctor({
    port,
    host,
    dataDir,
    home: appHome,
    runnerImage: options.runnerImage,
    deps: {
      ...deps.doctorDeps,
      runCommand,
      nodeVersion: deps.nodeVersion,
      platform,
    },
  });

  const nodeCheck = doctorReport.checks.find((c) => c.id === 'node')!;
  const dockerCheck = doctorReport.checks.find((c) => c.id === 'docker')!;

  if (nodeCheck.status === 'fail') {
    logStep('✗', nodeCheck.name, nodeCheck.detail, nodeCheck.fix);
    steps.push({ id: 'node', ok: false, detail: nodeCheck.detail });
    return { ok: false, dryRun, steps, record: null };
  }
  logStep('✓', nodeCheck.name, nodeCheck.detail);
  steps.push({ id: 'node', ok: true, detail: nodeCheck.detail });

  if (dockerCheck.status === 'fail') {
    logStep('✗', dockerCheck.name, dockerCheck.detail, dockerCheck.fix);
    steps.push({ id: 'docker', ok: false, detail: dockerCheck.detail });
    return { ok: false, dryRun, steps, record: null };
  }
  logStep(dockerCheck.status === 'warn' ? '!' : '✓', dockerCheck.name, dockerCheck.detail, dockerCheck.fix);
  steps.push({ id: 'docker', ok: true, detail: dockerCheck.detail });

  // Older versions installed the layout, mods and themes into herdr-app, and maybe a «bond»
  // launcher; Bond ships its own. Remove those copies (only what they marked as theirs), before
  // Bond's install replaces ~/.local/share/bond-app, where the old launcher kept its manifest.
  legacyCleanup(deps.legacyHerdrAppHome ?? legacyHerdrAppHome(pathCtx), xdgDataHome, platform, dryRun, deps, logStep, steps);

  // Step 2: Bond & hc (only install/update if missing or below minimum; verify sha256 before extract)
  const detectedApp = await detectBondApp(localBinDir, appInstallDir, platform, runCommand);
  let appVersion = detectedApp.version;
  let appBinPath = detectedApp.binPath;
  const appNeedsInstall = !appVersion || compareVersions(appVersion, MIN_BOND_APP_VERSION) < 0;
  let bondAppInstalledNow = false;

  if (!appNeedsInstall) {
    const detail = `${appVersion} (>= ${MIN_BOND_APP_VERSION})`;
    logStep('✓', 'Bond (bond-app)', detail);
    steps.push({ id: 'bond-app', ok: true, skipped: true, detail });
  } else {
    const res = await installBondAppFromManifest({
      fetchFn,
      runCommand,
      platform,
      arch,
      appInstallDir,
      localBinDir,
      installedVersion: appVersion,
      dryRun,
    });
    if (!res.ok) {
      logStep('✗', 'Bond (bond-app)', res.detail, `Install Bond >= ${MIN_BOND_APP_VERSION} from https://github.com/bond-labs-hq/bond-app/releases/latest`);
      steps.push({ id: 'bond-app', ok: false, detail: res.detail });
      return { ok: false, dryRun, steps, record: null };
    }
    appVersion = res.version;
    if (res.binPath) appBinPath = res.binPath;
    logStep('✓', 'Bond (bond-app)', res.detail);
    steps.push({ id: 'bond-app', ok: true, detail: res.detail });
    bondAppInstalledNow = res.installed;
  }

  // Bond's launcher entry and icon, as its install.sh writes them; also restores them when an
  // earlier setup installed Bond without them (the window then showed a generic icon).
  if (platform === 'linux') {
    const launcher = linuxLauncherPaths(xdgDataHome);
    const missing = !fs.existsSync(launcher.desktop) || !fs.existsSync(launcher.icon);
    if (dryRun) {
      if (bondAppInstalledNow || missing) {
        const detail = `would write ${launcher.desktop} and ${launcher.icon}`;
        logStep('✓', 'Bond launcher', detail);
        steps.push({ id: 'launcher', ok: true, skipped: true, detail });
      }
    } else {
      const res = await installLinuxLauncher({
        xdgDataHome,
        appInstallDir,
        bondAppBin: path.join(localBinDir, 'bond-app'),
        force: bondAppInstalledNow,
        runCommand,
      });
      if (res.status === 'written') {
        const detail = `${res.paths.desktop} and its icon`;
        logStep('✓', 'Bond launcher', detail);
        steps.push({ id: 'launcher', ok: true, detail });
      } else if (res.status === 'no-icon' && missing) {
        const detail = `no ${res.iconSource} to take the icon from; Bond's install.sh adds the launcher`;
        logStep('!', 'Bond launcher', detail);
        steps.push({ id: 'launcher', ok: true, skipped: true, detail });
      }
    }
  }

  const detectedHc = await detectBinaryVersion('hc', localBinDir, platform, runCommand);
  let hcVersion = detectedHc.version;
  const hcNeedsInstall = !hcVersion || compareVersions(hcVersion, MIN_HC_VERSION) < 0;

  if (!hcNeedsInstall) {
    const detail = `${hcVersion} (>= ${MIN_HC_VERSION})`;
    logStep('✓', 'hc (herdr-core)', detail);
    steps.push({ id: 'hc', ok: true, skipped: true, detail });
  } else {
    const res = await installHcFromManifest({
      fetchFn,
      runCommand,
      platform,
      arch,
      localBinDir,
      installedVersion: hcVersion,
      dryRun,
    });
    if (!res.ok) {
      logStep('✗', 'hc (herdr-core)', res.detail);
      steps.push({ id: 'hc', ok: false, detail: res.detail });
      return { ok: false, dryRun, steps, record: null };
    }
    hcVersion = res.version;
    logStep('✓', 'hc (herdr-core)', res.detail);
    steps.push({ id: 'hc', ok: true, detail: res.detail });
  }

  if (!isDirInPath(localBinDir, pathEnv, platform)) {
    if (normPlatform === 'windows') {
      if (dryRun) {
        logStep('✓', 'PATH', `would add ${localBinDir} to user PATH`);
      } else {
        const added = await addDirToWindowsUserPath(localBinDir, runCommand);
        if (added) {
          if (deps.pathEnv === undefined && !isDirInPath(localBinDir, process.env.PATH ?? '', platform)) {
            process.env.PATH = process.env.PATH ? `${localBinDir}${path.delimiter}${process.env.PATH}` : localBinDir;
          }
          logStep('✓', 'PATH', `added ${localBinDir} to user PATH (open a new terminal to use it)`);
        } else {
          logStep('!', 'PATH', `${localBinDir} is not in PATH`, `Add ${localBinDir} to your user PATH`);
        }
      }
    } else {
      logStep(
        '!',
        'PATH',
        `${localBinDir} is not in PATH`,
        `Add to your shell profile: export PATH="$HOME/.local/bin:$PATH"`
      );
    }
  }

  // Step 3: bond CLI and bond-orchestrator global npm packages (only if missing or below minimum)
  const targetBondVersion = readBondVersionFromEnv();
  const bondRes = await runCommand('bond', ['--version'], 10_000);
  let bondVersion = bondRes.ok ? extractSemver(bondRes.stdout) : null;
  const bondNeedsInstall = !bondRes.ok || (bondVersion !== null && compareVersions(bondVersion, targetBondVersion) < 0);

  if (!bondNeedsInstall) {
    const detail = `${bondVersion ?? 'installed'} (>= ${targetBondVersion})`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, skipped: true, detail });
  } else if (dryRun) {
    await removeLegacyBond(runCommand, dryRun, logStep, steps);
    const detail = `would run: npm install -g ${BOND_PACKAGE}@${targetBondVersion} ${NPM_PUBLIC_REGISTRY_ARG}`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, skipped: true, detail });
    bondVersion = targetBondVersion;
  } else {
    // npm only: an old bond from Homebrew or a release binary is not replaced behind the person's back.
    const installArgs = ['install', '-g', `${BOND_PACKAGE}@${targetBondVersion}`, NPM_PUBLIC_REGISTRY_ARG];
    const origin = bondRes.ok ? await (deps.bondOrigin ?? detectBondOrigin)(runCommand, platform) : { kind: 'none' as const, path: null };
    if (origin.kind === 'brew' || origin.kind === 'binary') {
      const via = origin.kind === 'brew' ? 'Homebrew' : `a binary (${origin.path})`;
      logStep('✗', 'bond CLI', `${bondVersion ?? 'installed'} from ${via}; bond now installs only with npm`, nonNpmBondFix(origin, installArgs));
      steps.push({ id: 'bond', ok: false, detail: `bond from ${via}, not npm` });
      return { ok: false, dryRun, steps, record: null };
    }
    await removeLegacyBond(runCommand, dryRun, logStep, steps);
    const npmRes = await runCommand('npm', installArgs, 180_000);
    if (!npmRes.ok) {
      const fix = `npm ${installArgs.join(' ')}`;
      logStep('✗', 'bond CLI', npmRes.stderr.trim() || npmRes.error || 'npm install failed', fix);
      steps.push({ id: 'bond', ok: false, detail: 'npm install failed' });
      return { ok: false, dryRun, steps, record: null };
    }
    const postBond = await runCommand('bond', ['--version'], 10_000);
    bondVersion = (postBond.ok ? extractSemver(postBond.stdout) : null) ?? targetBondVersion;
    const detail = `installed ${bondVersion}`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, detail });
  }

  // bond-orchestrator must be in npm's global install (what `bond-orchestrator service` and `update` use), not
  // just on the PATH: under `npx` the PATH has npx's temporary copy.
  const installedBondAppVer = await globalNpmVersion(runCommand, ORCHESTRATOR_PACKAGE);
  const bondAppNeedsInstall =
    installedBondAppVer === null || compareVersions(installedBondAppVer, bondAppVersion) < 0;

  if (!bondAppNeedsInstall) {
    const detail = `${installedBondAppVer ?? bondAppVersion} (>= ${bondAppVersion})`;
    logStep('✓', 'bond-orchestrator CLI', detail);
    steps.push({ id: 'bond-orchestrator', ok: true, skipped: true, detail });
  } else if (dryRun) {
    const detail = `would run: npm install -g ${ORCHESTRATOR_PACKAGE}@${bondAppVersion} ${ORCHESTRATOR_REGISTRY_ARG}`;
    logStep('✓', 'bond-orchestrator CLI', detail);
    steps.push({ id: 'bond-orchestrator', ok: true, skipped: true, detail });
  } else {
    const npmRes = await runCommand(
      'npm',
      ['install', '-g', `${ORCHESTRATOR_PACKAGE}@${bondAppVersion}`, ORCHESTRATOR_REGISTRY_ARG],
      180_000
    );
    if (!npmRes.ok) {
      const fix = `npm install -g ${ORCHESTRATOR_PACKAGE}@${bondAppVersion} ${ORCHESTRATOR_REGISTRY_ARG}`;
      logStep('✗', 'bond-orchestrator CLI', npmRes.stderr.trim() || npmRes.error || 'npm install failed', fix);
      steps.push({ id: 'bond-orchestrator', ok: false, detail: 'npm install failed' });
      return { ok: false, dryRun, steps, record: null };
    }
    const detail = `installed ${bondAppVersion}`;
    logStep('✓', 'bond-orchestrator CLI', detail);
    steps.push({ id: 'bond-orchestrator', ok: true, detail });
  }
  await removeLegacyOrchestrator(runCommand, dryRun, logStep, steps);


  // Step 5: Data dir (~/.bond-app, 0700 / user-only ACL) and API token (0600 / user-only ACL)
  const permNote = normPlatform === 'windows' ? 'user-only ACL' : '0700/0600';
  if (dryRun) {
    const detail = `would ensure ${dataDir} and token (${permNote})`;
    logStep('✓', 'Data dir & token', detail);
    steps.push({ id: 'data-dir', ok: true, skipped: true, detail });
  } else {
    loadConfig({ dataDir, host, port });
    const tokenPath = path.join(dataDir, 'token');
    if (normPlatform === 'windows') {
      await restrictPath(dataDir, 0o700, { platform, runCommand });
      if (fs.existsSync(tokenPath)) {
        await restrictPath(tokenPath, 0o600, { platform, runCommand });
      }
    }
    const detail = `${dataDir} and token (${permNote}) ready`;
    logStep('✓', 'Data dir & token', detail);
    steps.push({ id: 'data-dir', ok: true, detail });
  }

  // Step 6: Runner image (check only, never build — D5)
  const imageCheck = doctorReport.checks.find((c) => c.id === 'runner-image');
  if (imageCheck) {
    const icon = imageCheck.status === 'ok' ? '✓' : '!';
    const detail =
      imageCheck.status === 'ok'
        ? imageCheck.detail
        : `${imageCheck.detail} — build it in Bond's wizard (Ajustes → Imagen)`;
    logStep(icon, 'Runner image', detail);
    steps.push({ id: 'runner-image', ok: true, detail });
  }

  // Step 6b: Orchestrator user service (default yes with --yes, skipped with --no-service)
  let wantService = false;
  if (options.noService) {
    wantService = false;
  } else if (options.yes) {
    wantService = true;
  } else if (isTTY && !dryRun) {
    const ans = await promptFn('  Install orchestrator as a user service (auto-start on login)? [Y/n] ');
    wantService = isYesAnswer(ans, true);
  }

  if (dryRun) {
    const detail = options.noService
      ? 'skipped (--no-service)'
      : `would install orchestrator user service on port ${port}`;
    logStep('✓', 'User service', detail);
    steps.push({ id: 'service', ok: true, skipped: true, detail });
  } else if (!wantService) {
    const detail = options.noService
      ? 'skipped (--no-service; run bond-orchestrator start in foreground)'
      : 'skipped (run bond-orchestrator service install or bond-orchestrator start)';
    logStep('✓', 'User service', detail);
    steps.push({ id: 'service', ok: true, skipped: true, detail });
  } else {
    const installSvcFn = deps.installService ?? installService;
    const svcRes = await installSvcFn({
      port,
      host,
      dataDir,
      runnerImage: options.runnerImage,
      deps: {
        runCommand,
        platform,
        homeDir,
        ...deps.serviceDeps,
      },
    });
    if (!svcRes.ok) {
      logStep('!', 'User service', svcRes.detail);
      steps.push({ id: 'service', ok: true, skipped: true, detail: svcRes.detail });
    } else {
      logStep('✓', 'User service', svcRes.detail);
      steps.push({ id: 'service', ok: true, detail: svcRes.detail });

      const checkHealthFn =
        deps.checkHealth ?? deps.doctorDeps?.checkHealth ?? (await import('../cli.ts')).checkHttpHealth;
      const deadline = Date.now() + (deps.serviceWaitTimeoutMs ?? 10_000);
      let apiReady = false;
      while (Date.now() <= deadline) {
        try {
          const h = await checkHealthFn(host, port, 1000);
          if (h.ok) {
            apiReady = true;
            break;
          }
        } catch {
          // retry until timeout
        }
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      if (apiReady) {
        logStep('✓', 'Orchestrator API', `listening at http://${host}:${port}`);
      } else {
        logStep('!', 'Orchestrator API', `did not respond at http://${host}:${port} within timeout`);
      }
    }
  }

  // Step 7: Open Bond (it starts on the bond layout; the window is not touched further)
  if (dryRun) {
    const detail = 'would open Bond';
    logStep('✓', 'Open Bond', detail);
    steps.push({ id: 'open-bond-app', ok: true, skipped: true, detail });
  } else {
    const open = deps.openBondApp ?? (await import('../cli.ts')).openBondApp;
    try {
      await open({ home: appHome, bondAppBin: appBinPath });
      const detail = 'opened';
      logStep('✓', 'Open Bond', detail);
      steps.push({ id: 'open-bond-app', ok: true, detail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logStep('!', 'Open Bond', `${msg} (run 'bond-orchestrator open' later)`);
      steps.push({ id: 'open-bond-app', ok: true, skipped: true, detail: msg });
    }
  }

  // Step 8: Write ~/.bond-app/setup.json (idempotent: skip rewrite if unchanged)
  const record: SetupRecord = {
    version: bondAppVersion,
    at: nowFn().toISOString(),
    bond_app: appVersion,
    hc: hcVersion,
    bond: bondVersion,
    platform: normPlatform,
  };

  if (dryRun) {
    const detail = `would write ${path.join(dataDir, 'setup.json')}`;
    logStep('✓', 'setup.json', detail);
    steps.push({ id: 'setup-record', ok: true, skipped: true, detail });
  } else {
    const existing = readSetupRecord(dataDir);
    const setupPath = path.join(dataDir, 'setup.json');
    if (sameSetupRecord(existing, record)) {
      logStep('✓', 'setup.json', `unchanged (${setupPath})`);
      steps.push({ id: 'setup-record', ok: true, skipped: true, detail: 'unchanged' });
      return { ok: true, dryRun, steps, record: existing };
    }
    const dataDirExisted = fs.existsSync(dataDir);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!dataDirExisted) {
      await restrictPath(dataDir, 0o700, { platform, runCommand });
    }
    fs.writeFileSync(setupPath, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await restrictPath(setupPath, 0o600, { platform, runCommand });
    logStep('✓', 'setup.json', `written (${setupPath})`);
    steps.push({ id: 'setup-record', ok: true, detail: `written (${setupPath})` });
  }

  void errorLog;
  return { ok: true, dryRun, steps, record };
}

export function warnFirstRunIfNeeded(opts: { dataDir?: string; deps?: SetupDeps } = {}): void {
  const deps = opts.deps ?? {};
  const homeDir = deps.homeDir ?? os.homedir();
  const dataDir = opts.dataDir ?? deps.dataDir ?? defaultDataDir({ platform: deps.platform, homeDir });
  if (readSetupRecord(dataDir)) return;
  const log = deps.log ?? console.log;
  log("bond-orchestrator: initial setup has not been run yet. Run 'bond-orchestrator setup' to configure it.");
}

export async function maybeHandleFirstRun(opts: {
  fromStart: boolean;
  dataDir?: string;
  deps?: SetupDeps;
}): Promise<{ ranSetup: boolean; setupOk: boolean }> {
  const deps = opts.deps ?? {};
  const homeDir = deps.homeDir ?? os.homedir();
  const dataDir = opts.dataDir ?? deps.dataDir ?? defaultDataDir({ platform: deps.platform, homeDir });
  if (readSetupRecord(dataDir)) {
    return { ranSetup: false, setupOk: true };
  }

  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const log = deps.log ?? console.log;
  const promptFn = deps.prompt ?? defaultPrompt;

  if (!isTTY) {
    log("bond-orchestrator: initial setup has not been run yet. Run 'bond-orchestrator setup' to configure it.");
    return { ranSetup: false, setupOk: true };
  }

  const msg = opts.fromStart
    ? "bond-orchestrator has not been set up yet. Run 'bond-orchestrator setup' first? [y/N] "
    : "bond-orchestrator has not been set up yet. Run 'bond-orchestrator setup' now? [y/N] ";
  const ans = await promptFn(msg);
  if (!isYesAnswer(ans, false)) {
    return { ranSetup: false, setupOk: true };
  }

  const res = await runSetup({ dataDir, deps });
  return { ranSetup: true, setupOk: res.ok };
}

export interface UpdateOptions {
  dryRun?: boolean;
  port?: number;
  host?: string;
  dataDir?: string;
  home?: string;
  runnerImage?: string;
  deps?: SetupDeps;
}

export interface UpdateResult {
  ok: boolean;
  dryRun: boolean;
  steps: SetupStepResult[];
  imageOutdated: boolean;
}

export async function runUpdate(options: UpdateOptions = {}): Promise<UpdateResult> {
  const deps = options.deps ?? {};
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const platform = deps.platform ?? process.platform;
  const normPlatform = normalizePlatform(platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const pathCtx = { platform, homeDir };
  const dataDir = options.dataDir ?? deps.dataDir ?? defaultDataDir(pathCtx);
  const appHome = options.home ?? deps.appHome ?? defaultAppHome(pathCtx);
  const log = deps.log ?? console.log;
  const restartSvcFn = deps.restartService ?? restartService;
  const dryRun = Boolean(options.dryRun);
  const port = options.port ?? parseInt(process.env.BOND_APP_PORT || '6969', 10);
  const host = options.host ?? process.env.BOND_APP_HOST ?? '127.0.0.1';

  const steps: SetupStepResult[] = [];
  const logStep = (icon: '✓' | '✗' | '!', label: string, detail: string, fix?: string) => {
    log(`  ${icon} ${label}: ${detail}`);
    if (fix) log(`    fix: ${fix}`);
  };

  log(`bond-orchestrator update (${normPlatform}${dryRun ? ', dry-run' : ''})`);

  // 1. Update bond first, with npm (the only way it installs now): up to 1.16.8 it shipped its own
  //    `bond-app` bin, and npm would refuse to install bond-app over it (EEXIST). The old-scope
  //    package goes first for the same reason (its `bond` bin). A bond from Homebrew or a release
  //    binary is left alone with a fix: npm would hit EEXIST on its file or stay behind it on the
  //    PATH. A failure here warns and goes on: bond-orchestrator still gets updated.
  const bondInstallArgs = ['install', '-g', `${BOND_PACKAGE}@latest`, NPM_PUBLIC_REGISTRY_ARG];
  const bondOrigin = await (deps.bondOrigin ?? detectBondOrigin)(runCommand, platform);
  if (bondOrigin.kind === 'brew' || bondOrigin.kind === 'binary') {
    const via = bondOrigin.kind === 'brew' ? 'Homebrew' : `a binary (${bondOrigin.path})`;
    logStep('!', 'bond CLI', `not updated (bond from ${via}; bond now installs only with npm)`, nonNpmBondFix(bondOrigin, bondInstallArgs));
    steps.push({ id: 'bond', ok: true, skipped: true, detail: `not updated (bond from ${via}, not npm)` });
  } else if (dryRun) {
    await removeLegacyBond(runCommand, dryRun, logStep, steps);
    const detail = `would run: npm ${bondInstallArgs.join(' ')}`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, skipped: true, detail });
  } else {
    await removeLegacyBond(runCommand, dryRun, logStep, steps);
    const res = await runCommand('npm', bondInstallArgs, 180_000);
    if (!res.ok) {
      const fix = `npm ${bondInstallArgs.join(' ')}`;
      logStep('!', 'bond CLI', `not updated: ${(res.stderr.trim() || res.error || 'failed').split('\n').slice(-3).join(' ')}`, fix);
      steps.push({ id: 'bond', ok: true, skipped: true, detail: 'not updated (npm install failed)' });
    } else {
      const verRes = await runCommand('bond', ['--version'], 10_000);
      const ver = verRes.ok ? extractSemver(verRes.stdout) : null;
      const detail = ver ? `updated to ${ver}` : 'updated';
      logStep('✓', 'bond CLI', detail);
      steps.push({ id: 'bond', ok: true, detail });
    }
  }

  // 2. Update bond-orchestrator via npm (public registry)
  if (dryRun) {
    const detail = `would run: npm install -g ${ORCHESTRATOR_PACKAGE}@latest ${ORCHESTRATOR_REGISTRY_ARG}`;
    logStep('✓', 'bond-orchestrator', detail);
    steps.push({ id: 'bond-orchestrator', ok: true, skipped: true, detail });
  } else {
    const npmRes = await runCommand(
      'npm',
      ['install', '-g', `${ORCHESTRATOR_PACKAGE}@latest`, ORCHESTRATOR_REGISTRY_ARG],
      180_000
    );
    if (!npmRes.ok) {
      const fix = `npm install -g ${ORCHESTRATOR_PACKAGE}@latest ${ORCHESTRATOR_REGISTRY_ARG}`;
      logStep('✗', 'bond-orchestrator', npmRes.stderr.trim() || npmRes.error || 'npm install failed', fix);
      steps.push({ id: 'bond-orchestrator', ok: false, detail: 'npm install failed' });
      return { ok: false, dryRun, steps, imageOutdated: false };
    }
    const ver = await globalNpmVersion(runCommand, ORCHESTRATOR_PACKAGE);
    const detail = ver ? `updated to ${ver}` : 'updated';
    logStep('✓', 'bond-orchestrator', detail);
    steps.push({ id: 'bond-orchestrator', ok: true, detail });
  }
  await removeLegacyOrchestrator(runCommand, dryRun, logStep, steps);

  // 4. Rewrite the user service (if installed) with this version's unit/plist, then restart it:
  //    fixes to the service itself (macOS PATH, 0.3.1) reach existing installs this way.
  const serviceDeps: ServiceDeps = {
    runCommand,
    platform,
    homeDir,
    ...deps.serviceDeps,
  };
  const svcStatus = await getServiceStatus({ port, host, dataDir, deps: serviceDeps });
  if (svcStatus.supported && (svcStatus.installed || svcStatus.legacy)) {
    if (dryRun) {
      const detail = `would rewrite and restart user service (${svcStatus.serviceName})`;
      logStep('✓', 'User service', detail);
      steps.push({ id: 'service', ok: true, skipped: true, detail });
    } else {
      const reinstall = await (deps.installService ?? installService)({ port, host, dataDir, runnerImage: options.runnerImage, deps: serviceDeps });
      if (!reinstall.ok) logStep('!', 'User service', `could not rewrite it: ${reinstall.detail}`);
      const svcRes = await restartSvcFn({
        port,
        host,
        dataDir,
        runnerImage: options.runnerImage,
        deps: serviceDeps,
      });
      if (svcRes.ok) {
        logStep('✓', 'User service', svcRes.detail);
        steps.push({ id: 'service', ok: true, detail: svcRes.detail });
      } else {
        logStep('!', 'User service', svcRes.detail);
        steps.push({ id: 'service', ok: true, skipped: true, detail: svcRes.detail });
      }
    }
  } else {
    const detail = 'not installed (skipped)';
    logStep('✓', 'User service', detail);
    steps.push({ id: 'service', ok: true, skipped: true, detail });
  }

  // 5. Check runner image recipe without rebuilding (D5)
  const doctorReport = await runDoctor({
    port,
    host,
    dataDir,
    home: appHome,
    runnerImage: options.runnerImage,
    deps: {
      ...deps.doctorDeps,
      runCommand,
      nodeVersion: deps.nodeVersion,
      platform,
      serviceDeps,
    },
  });
  const imageCheck = doctorReport.checks.find((c) => c.id === 'runner-image');
  let imageOutdated = false;
  if (imageCheck && imageCheck.status !== 'ok') {
    imageOutdated = true;
    logStep(
      '!',
      'Runner image',
      `${imageCheck.detail} — rebuild it in Settings → Image (not rebuilt automatically)`,
      imageCheck.fix
    );
    steps.push({ id: 'runner-image', ok: true, detail: imageCheck.detail });
  } else if (imageCheck) {
    logStep('✓', 'Runner image', imageCheck.detail);
    steps.push({ id: 'runner-image', ok: true, detail: imageCheck.detail });
  }

  return { ok: true, dryRun, steps, imageOutdated };
}

export interface UninstallOptions {
  purge?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  port?: number;
  host?: string;
  dataDir?: string;
  home?: string;
  deps?: SetupDeps;
}

export interface UninstallResult {
  ok: boolean;
  dryRun: boolean;
  purged: boolean;
  steps: SetupStepResult[];
}

export async function runUninstall(options: UninstallOptions = {}): Promise<UninstallResult> {
  const deps = options.deps ?? {};
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const platform = deps.platform ?? process.platform;
  const normPlatform = normalizePlatform(platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const pathCtx = { platform, homeDir };
  const dataDir = options.dataDir ?? deps.dataDir ?? defaultDataDir(pathCtx);
  const legacyHome = options.home ?? deps.legacyHerdrAppHome ?? legacyHerdrAppHome(pathCtx);
  const xdgDataHome = deps.xdgDataHome ?? defaultLauncherDataHome(pathCtx);
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptFn = deps.prompt ?? defaultPrompt;
  const log = deps.log ?? console.log;
  const uninstallSvcFn = deps.uninstallService ?? uninstallService;
  const dryRun = Boolean(options.dryRun);
  const port = options.port ?? parseInt(process.env.BOND_APP_PORT || '6969', 10);
  const host = options.host ?? process.env.BOND_APP_HOST ?? '127.0.0.1';

  const steps: SetupStepResult[] = [];
  let allOk = true;
  let purged = false;
  const logStep = (icon: '✓' | '✗' | '!', label: string, detail: string) => {
    log(`  ${icon} ${label}: ${detail}`);
  };

  log(`bond-orchestrator uninstall (${normPlatform}${dryRun ? ', dry-run' : ''})`);

  // 1. User service
  const serviceDeps: ServiceDeps = {
    runCommand,
    platform,
    homeDir,
    ...deps.serviceDeps,
  };
  const svcStatus = await getServiceStatus({ port, host, dataDir, deps: serviceDeps });
  if (svcStatus.supported && (svcStatus.installed || svcStatus.legacy)) {
    if (dryRun) {
      const detail = `would uninstall user service (${svcStatus.serviceName})`;
      logStep('✓', 'User service', detail);
      steps.push({ id: 'service', ok: true, skipped: true, detail });
    } else {
      const svcRes = await uninstallSvcFn({ port, host, dataDir, deps: serviceDeps });
      if (svcRes.ok) {
        logStep('✓', 'User service', svcRes.detail);
        steps.push({ id: 'service', ok: true, detail: svcRes.detail });
      } else {
        logStep('✗', 'User service', svcRes.detail);
        steps.push({ id: 'service', ok: false, detail: svcRes.detail });
        allOk = false;
      }
    }
  } else {
    const detail = 'not installed (skipped)';
    logStep('✓', 'User service', detail);
    steps.push({ id: 'service', ok: true, skipped: true, detail });
  }

  // 2. What older versions installed into herdr-app (layout, mods, themes, launcher): only
  //    the files they marked as theirs. Bond ships its own; nothing of Bond's is touched.
  legacyCleanup(legacyHome, xdgDataHome, platform, dryRun, deps, logStep, steps);

  // 4. Data directory (~/.bond-app) — only with --purge and confirmation (or --yes)
  if (!options.purge) {
    const detail = `preserved ${dataDir} (use --purge to remove database, token and credentials)`;
    logStep('✓', 'Data dir', detail);
    steps.push({ id: 'data-dir', ok: true, skipped: true, detail });
  } else if (dryRun) {
    const detail = `would remove ${dataDir}`;
    logStep('✓', 'Data dir', detail);
    steps.push({ id: 'data-dir', ok: true, skipped: true, detail });
  } else if (!fs.existsSync(dataDir)) {
    const detail = `${dataDir} does not exist (skipped)`;
    logStep('✓', 'Data dir', detail);
    steps.push({ id: 'data-dir', ok: true, skipped: true, detail });
  } else {
    let confirmed = Boolean(options.yes);
    if (!confirmed) {
      if (!isTTY) {
        const detail = `refusing to purge ${dataDir} without --yes in non-interactive mode`;
        logStep('✗', 'Data dir', detail);
        steps.push({ id: 'data-dir', ok: false, detail });
        allOk = false;
      } else {
        const ans = await promptFn(`  Remove ${dataDir} (database, token and credentials)? [y/N] `);
        confirmed = isYesAnswer(ans, false);
        if (!confirmed) {
          const detail = `preserved ${dataDir} (cancelled)`;
          logStep('✓', 'Data dir', detail);
          steps.push({ id: 'data-dir', ok: true, skipped: true, detail });
        }
      }
    }
    if (confirmed) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      purged = true;
      const detail = `removed ${dataDir}`;
      logStep('✓', 'Data dir', detail);
      steps.push({ id: 'data-dir', ok: true, detail });
    }
  }

  log('  Note: Bond, hc and bond were not uninstalled (they may be used by other projects).');
  return { ok: allOk, dryRun, purged, steps };
}

/**
 * Remove what versions up to 0.3.30 installed: the layout, mods and themes in the herdr-app
 * home and the optional «bond» launcher (only the files they marked as theirs; see legacy-ui.ts).
 * Quiet when there is nothing: most machines never had them.
 */
function legacyCleanup(
  home: string,
  dataHome: string,
  platform: NodeJS.Platform,
  dryRun: boolean,
  deps: SetupDeps,
  logStep: (icon: '✓' | '✗' | '!', label: string, detail: string) => void,
  steps: SetupStepResult[]
): void {
  if (dryRun) {
    const detail = `would remove what older versions installed in ${home} and the old «bond» launcher (only their marked files)`;
    logStep('✓', 'Old herdr-app integration', detail);
    steps.push({ id: 'legacy-app', ok: true, skipped: true, detail });
    return;
  }
  try {
    const app = (deps.removeLegacyApp ?? removeLegacyApp)(home);
    const launcher = (deps.removeLegacyLauncher ?? removeLegacyLauncher)(dataHome, { platform });
    const removed = app.removed.length + launcher.removed.length;
    const kept = app.kept.length + launcher.kept.length;
    if (!removed && !kept) {
      steps.push({ id: 'legacy-app', ok: true, skipped: true, detail: 'nothing to remove' });
      return;
    }
    const detail = `removed ${removed} item(s) older versions installed (${home}${launcher.removed.length ? ', launcher' : ''})${kept ? `; kept ${kept} edited or not theirs` : ''}`;
    logStep('✓', 'Old herdr-app integration', detail);
    steps.push({ id: 'legacy-app', ok: true, detail });
  } catch (err: unknown) {
    const detail = `could not clean up ${home}: ${err instanceof Error ? err.message : String(err)}`;
    logStep('!', 'Old herdr-app integration', detail);
    steps.push({ id: 'legacy-app', ok: true, skipped: true, detail });
  }
}

export interface BondOrigin {
  kind: 'npm' | 'brew' | 'binary' | 'none';
  path: string | null;
}

/**
 * Where the `bond` on PATH comes from, by its real path: npm's global node_modules, or (from
 * before bond installed only with npm) Homebrew's Cellar or a release binary; none when there is no bond.
 */
export async function detectBondOrigin(
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>,
  platform: NodeJS.Platform
): Promise<BondOrigin> {
  const exe = platform === 'win32' ? ['bond.cmd', 'bond.exe', 'bond'] : ['bond'];
  let found: string | null = null;
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    for (const name of exe) {
      const p = path.join(dir, name);
      if (dir && fs.existsSync(p)) {
        found = p;
        break;
      }
    }
    if (found) break;
  }
  if (!found) return { kind: 'none', path: null };
  let real = found;
  try {
    real = fs.realpathSync(found);
  } catch {}
  return { kind: classifyBondPath(real, (await runCommand('npm', ['root', '-g'], 15_000)).stdout.trim()), path: real };
}

/** brew when it lives in a Homebrew Cellar, npm when under npm's global root (or an npm package), else binary. */
export function classifyBondPath(real: string, npmRoot: string): BondOrigin['kind'] {
  const r = real.replace(/\\/g, '/');
  if (/\/Cellar\/bond\//.test(r) || /\/homebrew\/Cellar\//i.test(r)) return 'brew';
  const root = npmRoot.replace(/\\/g, '/');
  if ((root && r.startsWith(`${root}/`)) || /\/node_modules\/@[^/]+\/bond\//.test(r)) return 'npm';
  return 'binary';
}
