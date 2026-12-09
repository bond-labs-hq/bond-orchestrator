import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import type { CommandOutput } from './doctor.ts';
import { installWindowsTask, queryWindowsTask, startWindowsTask, stopWindowsTask, uninstallWindowsTask } from './service-windows.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_SYSTEMD_UNIT = 'bond-orchestrator';
export const DEFAULT_LAUNCHD_LABEL = 'io.github.bond-labs-hq.orchestrator';
/** The names the service had while this CLI was `bond-app` (up to 0.3.30): install and uninstall remove it. */
export const LEGACY_SYSTEMD_UNIT = 'bond-app';
export const LEGACY_LAUNCHD_LABEL = 'dev.bond-app.orchestrator';

export type ServiceAction = 'status' | 'install' | 'start' | 'stop' | 'restart' | 'uninstall';
export type ServiceManager = 'systemd' | 'launchd' | 'windows';

/**
 * The bond-orchestrator the service starts must outlive this process: run from `npx` (its cache,
 * `…/_npx/<hash>/…`, is cleared at any time), point at the global install `setup` has just
 * made instead. Any other copy (global install, a checkout) is used as it is.
 */
export function stableBinPath(current: string, npmGlobalRoot: () => string | null = defaultNpmGlobalRoot): string {
  if (!/[\\/]_npx[\\/]/.test(current)) return current;
  const root = npmGlobalRoot();
  const global = root ? path.join(root, '@bond-labs-hq', 'bond-orchestrator', 'bin', 'bond-orchestrator.js') : null;
  return global && fs.existsSync(global) ? global : current;
}

function defaultNpmGlobalRoot(): string | null {
  try {
    return (
      execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
        encoding: 'utf8',
        timeout: 15_000,
        shell: process.platform === 'win32',
      }).trim() || null
    );
  } catch {
    return null;
  }
}

export interface ServiceDeps {
  runCommand?: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  xdgConfigHome?: string;
  nodePath?: string;
  binPath?: string;
  /** `npm root -g` (injectable): where the global bond-orchestrator lives when this copy is npx's. */
  npmGlobalRoot?: () => string | null;
  env?: NodeJS.ProcessEnv;
  uid?: number;
}

export interface ServiceOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  runnerImage?: string;
  serviceName?: string;
  deps?: ServiceDeps;
}

export interface ServiceStatusResult {
  ok: boolean;
  manager: ServiceManager;
  supported: boolean;
  available: boolean;
  installed: boolean;
  active: boolean;
  enabled: boolean;
  unitPath: string | null;
  serviceName: string;
  detail: string;
  /** The `bond-app` service of older versions is still installed (install/uninstall remove it). */
  legacy?: boolean;
  /** Port and data dir the service starts with, read from its unit or plist (absent if unknown). */
  target?: ServiceTarget;
}

export interface ServiceTarget {
  port: number;
  dataDir: string;
}

/** Split a systemd ExecStart line into its arguments (double quotes and backslash escapes). */
function splitSystemdExec(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) { cur += line[++i]; has = true; continue; }
    if (c === '"') { inQuote = !inQuote; has = true; continue; }
    if (!inQuote && /\s/.test(c)) { if (has) out.push(cur); cur = ''; has = false; continue; }
    cur += c; has = true;
  }
  if (has) out.push(cur);
  return out;
}

function unescapeXml(v: string): string {
  return v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/**
 * The port and data dir an installed service starts with: `--port` and `--data-dir` of the
 * systemd unit's ExecStart or the plist's ProgramArguments, as `service install` writes them.
 * Null when the file is missing or does not say (edited by hand, another layout).
 */
export function readServiceTarget(unitPath: string | null): ServiceTarget | null {
  if (!unitPath) return null;
  let text: string;
  try {
    text = fs.readFileSync(unitPath, 'utf8');
  } catch {
    return null;
  }
  let args: string[];
  if (unitPath.endsWith('.plist')) {
    const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '';
    args = [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1]));
  } else {
    const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
    if (!line) return null;
    args = splitSystemdExec(line);
  }
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const port = Number(value('--port'));
  const dataDir = value('--data-dir');
  if (!Number.isInteger(port) || port <= 0 || !dataDir) return null;
  return { port, dataDir: path.resolve(dataDir) };
}

