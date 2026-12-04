import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import type { CommandOutput } from './doctor.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_WINDOWS_TASK_NAME = 'bond-orchestrator';

export type WindowsServiceRunner = (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;

export interface WindowsServiceOptions {
  taskName?: string;
  nodePath?: string;
  binPath?: string;
  dataDir?: string;
  port?: number;
  host?: string;
  runCommand?: WindowsServiceRunner;
}

export interface WindowsTaskStatus {
  installed: boolean;
  running: boolean;
  taskName: string;
  state?: string;
  raw?: string;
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

function winQuote(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Build the `/TR` command string for `schtasks /Create` using `node` and the
 * absolute path to `bin/bond-orchestrator.js`.
 */
export function buildTaskCommand(opts: WindowsServiceOptions = {}): string {
  const nodePath = opts.nodePath ?? process.execPath;
  const binPath = path.resolve(opts.binPath ?? path.join(repoRoot, 'bin', 'bond-orchestrator.js'));
  const parts = [winQuote(nodePath), winQuote(binPath), 'start', '--as-service'];
  if (opts.port !== undefined) {
    parts.push('--port', String(opts.port));
  }
  if (opts.host) {
    parts.push('--host', winQuote(opts.host));
  }
  if (opts.dataDir) {
    parts.push('--data-dir', winQuote(path.resolve(opts.dataDir)));
  }
  return parts.join(' ');
}

export function buildCreateArgs(opts: WindowsServiceOptions = {}): string[] {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  return ['/Create', '/SC', 'ONLOGON', '/TN', taskName, '/TR', buildTaskCommand(opts), '/F'];
}

export function buildDeleteArgs(taskName: string = DEFAULT_WINDOWS_TASK_NAME): string[] {
  return ['/Delete', '/TN', taskName, '/F'];
}

export function buildQueryArgs(taskName: string = DEFAULT_WINDOWS_TASK_NAME): string[] {
  return ['/Query', '/TN', taskName, '/FO', 'LIST', '/V'];
}

export function buildRunArgs(taskName: string = DEFAULT_WINDOWS_TASK_NAME): string[] {
  return ['/Run', '/TN', taskName];
}

export function buildEndArgs(taskName: string = DEFAULT_WINDOWS_TASK_NAME): string[] {
  return ['/End', '/TN', taskName];
}

/**
 * Parse `schtasks /Query /TN <name> /FO LIST /V` output.
 */
export function parseSchtasksQuery(stdout: string): { installed: boolean; running: boolean; state?: string } {
  const statusMatch = /^(?:Status|Estado)\s*:\s*(.+)$/im.exec(stdout);
  const state = statusMatch ? statusMatch[1].trim() : undefined;
  const lower = (state ?? '').toLowerCase();
  const running = lower === 'running' || lower.includes('ejecuci');
  return { installed: true, running, state };
}

export async function installWindowsTask(
  opts: WindowsServiceOptions = {}
): Promise<{ ok: boolean; taskName: string; command: string; detail: string }> {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const command = buildTaskCommand(opts);
  const res = await runCommand('schtasks', buildCreateArgs(opts));
  return {
    ok: res.ok,
    taskName,
    command,
    detail: res.ok
      ? `scheduled task '${taskName}' created (ONLOGON)`
      : res.stderr.trim() || res.error || 'schtasks /Create failed',
  };
}

export async function uninstallWindowsTask(
  opts: Pick<WindowsServiceOptions, 'taskName' | 'runCommand'> = {}
): Promise<{ ok: boolean; taskName: string; detail: string }> {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const res = await runCommand('schtasks', buildDeleteArgs(taskName));
  return {
    ok: res.ok,
    taskName,
    detail: res.ok
      ? `scheduled task '${taskName}' deleted`
      : res.stderr.trim() || res.error || 'schtasks /Delete failed',
  };
}

export async function queryWindowsTask(
  opts: Pick<WindowsServiceOptions, 'taskName' | 'runCommand'> = {}
): Promise<WindowsTaskStatus> {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const res = await runCommand('schtasks', buildQueryArgs(taskName));
  if (!res.ok) {
    return { installed: false, running: false, taskName, raw: res.stderr || res.error };
  }
  const parsed = parseSchtasksQuery(res.stdout);
  return {
    ...parsed,
    taskName,
    raw: res.stdout,
  };
}

export async function startWindowsTask(
  opts: Pick<WindowsServiceOptions, 'taskName' | 'runCommand'> = {}
): Promise<{ ok: boolean; taskName: string; detail: string }> {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const res = await runCommand('schtasks', buildRunArgs(taskName));
  return {
    ok: res.ok,
    taskName,
    detail: res.ok ? `scheduled task '${taskName}' started` : res.stderr.trim() || res.error || 'schtasks /Run failed',
  };
}

export async function stopWindowsTask(
  opts: Pick<WindowsServiceOptions, 'taskName' | 'runCommand'> = {}
): Promise<{ ok: boolean; taskName: string; detail: string }> {
  const taskName = opts.taskName ?? DEFAULT_WINDOWS_TASK_NAME;
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const res = await runCommand('schtasks', buildEndArgs(taskName));
  return {
    ok: res.ok,
    taskName,
    detail: res.ok ? `scheduled task '${taskName}' stopped` : res.stderr.trim() || res.error || 'schtasks /End failed',
  };
}
