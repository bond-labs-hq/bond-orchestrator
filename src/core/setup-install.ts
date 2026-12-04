import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.ts';
import { MIN_HC_VERSION, MIN_HERDR_APP_VERSION, compareVersions } from '../runner/hc-client.ts';
import { install, removeApp, removeLauncher, type InstallOptions, type InstallResult } from '../../scripts/app-install.ts';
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
  defaultHerdrAppHome,
  defaultHerdrAppInstallDir,
  defaultLauncherDataHome,
  defaultLocalBinDir,
} from './paths.ts';
import { restrictPath } from './permissions.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const HERDR_APP_MANIFEST_URL = 'https://releases.herdr.dev/app/latest.json';
export const HERDR_CORE_MANIFEST_URL = 'https://releases.herdr.dev/core/latest.json';
export const NPM_PUBLIC_REGISTRY_ARG = '--@jmanuelcorral:registry=https://registry.npmjs.org/';
/** This CLI on npm, and the name it had up to 0.3.30 (its `bond-app` bin now clashes with Bond's). */
export const ORCHESTRATOR_PACKAGE = '@bond-labs-hq/bond-orchestrator';
export const LEGACY_ORCHESTRATOR_PACKAGE = '@jmanuelcorral/bond-app';
export const ORCHESTRATOR_REGISTRY_ARG = '--@bond-labs-hq:registry=https://registry.npmjs.org/';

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
  herdr_app: string | null;
  hc: string | null;
  bond: string | null;
  platform: DoctorPlatform;
}