export interface ServiceActionResult {
  ok: boolean;
  action: ServiceAction;
  manager: ServiceManager;
  supported: boolean;
  available: boolean;
  installed: boolean;
  active: boolean;
  unitPath: string | null;
  serviceName: string;
  detail: string;
}

async function defaultRunCommand(cmd: string, args: string[], timeoutMs = 15_000): Promise<CommandOutput> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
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

function resolveManager(platform: NodeJS.Platform): ServiceManager {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'win32') return 'windows';
  return 'systemd';
}

function resolveServiceContext(options: ServiceOptions = {}) {
  const deps = options.deps ?? {};
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const manager = resolveManager(platform);
  const homeDir = deps.homeDir ?? os.homedir();
  const xdgConfigHome =
    deps.xdgConfigHome ??
    (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : path.join(homeDir, '.config'));

  const port = options.port ?? parseInt(env.BOND_APP_PORT || '6969', 10);
  const host = options.host ?? env.BOND_APP_HOST ?? '127.0.0.1';
  const dataDir = path.resolve(options.dataDir ?? env.BOND_APP_DATA_DIR ?? path.join(homeDir, '.bond-app'));
  const runnerImage = options.runnerImage ?? (env.RUNNER_IMAGE || undefined);
  const nodePath = deps.nodePath ?? process.execPath;
  const servicePath = servicePathFor(env.PATH, nodePath, homeDir, platform);
  const binPath = path.resolve(deps.binPath ?? stableBinPath(path.join(repoRoot, 'bin', 'bond-orchestrator.js'), deps.npmGlobalRoot));
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const uid = deps.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501);

  const rawName = options.serviceName?.trim();
  const serviceName =
    manager === 'launchd'
      ? rawName || DEFAULT_LAUNCHD_LABEL
      : (rawName || DEFAULT_SYSTEMD_UNIT).replace(/\.service$/, '');

  const unitPath =
    manager === 'systemd'
      ? path.join(xdgConfigHome, 'systemd', 'user', `${serviceName}.service`)
      : manager === 'launchd'
        ? path.join(homeDir, 'Library', 'LaunchAgents', `${serviceName}.plist`)
        : null;

  // The service of the `bond-app` era, only when the default name is in use: a custom --name
  // never had a legacy twin.
  const legacyName = rawName ? null : manager === 'launchd' ? LEGACY_LAUNCHD_LABEL : LEGACY_SYSTEMD_UNIT;
  const legacyUnitPath =
    !legacyName || manager === 'windows'
      ? null
      : manager === 'systemd'
        ? path.join(xdgConfigHome, 'systemd', 'user', `${legacyName}.service`)
        : path.join(homeDir, 'Library', 'LaunchAgents', `${legacyName}.plist`);

  return {
    manager,
    platform,
    homeDir,
    xdgConfigHome,
    port,
    host,
    dataDir,
    runnerImage,
    nodePath,
    servicePath,
    binPath,
    runCommand,
    uid,
    serviceName,
    unitPath,
    legacyName,
    legacyUnitPath,
  };
}

/** Is the `bond-app` service of older versions still there (unit/plist file, or Windows task)? */
async function legacyInstalled(ctx: ServiceCtx): Promise<boolean> {
  if (!ctx.legacyName) return false;
  if (ctx.manager === 'windows') {
    return (await queryWindowsTask({ taskName: ctx.legacyName, runCommand: ctx.runCommand })).installed;
  }
  return Boolean(ctx.legacyUnitPath && fs.existsSync(ctx.legacyUnitPath));
}

/**
 * Stop and remove the `bond-app` service older versions installed (same port, same data dir):
 * otherwise it would keep the port and start the old CLI at login. Returns what it did, or null.
 */
async function removeLegacyService(ctx: ServiceCtx): Promise<string | null> {
  if (!ctx.legacyName || !(await legacyInstalled(ctx))) return null;
  if (ctx.manager === 'windows') {
    const task = { taskName: ctx.legacyName, runCommand: ctx.runCommand };
    await stopWindowsTask(task);
    const res = await uninstallWindowsTask(task);
    return res.ok ? `removed legacy task '${ctx.legacyName}'` : `could not remove legacy task '${ctx.legacyName}': ${res.detail}`;
  }
  if (ctx.manager === 'systemd') {
    await ctx.runCommand('systemctl', ['--user', 'disable', '--now', `${ctx.legacyName}.service`], 15_000);
    fs.rmSync(ctx.legacyUnitPath!, { force: true });
    await ctx.runCommand('systemctl', ['--user', 'daemon-reload'], 10_000);
  } else {
    await ctx.runCommand('launchctl', ['bootout', `gui/${ctx.uid}`, ctx.legacyUnitPath!], 15_000);
    fs.rmSync(ctx.legacyUnitPath!, { force: true });
  }
  return `removed legacy ${ctx.legacyUnitPath}`;
}

