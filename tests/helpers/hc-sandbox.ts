import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Point every `hc` this process runs (the orchestrator's HcClient included) at a throwaway
 * herdr-core session, so tests never see or change the user's core, machines or terminals
 * (`hc --skill`: "Tests need their own HC_SESSION and scratch XDG paths").
 *
 * The root lives directly under /tmp: hc's socket path must fit in 107 bytes.
 * cleanup() stops only this session's core (started by these tests) and removes the root.
 */
export interface HcSandbox {
  root: string;
  hc(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
  /**
   * P4 (M-1): restart this sandbox's core. `forgetMachines` also drops the core's saved
   * state, so it comes back without the machines it had, as the user's core did after a
   * herdr-app update (P3 manual test). Only ever the sandbox session started here.
   */
  restartCore(opts?: { forgetMachines?: boolean }): Promise<void>;
  cleanup(): Promise<void>;
}

export function useHcSandbox(): HcSandbox {
  const root = fs.mkdtempSync('/tmp/bhc-');
  const dirs = { r: 'XDG_RUNTIME_DIR', s: 'XDG_STATE_HOME', c: 'XDG_CONFIG_HOME', d: 'XDG_DATA_HOME' } as const;
  for (const [sub, envName] of Object.entries(dirs)) {
    const dir = path.join(root, sub);
    fs.mkdirSync(dir, { mode: 0o700 });
    process.env[envName] = dir;
  }
  const sessionId = 'bondtest-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  process.env.HC_SESSION = sessionId;
  delete process.env.HC_TERMINAL_ID;

  const hc = async (args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync('hc', args, { env: process.env, timeout: 60_000 });
      return { stdout, stderr, code: 0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return { stdout: e.stdout || '', stderr: e.stderr || '', code: typeof e.code === 'number' ? e.code : 1 };
    }
  };

  return {
    root,
    hc,
    async restartCore(opts = {}) {
      const stop = await hc(['server', 'stop', '--json']);
      if (stop.code !== 0) throw new Error(`hc server stop failed: ${stop.stderr}`);
      if (opts.forgetMachines) {
        fs.rmSync(path.join(root, 's', 'herdr-core', process.env.HC_SESSION || 'bondtest'), { recursive: true, force: true });
      }
      const start = await hc(['server', 'start', '--json']);
      if (start.code !== 0) throw new Error(`hc server start failed: ${start.stderr}`);
    },
    async cleanup() {
      try {
        await hc(['server', 'stop', '--json']);
      } catch {
        // ignore
      }
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
      process.env.XDG_RUNTIME_DIR = '/tmp/nonexistent-hc-dir';
      process.env.HC_SESSION = 'bondtest-cleaned';
    },
  };
}

/** Names of the machines in the sandbox session (`hc machine ls`). */
export async function sandboxMachines(sandbox: HcSandbox): Promise<string[]> {
  const res = await sandbox.hc(['machine', 'ls', '--json']);
  if (res.code !== 0) throw new Error(`hc machine ls failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout) as { machines?: Array<{ name: string }> };
  return (parsed.machines ?? []).map((m) => m.name);
}
