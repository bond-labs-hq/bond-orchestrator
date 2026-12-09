/**
 * Where a run happens (decision 2026-12-09, plan bond-ticket-sin-contenedor): its container,
 * reached by `docker exec` as always, or this computer («Sin contenedor»), in the run's own
 * folder (~/.bond-app/runs/<run>) with the person's HOME and logins.
 *
 * The code that works the same in both (the `bond-app` channel, delivery, the agent's start)
 * goes through a RunPlace: the same three calls as the docker client, without the container
 * name, and the run's paths. For a container the calls and paths are exactly the old ones.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DockerClient, ExecStreamHandle } from '../runner/docker-client.ts';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunPaths {
  /** The single repo's clone. */
  repo: string;
  /** Where the `bond-app` channel lives (pr.env, pr.fifo, pr-<id>.json). */
  chan: string;
  /** The delivery bundle of a single-repo run. */
  bundle: string;
  /** The task file of a multi-line pi prompt. */
  task: string;
}

export interface RunPlace {
  kind: 'container' | 'host';
  paths: RunPaths;
  exec(argv: string[], user?: string, timeoutMs?: number): Promise<ExecResult>;
  injectStdin(argv: string[], input: string, user?: string, timeoutMs?: number): Promise<ExecResult>;
  /** A long-lived process whose stdout is read (the channel's FIFO reader); null when unsupported. */
  execStream(argv: string[], user?: string): ExecStreamHandle | null;
}

export const CONTAINER_PATHS: RunPaths = {
  repo: '/workspace/repo',
  chan: '/var/run/bond-app',
  bundle: '/tmp/bond-delivery.bundle',
  task: '/home/runner/.bond-task.md',
};

export function containerPlace(docker: DockerClient, containerName: string): RunPlace {
  return {
    kind: 'container',
    paths: CONTAINER_PATHS,
    exec: (argv, user, timeoutMs) => docker.exec(containerName, argv, user, timeoutMs),
    injectStdin: (argv, input, user, timeoutMs) => docker.injectStdin(containerName, argv, input, user, timeoutMs),
    execStream: (argv, user) =>
      typeof docker.execStream === 'function' ? docker.execStream(containerName, argv, user) : null,
  };
}