function quoteSystemdArg(value: string): string {
  if (/[\s"'\\$`]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

function quoteSystemdEnv(key: string, value: string): string {
  if (/[\s"'\\]/.test(value)) {
    return `"${key}=${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return `${key}=${value}`;
}

export function renderSystemdUnit(params: {
  nodePath: string;
  binPath: string;
  port: number;
  host?: string;
  dataDir: string;
  runnerImage?: string;
  /** PATH for the service (launchd and systemd start it with a minimal one). */
  servicePath?: string;
}): string {
  const execParts = [
    quoteSystemdArg(params.nodePath),
    quoteSystemdArg(params.binPath),
    'start',
    '--as-service',
    '--port',
    String(params.port),
    '--data-dir',
    quoteSystemdArg(params.dataDir),
  ];
  if (params.host && params.host !== '127.0.0.1') {
    execParts.push('--host', quoteSystemdArg(params.host));
  }

  const envLines = [`Environment=${quoteSystemdEnv('BOND_APP_DATA_DIR', params.dataDir)}`];
  if (params.servicePath) envLines.push(`Environment=${quoteSystemdEnv('PATH', params.servicePath)}`);
  if (params.runnerImage) {
    envLines.push(`Environment=${quoteSystemdEnv('RUNNER_IMAGE', params.runnerImage)}`);
  }

  const logPath = path.join(params.dataDir, 'orchestrator.log');

  return [
    '[Unit]',
    'Description=bond-orchestrator (Bond orchestrator)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execParts.join(' ')}`,
    'Restart=on-failure',
    'RestartSec=3',
    ...envLines,
    `StandardOutput=append:${quoteSystemdArg(logPath)}`,
    `StandardError=append:${quoteSystemdArg(logPath)}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchdPlist(params: {
  label: string;
  nodePath: string;
  binPath: string;
  port: number;
  host?: string;
  dataDir: string;
  runnerImage?: string;
  /** PATH for the service: launchd starts it with /usr/bin:/bin:/usr/sbin:/sbin only. */
  servicePath?: string;
}): string {
  const args = [
    params.nodePath,
    params.binPath,
    'start',
    '--as-service',
    '--port',
    String(params.port),
    '--data-dir',
    params.dataDir,
  ];
  if (params.host && params.host !== '127.0.0.1') {
    args.push('--host', params.host);
  }

  const envEntries = [`    <key>BOND_APP_DATA_DIR</key>`, `    <string>${escapeXml(params.dataDir)}</string>`];
  if (params.servicePath) envEntries.push(`    <key>PATH</key>`, `    <string>${escapeXml(params.servicePath)}</string>`);
  if (params.runnerImage) {
    envEntries.push(`    <key>RUNNER_IMAGE</key>`, `    <string>${escapeXml(params.runnerImage)}</string>`);
  }

  const logPath = path.join(params.dataDir, 'orchestrator.log');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(params.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => `    <string>${escapeXml(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envEntries,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

async function checkSystemdAvailable(
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>
): Promise<{ available: boolean; reason?: string }> {
  const res = await runCommand('systemctl', ['--user', 'show-environment'], 5_000);
  if (res.ok) return { available: true };
  const reason = (res.stderr || res.error || 'systemctl --user unavailable').trim();
  return { available: false, reason };
}

export async function getServiceStatus(options: ServiceOptions = {}): Promise<ServiceStatusResult> {
  const ctx = resolveServiceContext(options);
  const status = await currentStatus(ctx);
  const target = status.installed ? readServiceTarget(ctx.unitPath) : null;
  const withTarget = target ? { ...status, target } : status;
  return (await legacyInstalled(ctx)) ? { ...withTarget, legacy: true } : withTarget;
}

async function currentStatus(ctx: ServiceCtx): Promise<ServiceStatusResult> {

  if (ctx.manager === 'windows') {
    return windowsStatus(ctx);
  }

  if (ctx.manager === 'systemd') {
    const unitFile = `${ctx.serviceName}.service`;
    const installed = Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath));
    const avail = await checkSystemdAvailable(ctx.runCommand);
    if (!avail.available) {
      return {
        ok: true,
        manager: 'systemd',
        supported: true,
        available: false,
        installed,
        active: false,
        enabled: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemd --user is not available (${avail.reason}); use 'bond-orchestrator start' in the foreground`,
      };
    }

    const activeRes = await ctx.runCommand('systemctl', ['--user', 'is-active', unitFile], 5_000);
    const active = activeRes.ok && activeRes.stdout.trim() === 'active';
    const enabledRes = await ctx.runCommand('systemctl', ['--user', 'is-enabled', unitFile], 5_000);
    const enabled = enabledRes.ok && enabledRes.stdout.trim() === 'enabled';

    let detail = 'not installed';
    if (installed && active) {
      detail = `installed and active (${unitFile})`;
    } else if (installed) {
      detail = `installed but not active (${activeRes.stdout.trim() || 'inactive'})`;
    } else if (active) {
      detail = `active (${unitFile})`;
    }

    return {
      ok: true,
      manager: 'systemd',
      supported: true,
      available: true,
      installed,
      active,
      enabled,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail,
    };
  }

  // launchd (macOS)
  const installed = Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath));
  const domainTarget = `gui/${ctx.uid}/${ctx.serviceName}`;
  const printRes = await ctx.runCommand('launchctl', ['print', domainTarget], 5_000);
  const active = printRes.ok;

  let detail = 'not installed';
  if (installed && active) {
    detail = `installed and active (${ctx.serviceName})`;
  } else if (installed) {
    detail = `installed but not active (${ctx.serviceName})`;
  } else if (active) {
    detail = `active (${ctx.serviceName})`;
  }

  return {
    ok: true,
    manager: 'launchd',
    supported: true,
    available: true,
    installed,
    active,
    enabled: installed,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail,
  };
}

export async function installService(options: ServiceOptions = {}): Promise<ServiceActionResult> {
  const ctx = resolveServiceContext(options);
  // Same port and data dir: the old `bond-app` service goes before the new one starts.
  const legacy = await removeLegacyService(ctx);
  const res = await installCurrent(ctx);
  return legacy ? { ...res, detail: `${res.detail}; ${legacy}` } : res;
}

async function installCurrent(ctx: ServiceCtx): Promise<ServiceActionResult> {

  if (ctx.manager === 'windows') {
    return windowsAction('install', ctx);
  }

  if (ctx.manager === 'systemd') {
    const avail = await checkSystemdAvailable(ctx.runCommand);
    if (!avail.available) {
      return {
        ok: false,
        action: 'install',
        manager: 'systemd',
        supported: true,
        available: false,
        installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemd --user is not available (${avail.reason}); running in foreground via 'bond-orchestrator start'`,
      };
    }

    fs.mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(ctx.unitPath!), { recursive: true });

    const unitContent = renderSystemdUnit({
      nodePath: ctx.nodePath,
      binPath: ctx.binPath,
      port: ctx.port,
      host: ctx.host,
      dataDir: ctx.dataDir,
      runnerImage: ctx.runnerImage,
      servicePath: ctx.servicePath,
    });
    fs.writeFileSync(ctx.unitPath!, unitContent, { encoding: 'utf8', mode: 0o644 });

    const reloadRes = await ctx.runCommand('systemctl', ['--user', 'daemon-reload'], 10_000);
    if (!reloadRes.ok) {
      return {
        ok: false,
        action: 'install',
        manager: 'systemd',
        supported: true,
        available: true,
        installed: true,
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemctl --user daemon-reload failed: ${(reloadRes.stderr || reloadRes.error || '').trim()}`,
      };
    }

    const unitFile = `${ctx.serviceName}.service`;
    const enableRes = await ctx.runCommand('systemctl', ['--user', 'enable', '--now', unitFile], 15_000);
    if (!enableRes.ok) {
      return {
        ok: false,
        action: 'install',
        manager: 'systemd',
        supported: true,
        available: true,
        installed: true,
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemctl --user enable --now ${unitFile} failed: ${(enableRes.stderr || enableRes.error || '').trim()}`,
      };
    }

    return {
      ok: true,
      action: 'install',
      manager: 'systemd',
      supported: true,
      available: true,
      installed: true,
      active: true,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: `installed and started ${ctx.unitPath}`,
    };
  }

  // launchd (macOS)
  fs.mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(ctx.unitPath!), { recursive: true });

  const plistContent = renderLaunchdPlist({
    label: ctx.serviceName,
    nodePath: ctx.nodePath,
    binPath: ctx.binPath,
    port: ctx.port,
    host: ctx.host,
    dataDir: ctx.dataDir,
    runnerImage: ctx.runnerImage,
    servicePath: ctx.servicePath,
  });
  fs.writeFileSync(ctx.unitPath!, plistContent, { encoding: 'utf8', mode: 0o644 });

  const domain = `gui/${ctx.uid}`;
  await ctx.runCommand('launchctl', ['bootout', domain, ctx.unitPath!], 10_000);

  const bootRes = await ctx.runCommand('launchctl', ['bootstrap', domain, ctx.unitPath!], 15_000);
  if (!bootRes.ok) {
    return {
      ok: false,
      action: 'install',
      manager: 'launchd',
      supported: true,
      available: true,
      installed: true,
      active: false,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: `launchctl bootstrap ${domain} failed: ${(bootRes.stderr || bootRes.error || '').trim()}`,
    };
  }

  return {
    ok: true,
    action: 'install',
    manager: 'launchd',
    supported: true,
    available: true,
    installed: true,
    active: true,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail: `installed and started ${ctx.unitPath}`,
  };
}

export async function startService(options: ServiceOptions = {}): Promise<ServiceActionResult> {
  const ctx = resolveServiceContext(options);

  if (ctx.manager === 'windows') {
    return windowsAction('start', ctx);
  }

  if (ctx.manager === 'systemd') {
    const avail = await checkSystemdAvailable(ctx.runCommand);
    if (!avail.available) {
      return {
        ok: false,
        action: 'start',
        manager: 'systemd',
        supported: true,
        available: false,
        installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemd --user is not available (${avail.reason})`,
      };
    }
    const unitFile = `${ctx.serviceName}.service`;
    const res = await ctx.runCommand('systemctl', ['--user', 'start', unitFile], 15_000);
    return {
      ok: res.ok,
      action: 'start',
      manager: 'systemd',
      supported: true,
      available: true,
      installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
      active: res.ok,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: res.ok ? `started ${unitFile}` : `systemctl --user start ${unitFile} failed: ${(res.stderr || res.error || '').trim()}`,
    };
  }

  // launchd
  const domain = `gui/${ctx.uid}`;
  const target = `${domain}/${ctx.serviceName}`;
  const kickRes = await ctx.runCommand('launchctl', ['kickstart', '-k', target], 15_000);
  if (kickRes.ok) {
    return {
      ok: true,
      action: 'start',
      manager: 'launchd',
      supported: true,
      available: true,
      installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
      active: true,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: `started ${ctx.serviceName}`,
    };
  }
  if (ctx.unitPath && fs.existsSync(ctx.unitPath)) {
    const bootRes = await ctx.runCommand('launchctl', ['bootstrap', domain, ctx.unitPath], 15_000);
    return {
      ok: bootRes.ok,
      action: 'start',
      manager: 'launchd',
      supported: true,
      available: true,
      installed: true,
      active: bootRes.ok,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: bootRes.ok
        ? `started ${ctx.serviceName}`
        : `launchctl bootstrap ${domain} failed: ${(bootRes.stderr || bootRes.error || '').trim()}`,
    };
  }
  return {
    ok: false,
    action: 'start',
    manager: 'launchd',
    supported: true,
    available: true,
    installed: false,
    active: false,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail: `service ${ctx.serviceName} is not installed (run 'bond-orchestrator service install')`,
  };
}

export async function stopService(options: ServiceOptions = {}): Promise<ServiceActionResult> {
  const ctx = resolveServiceContext(options);

  if (ctx.manager === 'windows') {
    return windowsAction('stop', ctx);
  }

  if (ctx.manager === 'systemd') {
    const avail = await checkSystemdAvailable(ctx.runCommand);
    if (!avail.available) {
      return {
        ok: false,
        action: 'stop',
        manager: 'systemd',
        supported: true,
        available: false,
        installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemd --user is not available (${avail.reason})`,
      };
    }
    const unitFile = `${ctx.serviceName}.service`;
    const res = await ctx.runCommand('systemctl', ['--user', 'stop', unitFile], 15_000);
    return {
      ok: res.ok,
      action: 'stop',
      manager: 'systemd',
      supported: true,
      available: true,
      installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
      active: !res.ok,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: res.ok ? `stopped ${unitFile}` : `systemctl --user stop ${unitFile} failed: ${(res.stderr || res.error || '').trim()}`,
    };
  }

  // launchd
  const domain = `gui/${ctx.uid}`;
  const res = await ctx.runCommand('launchctl', ['bootout', domain, ctx.unitPath!], 15_000);
  return {
    ok: res.ok,
    action: 'stop',
    manager: 'launchd',
    supported: true,
    available: true,
    installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
    active: !res.ok,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail: res.ok ? `stopped ${ctx.serviceName}` : `launchctl bootout ${domain} failed: ${(res.stderr || res.error || '').trim()}`,
  };
}

export async function restartService(options: ServiceOptions = {}): Promise<ServiceActionResult> {
  const ctx = resolveServiceContext(options);

  if (ctx.manager === 'windows') {
    return windowsAction('restart', ctx);
  }

  if (ctx.manager === 'systemd') {
    const avail = await checkSystemdAvailable(ctx.runCommand);
    if (!avail.available) {
      return {
        ok: false,
        action: 'restart',
        manager: 'systemd',
        supported: true,
        available: false,
        installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
        active: false,
        unitPath: ctx.unitPath,
        serviceName: ctx.serviceName,
        detail: `systemd --user is not available (${avail.reason})`,
      };
    }
    const unitFile = `${ctx.serviceName}.service`;
    const res = await ctx.runCommand('systemctl', ['--user', 'restart', unitFile], 15_000);
    return {
      ok: res.ok,
      action: 'restart',
      manager: 'systemd',
      supported: true,
      available: true,
      installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
      active: res.ok,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: res.ok ? `restarted ${unitFile}` : `systemctl --user restart ${unitFile} failed: ${(res.stderr || res.error || '').trim()}`,
    };
  }

  // launchd
  const domain = `gui/${ctx.uid}`;
  const target = `${domain}/${ctx.serviceName}`;
  const kickRes = await ctx.runCommand('launchctl', ['kickstart', '-k', target], 15_000);
  if (kickRes.ok) {
    return {
      ok: true,
      action: 'restart',
      manager: 'launchd',
      supported: true,
      available: true,
      installed: Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath)),
      active: true,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: `restarted ${ctx.serviceName}`,
    };
  }
  if (ctx.unitPath && fs.existsSync(ctx.unitPath)) {
    const bootRes = await ctx.runCommand('launchctl', ['bootstrap', domain, ctx.unitPath], 15_000);
    return {
      ok: bootRes.ok,
      action: 'restart',
      manager: 'launchd',
      supported: true,
      available: true,
      installed: true,
      active: bootRes.ok,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: bootRes.ok
        ? `restarted ${ctx.serviceName}`
        : `launchctl bootstrap ${domain} failed: ${(bootRes.stderr || bootRes.error || '').trim()}`,
    };
  }
  return {
    ok: false,
    action: 'restart',
    manager: 'launchd',
    supported: true,
    available: true,
    installed: false,
    active: false,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail: `service ${ctx.serviceName} is not installed (run 'bond-orchestrator service install')`,
  };
}

export async function uninstallService(options: ServiceOptions = {}): Promise<ServiceActionResult> {
  const ctx = resolveServiceContext(options);
  const legacy = await removeLegacyService(ctx);
  const res = await uninstallCurrent(ctx);
  return legacy ? { ...res, detail: `${res.detail}; ${legacy}` } : res;
}

async function uninstallCurrent(ctx: ServiceCtx): Promise<ServiceActionResult> {

  if (ctx.manager === 'windows') {
    return windowsAction('uninstall', ctx);
  }

  if (ctx.manager === 'systemd') {
    const avail = await checkSystemdAvailable(ctx.runCommand);
    const unitFile = `${ctx.serviceName}.service`;
    if (avail.available) {
      await ctx.runCommand('systemctl', ['--user', 'disable', '--now', unitFile], 15_000);
    }
    const existed = Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath));
    if (ctx.unitPath && existed) {
      fs.rmSync(ctx.unitPath, { force: true });
    }
    if (avail.available) {
      await ctx.runCommand('systemctl', ['--user', 'daemon-reload'], 10_000);
    }
    return {
      ok: true,
      action: 'uninstall',
      manager: 'systemd',
      supported: true,
      available: avail.available,
      installed: false,
      active: false,
      unitPath: ctx.unitPath,
      serviceName: ctx.serviceName,
      detail: existed ? `uninstalled ${ctx.unitPath}` : `${unitFile} was not installed`,
    };
  }

  // launchd
  const domain = `gui/${ctx.uid}`;
  const existed = Boolean(ctx.unitPath && fs.existsSync(ctx.unitPath));
  if (ctx.unitPath) {
    await ctx.runCommand('launchctl', ['bootout', domain, ctx.unitPath], 15_000);
    if (existed) {
      fs.rmSync(ctx.unitPath, { force: true });
    }
  }
  return {
    ok: true,
    action: 'uninstall',
    manager: 'launchd',
    supported: true,
    available: true,
    installed: false,
    active: false,
    unitPath: ctx.unitPath,
    serviceName: ctx.serviceName,
    detail: existed ? `uninstalled ${ctx.unitPath}` : `${ctx.serviceName} was not installed`,
  };
}

