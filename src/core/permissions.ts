import fs from 'node:fs';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface AclCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export type AsyncAclRunner = (cmd: string, args: string[], timeoutMs?: number) => Promise<AclCommandResult>;
export type SyncAclRunner = (cmd: string, args: string[]) => AclCommandResult;

export interface RestrictOptions {
  platform?: NodeJS.Platform;
  username?: string;
  runCommand?: AsyncAclRunner;
  runSync?: SyncAclRunner;
}

export function currentWindowsUsername(override?: string): string {
  if (override) return override;
  if (process.env.USERNAME) return process.env.USERNAME;
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

/**
 * Build arguments for `icacls` to restrict a file or directory to the current user only:
 * `icacls <path> /inheritance:r /grant:r "<user>:F"`
 */
export function buildIcaclsGrantArgs(targetPath: string, username: string): string[] {
  return [targetPath, '/inheritance:r', '/grant:r', `${username}:F`];
}

function defaultSyncRunner(cmd: string, args: string[]): AclCommandResult {
  try {
    const stdout = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    return { ok: true, stdout: stdout || '', stderr: '' };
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

async function defaultAsyncRunner(cmd: string, args: string[], timeoutMs = 10_000): Promise<AclCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: 'utf8', timeout: timeoutMs });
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

/**
 * Restrict permissions on `targetPath`:
 * - Linux/macOS: `chmodSync(targetPath, mode)` (e.g. `0o600` or `0o700`)
 * - Windows: `icacls <targetPath> /inheritance:r /grant:r "<username>:F"`
 */
export function restrictPathSync(targetPath: string, mode: 0o600 | 0o700, opts: RestrictOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    fs.chmodSync(targetPath, mode);
    return;
  }
  const username = currentWindowsUsername(opts.username);
  if (!username) return;
  const runSync = opts.runSync ?? defaultSyncRunner;
  runSync('icacls', buildIcaclsGrantArgs(targetPath, username));
}

/**
 * Async version of `restrictPathSync`, supporting injectable async `runCommand`.
 */
export async function restrictPath(targetPath: string, mode: 0o600 | 0o700, opts: RestrictOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') {
    fs.chmodSync(targetPath, mode);
    return;
  }
  const username = currentWindowsUsername(opts.username);
  if (!username) return;
  const runCommand = opts.runCommand ?? defaultAsyncRunner;
  await runCommand('icacls', buildIcaclsGrantArgs(targetPath, username));
}

/**
 * Parse `icacls <path>` output and verify that only `username` has ACL entries.
 *
 * Typical `icacls` output:
 * ```
 * C:\Users\jose\.bond-app\token DESKTOP\jose:(F)
 *                               BUILTIN\Users:(R)
 * Successfully processed 1 files; Failed processing 0 files
 * ```
 */
export function checkIcaclsOutput(stdout: string, username: string): { ok: boolean; principals: string[] } {
  const principals: string[] = [];
  const lines = stdout.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Skip summary lines (English / Spanish / other locales typically have digits + semicolon)
    if (/^(Successfully processed|Se procesaron)/i.test(trimmed)) continue;

    // Match `<principal>:(<perms>)` at the end of the line
    const match = /([^\s]+):\([^)]+\)\s*$/.exec(trimmed);
    if (match) {
      principals.push(match[1]);
    }
  }

  if (principals.length === 0) {
    return { ok: false, principals };
  }

  const targetLower = username.toLowerCase();
  const onlyCurrentUser = principals.every((p) => {
    const lower = p.toLowerCase();
    return lower === targetLower || lower.endsWith(`\\${targetLower}`);
  });

  return { ok: onlyCurrentUser, principals };
}