/** The folder of a run without a container and what Bond keeps in it. */
export interface HostRunLayout {
  root: string;
  repo: string;
  /** Bond's own files for the run (never the agents' work). */
  bond: string;
  bin: string;
  lib: string;
  chan: string;
  tmp: string;
  via: string;
  task: string;
  /** git credential helper and its per-host token files (0600). */
  credHelper: string;
  credDir: string;
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function hostRunLayout(dataDir: string, runId: string): HostRunLayout {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id '${runId}'`);
  const root = path.join(dataDir, 'runs', runId);
  const bond = path.join(root, '.bond-app');
  return {
    root,
    repo: path.join(root, 'repo'),
    bond,
    bin: path.join(bond, 'bin'),
    lib: path.join(bond, 'lib'),
    chan: path.join(bond, 'run'),
    tmp: path.join(bond, 'tmp'),
    via: path.join(bond, 'via.sh'),
    task: path.join(bond, 'task.md'),
    credHelper: path.join(bond, 'git-credential'),
    credDir: path.join(bond, 'git-credentials.d'),
  };
}

/** Create the run's folder and Bond's private folders in it, 0700. */
export function prepareHostRunDir(layout: HostRunLayout): void {
  for (const dir of [layout.root, layout.bond, layout.bin, layout.lib, layout.chan, layout.tmp, layout.credDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

/** Remove the run's folder (its clone and Bond's files). A missing folder is already gone. */
export function removeHostRunDir(layout: HostRunLayout): void {
  fs.rmSync(layout.root, { recursive: true, force: true });
}

/**
 * The environment of every process of a run without a container: the person's, plus the
 * run's `bond-app` CLI first on PATH and where its channel is.
 */
export function hostRunEnv(layout: HostRunLayout, runId: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    PATH: `${layout.bin}${path.delimiter}${base.PATH ?? ''}`,
    BOND_APP: '1',
    BOND_APP_RUN_ID: runId,
    BOND_APP_RUN_DIR: layout.chan,
    BOND_TEAM_NO_TABLE: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `--via` of the run's hc machine: hc hands it a shell line to run "there" as its last
 * argument, like ssh. There is this computer, with the run's environment (the orchestrator's
 * PATH, so the agents find what the person installed, plus the run's CLI).
 */
export function hostViaScript(layout: HostRunLayout, runId: string, base: NodeJS.ProcessEnv = process.env): string {
  const env = hostRunEnv(layout, runId, base);
  const keys = ['PATH', 'BOND_APP', 'BOND_APP_RUN_ID', 'BOND_APP_RUN_DIR', 'BOND_TEAM_NO_TABLE'] as const;
  return [
    '#!/bin/sh',
    '# bond-app: the hc machine of a run without a container (written by the orchestrator).',
    ...keys.map((k) => `export ${k}=${shQuote(String(env[k] ?? ''))}`),
    `cd ${shQuote(layout.root)} 2>/dev/null || cd`,
    'exec sh -c "$1"',
    '',
  ].join('\n');
}

/** Write a file of the run's private folder (0600, or 0700 when executable). */
export function writeHostFile(file: string, content: string, executable = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: executable ? 0o700 : 0o600 });
  fs.chmodSync(tmp, executable ? 0o700 : 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Run a command on this computer: no shell (argv as given), the run's environment, its folder
 * as cwd. On timeout the whole process group is killed (a verify command's children too).
 */
export function hostExec(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number }
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (argv.length === 0) {
      reject(new Error('Empty command'));
      return;
    }
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killGroup();
      reject(new Error(`command timed out after ${opts.timeoutMs ?? 30000} ms`));
    }, opts.timeoutMs ?? 30000);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.stdin.on('error', (err) => {
      stderr += `\nstdin error: ${err.message}`;
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // A missing program is an exit like a shell's, not a crash of the caller.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        resolve({ stdout, stderr: `${argv[0]}: not found`, exitCode: 127 });
        return;
      }
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? (signal ? 128 : 0) });
    });
    child.stdin.end(opts.stdin ?? '');
  });
}

export function hostPlace(layout: HostRunLayout, runId: string, base: NodeJS.ProcessEnv = process.env): RunPlace {
  const env = hostRunEnv(layout, runId, base);
  return {
    kind: 'host',
    paths: {
      repo: layout.repo,
      chan: layout.chan,
      bundle: path.join(layout.tmp, 'bond-delivery.bundle'),
      task: layout.task,
    },
    // The user is the container's notion (root/runner): on the host everything runs as the person.
    exec: (argv, _user, timeoutMs) => hostExec(argv, { cwd: layout.root, env, timeoutMs }),
    injectStdin: (argv, input, _user, timeoutMs) => hostExec(argv, { cwd: layout.root, env, stdin: input, timeoutMs }),
    execStream: (argv) => {
      const child = spawn(argv[0], argv.slice(1), { cwd: layout.root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      const done = new Promise<number | null>((resolve) => {
        child.on('close', (code) => resolve(code));
        child.on('error', () => resolve(null));
      });
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        kill: () => {
          try {
            if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
            else child.kill('SIGTERM');
          } catch {
            // already gone
          }
        },
        done,
      };
    },
  };
}

/**
 * The FIFO reader of the `bond-app` channel: prints every line written to `<dir>/pr.fifo`.
 * In a container it runs as root and hands the files to runner; on the host it is the person's.
 */
export function channelReaderScript(dir: string, chownToRunner: boolean): string {
  const own = (p: string) => (chownToRunner ? [`chown runner:runner ${p}`] : []);
  return [
    'trap "exit 0" TERM INT',
    `mkdir -p "${dir}"`,
    ...own(`"${dir}"`),
    `chmod 0700 "${dir}"`,
    `FIFO="${dir}/pr.fifo"`,
    'rm -f "$FIFO"',
    'mkfifo -m 0600 "$FIFO"',
    ...own('"$FIFO"'),
    'while true; do',
    '  if IFS= read -r line < "$FIFO"; then',
    '    printf "%s\\n" "$line"',
    '  fi',
    'done',
  ].join('\n');
}

/** The shell line that writes a file of the channel (stdin) atomically, private to the run's user. */
export function channelWriteCommand(file: string, chownToRunner: boolean): string[] {
  const own = chownToRunner ? ` && chown runner:runner "${file}.tmp"` : '';
  return ['sh', '-c', `umask 077; cat > "${file}.tmp"${own} && chmod 0600 "${file}.tmp" && mv "${file}.tmp" "${file}"`];
}