// --- Windows (instalador P5): a scheduled task at logon (schtasks), via service-windows.ts. ---

type ServiceCtx = ReturnType<typeof resolveServiceContext>;

async function windowsStatus(ctx: ServiceCtx): Promise<ServiceStatusResult> {
  const q = await queryWindowsTask({ taskName: ctx.serviceName, runCommand: ctx.runCommand });
  return {
    ok: true,
    manager: 'windows',
    supported: true,
    available: true,
    installed: q.installed,
    active: q.running,
    enabled: q.installed,
    unitPath: null,
    serviceName: ctx.serviceName,
    detail: q.installed ? `scheduled task '${ctx.serviceName}' (${q.state ?? 'unknown'})` : `scheduled task '${ctx.serviceName}' not installed`,
  };
}

async function windowsAction(action: ServiceAction, ctx: ServiceCtx): Promise<ServiceActionResult> {
  const task = { taskName: ctx.serviceName, runCommand: ctx.runCommand };
  let ok = true;
  const details: string[] = [];
  const step = (r: { ok: boolean; detail: string }) => { ok = ok && r.ok; details.push(r.detail); };
  if (action === 'install') {
    step(await installWindowsTask({ ...task, nodePath: ctx.nodePath, binPath: ctx.binPath, dataDir: ctx.dataDir, port: ctx.port, host: ctx.host }));
    if (ok) step(await startWindowsTask(task));
  } else if (action === 'start') {
    step(await startWindowsTask(task));
  } else if (action === 'stop') {
    step(await stopWindowsTask(task));
  } else if (action === 'restart') {
    const stopped = await stopWindowsTask(task);
    details.push(stopped.detail);
    step(await startWindowsTask(task));
  } else if (action === 'uninstall') {
    const stopped = await stopWindowsTask(task);
    details.push(stopped.detail);
    step(await uninstallWindowsTask(task));
  }
  const q = await queryWindowsTask(task);
  return {
    ok,
    action,
    manager: 'windows',
    supported: true,
    available: true,
    installed: q.installed,
    active: q.running,
    unitPath: null,
    serviceName: ctx.serviceName,
    detail: details.join('; '),
  };
}

/**
 * The PATH the orchestrator service runs with. launchd (and systemd --user) start it with a
 * minimal PATH, without the folders where docker (OrbStack, Docker Desktop), hc, bond and
 * Bond live: the orchestrator could not find them and did not start. The service keeps
 * the PATH of whoever installs it, plus node's folder and the usual install folders.
 */
export function servicePathFor(current: string | undefined, nodePath: string, homeDir: string, platform: NodeJS.Platform): string | undefined {
  if (platform === 'win32') return undefined;
  const extra = [
    path.dirname(nodePath),
    path.join(homeDir, '.local', 'bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin', path.join(homeDir, '.orbstack', 'bin'), '/Applications/Docker.app/Contents/Resources/bin'] : []),
    '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...String(current ?? '').split(':'), ...extra]) {
    if (!dir || !path.isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(':');
}