export interface SetupOptions {
  yes?: boolean;
  noLauncher?: boolean;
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
  /** Where the installed bond comes from (npm, Homebrew, its own binary); tests fake it. */
  bondOrigin?: (runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>, platform: NodeJS.Platform) => Promise<BondOrigin>;
  homeDir?: string;
  dataDir?: string;
  herdrAppHome?: string;
  xdgDataHome?: string;
  localBinDir?: string;
  herdrAppInstallDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  pathEnv?: string;
  isTTY?: boolean;
  prompt?: (question: string) => Promise<string>;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
  openHerdrApp?: (opts: { home?: string | null; herdrAppBin?: string | null }) => Promise<void>;
  installApp?: (opts: InstallOptions) => InstallResult;
  removeApp?: (home: string) => { removed: string[]; kept: string[] };
  removeLauncher?: (dataDir: string, opts?: { platform?: NodeJS.Platform }) => { removed: string[]; kept: string[] };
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
 * Up to 0.3.30 this CLI was `@jmanuelcorral/bond-app`, whose `bond-app` bin now shadows Bond's
 * `bond-app` on the PATH: setup and update uninstall it when npm's global install still has it.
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

async function installHerdrAppFromManifest(params: {
  fetchFn: FetchLike;
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  platform: NodeJS.Platform;
  arch: string;
  herdrAppInstallDir: string;
  localBinDir: string;
  installedVersion: string | null;
  dryRun: boolean;
}): Promise<{ ok: boolean; version: string | null; installed: boolean; detail: string; binPath?: string }> {
  const { fetchFn, runCommand, platform, arch, herdrAppInstallDir, localBinDir, installedVersion, dryRun } = params;
  const targetKey = resolveTargetKey(platform, arch);
  if (!targetKey) {
    return { ok: false, version: installedVersion, installed: false, detail: `unsupported platform ${platform}/${arch}` };
  }

  let manifest: ReleaseManifest;
  try {
    manifest = await fetchManifest(fetchFn, HERDR_APP_MANIFEST_URL);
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
        ? ' (macOS Intel is not published yet; Apple Silicon only)'
        : '';
    return {
      ok: false,
      version: installedVersion,
      installed: false,
      detail: `no herdr-app release target for '${targetKey}'${hint}`,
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
      detail: `would download herdr-app ${manifest.version} (${targetKey}) and verify sha256`,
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-herdr-app-'));
  try {
    const ext = target.url.endsWith('.zip') ? '.zip' : '.tar.gz';
    const archivePath = path.join(tmpRoot, `herdr-app${ext}`);
    const extractDir = path.join(tmpRoot, 'extract');
    fs.writeFileSync(archivePath, dl.buffer);
    await extractArchive(archivePath, extractDir, platform, runCommand);

    const exeName = platform === 'win32' ? 'herdr-app.exe' : 'herdr-app';
    const nestedDir = path.join(extractDir, 'herdr-app');
    const nestedBin = path.join(nestedDir, exeName);
    const flatBin = path.join(extractDir, exeName);
    const srcDir = fs.existsSync(nestedBin) ? nestedDir : fs.existsSync(flatBin) ? extractDir : null;
    if (!srcDir) {
      return {
        ok: false,
        version: installedVersion,
        installed: false,
        detail: `archive did not contain '${exeName}'`,
      };
    }

    const installDir = herdrAppInstallDir;
    const stageDir = path.join(path.dirname(installDir), `.herdr-app.tmp-${process.pid}`);
    fs.rmSync(stageDir, { recursive: true, force: true });
    copyDirRecursive(srcDir, stageDir);
    const stagedBin = path.join(stageDir, exeName);
    if (platform !== 'win32') {
      fs.chmodSync(stagedBin, 0o755);
    }
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(installDir), { recursive: true });
    fs.renameSync(stageDir, installDir);

    const installedBin = path.join(installDir, exeName);
    const linkPath = path.join(localBinDir, exeName);
    replaceSymlinkOrCopy(installedBin, linkPath, platform === 'win32');

    return {
      ok: true,
      version: manifest.version,
      installed: true,
      detail: `installed ${manifest.version} to ${installDir} (linked ${linkPath})`,
      binPath: linkPath,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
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
    a.herdr_app === b.herdr_app &&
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
  const herdrAppHome = options.home ?? deps.herdrAppHome ?? defaultHerdrAppHome(pathCtx);
  const xdgDataHome = deps.xdgDataHome ?? defaultLauncherDataHome(pathCtx);
  const localBinDir = deps.localBinDir ?? defaultLocalBinDir(pathCtx);
  const herdrAppInstallDir = deps.herdrAppInstallDir ?? defaultHerdrAppInstallDir(pathCtx);
  const pathEnv = deps.pathEnv ?? process.env.PATH ?? '';
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptFn = deps.prompt ?? defaultPrompt;
  const log = deps.log ?? console.log;
  const errorLog = deps.errorLog ?? console.error;
  const installAppFn = deps.installApp ?? install;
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
    home: herdrAppHome,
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

  // Step 2: herdr-app & hc (only install/update if missing or below minimum; verify sha256 before extract)
  const detectedHerdrApp = await detectBinaryVersion('herdr-app', localBinDir, platform, runCommand);
  let herdrAppVersion = detectedHerdrApp.version;
  let herdrAppBinPath = detectedHerdrApp.binPath;
  const herdrAppNeedsInstall =
    !herdrAppVersion || compareVersions(herdrAppVersion, MIN_HERDR_APP_VERSION) < 0;

  if (!herdrAppNeedsInstall) {
    const detail = `${herdrAppVersion} (>= ${MIN_HERDR_APP_VERSION})`;
    logStep('✓', 'herdr-app', detail);
    steps.push({ id: 'herdr-app', ok: true, skipped: true, detail });
  } else {
    const res = await installHerdrAppFromManifest({
      fetchFn,
      runCommand,
      platform,
      arch,
      herdrAppInstallDir,
      localBinDir,
      installedVersion: herdrAppVersion,
      dryRun,
    });
    if (!res.ok) {
      logStep('✗', 'herdr-app', res.detail);
      steps.push({ id: 'herdr-app', ok: false, detail: res.detail });
      return { ok: false, dryRun, steps, record: null };
    }
    herdrAppVersion = res.version;
    if (res.binPath) herdrAppBinPath = res.binPath;
    logStep('✓', 'herdr-app', res.detail);
    steps.push({ id: 'herdr-app', ok: true, detail: res.detail });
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
    const detail = `would run: npm install -g @jmanuelcorral/bond@${targetBondVersion} ${NPM_PUBLIC_REGISTRY_ARG}`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, skipped: true, detail });
    bondVersion = targetBondVersion;
  } else {
    // An old bond from Homebrew or its own binary is upgraded that way: npm would hit EEXIST.
    const origin = bondRes.ok ? await (deps.bondOrigin ?? detectBondOrigin)(runCommand, platform) : { kind: 'none' as const, path: null };
    const [bin, binArgs]: [string, string[]] = origin.kind === 'brew'
      ? ['brew', ['upgrade', BOND_BREW_FORMULA]]
      : origin.kind === 'binary'
        ? ['bond', ['update']]
        : ['npm', ['install', '-g', `@jmanuelcorral/bond@${targetBondVersion}`, NPM_PUBLIC_REGISTRY_ARG]];
    const npmRes = await runCommand(bin, binArgs, 180_000);
    if (!npmRes.ok) {
      const fix = `${bin} ${binArgs.join(' ')}`;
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

  // Step 4: Layout, mods, themes + optional desktop launcher
  let wantLauncher = false;
  if (options.noLauncher) {
    wantLauncher = false;
  } else if (options.yes) {
    wantLauncher = true;
  } else if (isTTY && !dryRun) {
    const ans = await promptFn('  Install desktop launcher «bond»? [y/N] ');
    wantLauncher = isYesAnswer(ans, false);
  }

  if (dryRun) {
    const detail = `would install layout, mods and themes into ${herdrAppHome}${wantLauncher ? ' (with launcher)' : ''}`;
    logStep('✓', 'Layout, mods & themes', detail);
    steps.push({ id: 'app-integration', ok: true, skipped: true, detail });
  } else {
    try {
      const tokenFile = path.join(path.resolve(dataDir), 'token');
      const res = installAppFn({
        home: herdrAppHome,
        api: `http://${host}:${port}/api/v1`,
        tokenFile,
        check: false,
        skipVersionCheck: true,
        force: false,
        launcher: wantLauncher,
        dataHome: xdgDataHome,
        customHome: Boolean(options.home || deps.herdrAppHome || process.env.HERDR_APP_HOME),
        platform,
      });
      const detail = `installed in ${res.home} (${res.mods.length} mods, ${res.themes.length} themes${res.launcher ? ', launcher' : ''})`;
      logStep('✓', 'Layout, mods & themes', detail);
      steps.push({ id: 'app-integration', ok: true, detail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logStep('✗', 'Layout, mods & themes', msg);
      steps.push({ id: 'app-integration', ok: false, detail: msg });
      return { ok: false, dryRun, steps, record: null };
    }
  }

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
        : `${imageCheck.detail} — build it in the herdr-app wizard`;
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

  // Step 7: Open herdr-app with the bond layout (without touching the window further)
  if (dryRun) {
    const detail = `would open herdr-app with layout 'bond'`;
    logStep('✓', 'Open herdr-app', detail);
    steps.push({ id: 'open-herdr-app', ok: true, skipped: true, detail });
  } else if (deps.openHerdrApp) {
    try {
      await deps.openHerdrApp({ home: herdrAppHome, herdrAppBin: herdrAppBinPath });
      const detail = 'opened with layout bond';
      logStep('✓', 'Open herdr-app', detail);
      steps.push({ id: 'open-herdr-app', ok: true, detail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logStep('!', 'Open herdr-app', `${msg} (run 'bond-orchestrator open' later)`);
      steps.push({ id: 'open-herdr-app', ok: true, skipped: true, detail: msg });
    }
  } else {
    const { openHerdrApp } = await import('../cli.ts');
    try {
      await openHerdrApp({ home: herdrAppHome, herdrAppBin: herdrAppBinPath });
      const detail = 'opened with layout bond';
      logStep('✓', 'Open herdr-app', detail);
      steps.push({ id: 'open-herdr-app', ok: true, detail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logStep('!', 'Open herdr-app', `${msg} (run 'bond-orchestrator open' later)`);
      steps.push({ id: 'open-herdr-app', ok: true, skipped: true, detail: msg });
    }
  }

  // Step 8: Write ~/.bond-app/setup.json (idempotent: skip rewrite if unchanged)
  const record: SetupRecord = {
    version: bondAppVersion,
    at: nowFn().toISOString(),
    herdr_app: herdrAppVersion,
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
  const herdrAppHome = options.home ?? deps.herdrAppHome ?? defaultHerdrAppHome(pathCtx);
  const xdgDataHome = deps.xdgDataHome ?? defaultLauncherDataHome(pathCtx);
  const log = deps.log ?? console.log;
  const installAppFn = deps.installApp ?? install;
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

  // 1. Update bond the way it was installed, first: up to 1.16.8 it shipped its own `bond-app`
  //    bin, and npm would refuse to install bond-app over it (EEXIST). A bond from Homebrew
  //    (jmanuelcorral/tap/bond) or bond's own binary is not npm's: `npm install -g` hits EEXIST
  //    on its file. A failure here warns and goes on: bond-orchestrator still gets updated.
  const bondOrigin = await (deps.bondOrigin ?? detectBondOrigin)(runCommand, platform);
  const bondUpdate: [string, string[]] = bondOrigin.kind === 'brew'
    ? ['brew', ['upgrade', BOND_BREW_FORMULA]]
    : bondOrigin.kind === 'binary'
      ? ['bond', ['update']]
      : ['npm', ['install', '-g', '@jmanuelcorral/bond@latest', NPM_PUBLIC_REGISTRY_ARG]];
  const via = bondOrigin.kind === 'brew' ? 'Homebrew' : bondOrigin.kind === 'binary' ? `its own binary (${bondOrigin.path})` : 'npm';
  if (dryRun) {
    const detail = `would run: ${bondUpdate[0]} ${bondUpdate[1].join(' ')} (bond from ${via})`;
    logStep('✓', 'bond CLI', detail);
    steps.push({ id: 'bond', ok: true, skipped: true, detail });
  } else {
    const res = await runCommand(bondUpdate[0], bondUpdate[1], 180_000);
    if (!res.ok) {
      const fix = `${bondUpdate[0]} ${bondUpdate[1].join(' ')}`;
      logStep('!', 'bond CLI', `not updated (bond from ${via}): ${(res.stderr.trim() || res.error || 'failed').split('\n').slice(-3).join(' ')}`, fix);
      steps.push({ id: 'bond', ok: true, skipped: true, detail: `not updated (${via})` });
    } else {
      const verRes = await runCommand('bond', ['--version'], 10_000);
      const ver = verRes.ok ? extractSemver(verRes.stdout) : null;
      const detail = `${ver ? `updated to ${ver}` : 'updated'} (${via})`;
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

  // 3. Reinstall layout, mods and themes into herdr-app
  if (dryRun) {
    const detail = `would reinstall layout, mods and themes into ${herdrAppHome}`;
    logStep('✓', 'Layout, mods & themes', detail);
    steps.push({ id: 'app-integration', ok: true, skipped: true, detail });
  } else {
    try {
      const tokenFile = path.join(path.resolve(dataDir), 'token');
      const res = installAppFn({
        home: herdrAppHome,
        api: `http://${host}:${port}/api/v1`,
        tokenFile,
        check: false,
        skipVersionCheck: true,
        force: false,
        launcher: false,
        dataHome: xdgDataHome,
        customHome: Boolean(options.home || deps.herdrAppHome || process.env.HERDR_APP_HOME),
        platform,
      });
      const detail = `reinstalled in ${res.home} (${res.mods.length} mods, ${res.themes.length} themes)`;
      logStep('✓', 'Layout, mods & themes', detail);
      steps.push({ id: 'app-integration', ok: true, detail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logStep('✗', 'Layout, mods & themes', msg);
      steps.push({ id: 'app-integration', ok: false, detail: msg });
      return { ok: false, dryRun, steps, imageOutdated: false };
    }
  }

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
    home: herdrAppHome,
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
  const herdrAppHome = options.home ?? deps.herdrAppHome ?? defaultHerdrAppHome(pathCtx);
  const xdgDataHome = deps.xdgDataHome ?? defaultLauncherDataHome(pathCtx);
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const promptFn = deps.prompt ?? defaultPrompt;
  const log = deps.log ?? console.log;
  const removeAppFn = deps.removeApp ?? removeApp;
  const removeLauncherFn = deps.removeLauncher ?? removeLauncher;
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

  // 2. Layout, mods and themes (only those installed by bond-app)
  if (dryRun) {
    const detail = `would remove bond-app layout, mods and themes from ${herdrAppHome}`;
    logStep('✓', 'Layout, mods & themes', detail);
    steps.push({ id: 'app-integration', ok: true, skipped: true, detail });
  } else {
    const { removed, kept } = removeAppFn(herdrAppHome);
    const detail = removed.length
      ? `removed ${removed.length} item(s)${kept.length ? `; kept ${kept.length} foreign/edited` : ''}`
      : kept.length
        ? `nothing removed; kept ${kept.length} foreign/edited`
        : 'not installed (skipped)';
    logStep('✓', 'Layout, mods & themes', detail);
    steps.push({ id: 'app-integration', ok: true, detail });
  }

  // 3. Desktop launcher
  if (dryRun) {
    const detail = `would remove bond desktop launcher from ${xdgDataHome}`;
    logStep('✓', 'Desktop launcher', detail);
    steps.push({ id: 'launcher', ok: true, skipped: true, detail });
  } else {
    const { removed, kept } = removeLauncherFn(xdgDataHome, { platform });
    const detail = removed.length
      ? `removed ${removed.length} file(s)${kept.length ? `; kept ${kept.length} foreign/edited` : ''}`
      : kept.length
        ? `nothing removed; kept ${kept.length} foreign/edited`
        : 'not installed (skipped)';
    logStep('✓', 'Desktop launcher', detail);
    steps.push({ id: 'launcher', ok: true, detail });
  }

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

  log('  Note: herdr-app, hc and bond were not uninstalled (they may be used by other projects).');
  return { ok: allOk, dryRun, purged, steps };
}

/** The Homebrew formula of bond (the jmanuelcorral tap). */
export const BOND_BREW_FORMULA = 'jmanuelcorral/tap/bond';

export interface BondOrigin {
  kind: 'npm' | 'brew' | 'binary' | 'none';
  path: string | null;
}

/**
 * Where the `bond` on PATH comes from, by its real path: Homebrew's Cellar, npm's global
 * node_modules, or bond's own binary (install.sh); none when there is no bond.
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
  if ((root && r.startsWith(`${root}/`)) || /\/node_modules\/@jmanuelcorral\/bond\//.test(r)) return 'npm';
  return 'binary';
}
