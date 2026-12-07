import { msg, type MsgKey } from '../i18n.ts';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TOOLS, validateAptExtra, validateToolGroups } from './tool-catalog.ts';


// The runner image build context (Dockerfile with pinned bond/hc/agent versions).
const runnerBuildContext = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'runner'
);

/**
 * Optional version overrides for the Dockerfile ARG pins (runner/Dockerfile). P3: herdr
 * left the image and hc came in; a new hc version must come with its sha256 (from
 * releases.herdr.dev/core/<version>/manifest.json), so the checksum pin keeps working
 * (P2 debt N1).
 */
export interface RunnerVersions {
  bond?: string;
  hc?: string;
  hc_sha256?: string;
  /** P5: herdr is back in the image (bond team); its version needs its sha256 too. */
  herdr?: string;
  herdr_sha256?: string;
  pi?: string;
}

/**
 * Image plan P2: what a rebuild bakes besides versions. `agents` is the setup.sh agent
 * list (default ['pi'], parity with the current image). `config_dir` and `credentials_file`
 * are absolute paths that must live inside `data_dir` (validated: no traversal, no
 * symlink escape); they get staged into the build context for the duration of the build.
 */
export interface RunnerBuildOptions extends RunnerVersions {
  agents?: string[];
  /** System CLIs (setup.sh --skip-gh / --skip-az); az is heavy and rarely needed. */
  skip_az?: boolean;
  skip_gh?: boolean;
  /** Plan bond-app-ajustes-imagen P2: developer tool groups (default: the catalog's). */
  tools?: string[];
  /** Extra Debian packages (setup.sh --apt-extra). */
  apt_extra?: string[];
  config_dir?: string;
  credentials_file?: string;
  /** Root the staged paths must resolve inside of (the orchestrator injects its data dir). */
  data_dir?: string;
  /** Called as the build advances (steps and setup.sh's narration). */
  on_progress?: (progress: BuildProgress) => void;
}

/**
 * The recipe's fingerprint: sha256 over every file of the build context that shapes the
 * image (Dockerfile, setup.sh, versions.env, the run scripts…), path and content, in a
 * fixed order. Leaves out the staging dirs (build-config, build-creds) and the docs (*.md).
 * Baked as the image label LABEL_RECIPE; a different value means the image is stale even
 * when it carries the chosen agents and tools (a fixed setup.sh, a new pin).
 */
export const LABEL_RECIPE = 'dev.bond-app.recipe';

export function runnerRecipeHash(context: string = runnerBuildContext): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(context, full);
      if (entry.isDirectory()) {
        if (rel === 'build-config' || rel === 'build-creds') continue;
        walk(full);
      } else if (entry.isFile() && !entry.name.endsWith('.md')) {
        files.push(rel);
      }
    }
  };
  walk(context);
  const hash = crypto.createHash('sha256');
  for (const rel of files.sort()) {
    hash.update(rel.split(path.sep).join('/'));
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(context, rel)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/** The agent list runner/setup.sh accepts (kept in sync; setup.sh is still the judge). */
export const RUNNER_AGENT_NAMES = ['pi', 'claude', 'codex', 'copilot', 'agy'] as const;

export class InvalidVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidVersionError';
  }
}

/** P2 (image plan): bad agents/config_dir/credentials_file; the server maps it to 400. */
export class InvalidBuildOptionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBuildOptionsError';
  }
}

/** Sanitized build failure: the message never carries docker's stderr. */
export class RunnerBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerBuildError';
  }
}

// Review M4 (P2 r1): this machine has no buildx (spike/RESULTADO.md), so the classic
// builder (DOCKER_BUILDKIT=0) as in P0; --pull so the base is re-resolved; optional
// --build-arg version overrides so a rebuild can pick up new pins; bounded duration.
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;
const VERSION_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export type DockerExec = (
  file: string,
  args: string[],
  options: Record<string, unknown>
) => Promise<unknown>;

/** Progress of a running build, parsed from docker's output (plan bond-app-ajustes-imagen). */
export interface BuildProgress {
  /** «Step N/M» of the classic builder; 0 until the first step. */
  step: number;
  total: number;
  /** What it is doing, in words: the last setup.sh line or the step's instruction. */
  detail: string;
  /** When `detail` is a catalog text (src/i18n.ts), its key: the API renders it in each client's language. */
  detail_key?: MsgKey;
}

/**
 * Reads one line of `docker build` output into the progress: «Step 12/27 : RUN …» moves the
 * step, a «setup.sh: …» line (the installer narrating) becomes the detail. Other lines leave
 * it as it was. Never returns secrets: setup.sh masks credential values itself.
 */
export function parseBuildLine(line: string, prev: BuildProgress): BuildProgress {
  const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  const step = clean.match(/^Step (\d+)\/(\d+) : (.*)$/);
  if (step) {
    const instr = step[3].replace(/\s+/g, ' ');
    return { step: Number(step[1]), total: Number(step[2]), detail: instr.length > 90 ? `${instr.slice(0, 89)}…` : instr };
  }
  const setup = clean.match(/^setup\.sh: (?!ERROR)(.*)$/);
  if (setup) return { step: prev.step, total: prev.total, detail: setup[1].slice(0, 120) };
  return prev;
}

/**
 * The default runner of `docker build`: like execFile (rejects on a non-zero exit or the
 * timeout), but hands every output line to `options.onLine` as it arrives.
 */
const spawnDocker: DockerExec = (file, args, options) =>
  new Promise((resolve, reject) => {
    const onLine = options.onLine as ((line: string) => void) | undefined;
    const child = spawn(file, args, { env: options.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    let buf = '';
    const feed = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      tail = (tail + text).slice(-8000);
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) onLine?.(l);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    const timer = setTimeout(() => child.kill('SIGTERM'), Number(options.timeout) || BUILD_TIMEOUT_MS);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (buf) onLine?.(buf);
      if (code === 0) resolve({ stdout: tail });
      else reject(new Error(`docker build exited with ${code ?? signal}: ${tail.slice(-2000)}`));
    });
  });

/** Validate the agent list: non-empty array of known names, no duplicates. */
export function validateRunnerAgents(agents: unknown): string[] {
  if (!Array.isArray(agents) || agents.length === 0) {
    throw new InvalidBuildOptionsError("'agents' must be a non-empty array of agent names");
  }
  const out: string[] = [];
  for (const a of agents) {
    if (typeof a !== 'string' || !a) {
      throw new InvalidBuildOptionsError("'agents' must contain non-empty strings");
    }
    if (!(RUNNER_AGENT_NAMES as readonly string[]).includes(a)) {
      throw new InvalidBuildOptionsError(
        `unsupported agent '${a}': setup.sh installs ${RUNNER_AGENT_NAMES.join(', ')}`
      );
    }
    if (out.includes(a)) {
      throw new InvalidBuildOptionsError(`duplicate agent in 'agents': '${a}'`);
    }
    out.push(a);
  }
  return out;
}

/**
 * A staged path (config_dir / credentials_file) must be absolute and resolve — following
 * symlinks — inside data_dir. Rejects traversal ('..') and symlink escape (V).
 */
function assertInsideDataDir(p: string, dataDir: string, label: string): string {
  if (!path.isAbsolute(p)) {
    throw new InvalidBuildOptionsError(`'${label}' must be an absolute path inside the data dir`);
  }
  const root = fs.realpathSync(dataDir);
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    throw new InvalidBuildOptionsError(`'${label}' does not exist: not a readable path`);
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new InvalidBuildOptionsError(`'${label}' must stay inside the data dir`);
  }
  return real;
}

/**
 * Stage the optional config/credentials into the build context and return a cleanup that
 * restores the empty (".none") state. The Dockerfile COPYs both directories unconditionally:
 * build-config/.none / build-creds/.none mean "nothing staged".
 */
export function stageBuildContext(
  context: string,
  options: Pick<RunnerBuildOptions, 'config_dir' | 'credentials_file' | 'data_dir'>
): () => void {
  const configDir = path.join(context, 'build-config');
  const credsDir = path.join(context, 'build-creds');

  const resetDir = (dir: string) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.none'), '');
  };
  resetDir(configDir);
  resetDir(credsDir);

  if (options.config_dir !== undefined) {
    const src = assertInsideDataDir(options.config_dir, options.data_dir ?? '', 'config_dir');
    if (!fs.statSync(src).isDirectory()) {
      throw new InvalidBuildOptionsError("'config_dir' is not a directory");
    }
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.cpSync(src, configDir, { recursive: true });
    fs.rmSync(path.join(configDir, '.none'), { force: true });
  }
  if (options.credentials_file !== undefined) {
    const src = assertInsideDataDir(
      options.credentials_file,
      options.data_dir ?? '',
      'credentials_file'
    );
    const st = fs.statSync(src);
    if (!st.isFile()) {
      throw new InvalidBuildOptionsError("'credentials_file' is not a regular file");
    }
    if ((st.mode & 0o777) !== 0o600) {
      throw new InvalidBuildOptionsError("'credentials_file' must have mode 0600");
    }
    fs.writeFileSync(path.join(credsDir, 'env'), fs.readFileSync(src), { mode: 0o600 });
    fs.chmodSync(path.join(credsDir, 'env'), 0o600);
    fs.rmSync(path.join(credsDir, '.none'), { force: true });
  }

  return () => {
    resetDir(configDir);
    resetDir(credsDir);
  };
}

/**
 * P2 criterion 7 (D7) + image plan P2: rebuild the runner image to pick up new pinned
 * versions and a new agent list. Credentials only ever reach the build through the
 * staged 0600 file when explicitly asked for (D-A: that image is a local secret);
 * nothing secret is passed on the docker command line.
 */
export async function rebuildRunnerImage(
  image: string,
  options: RunnerBuildOptions = {},
  exec: DockerExec = spawnDocker,
  onProgress?: (progress: BuildProgress) => void
): Promise<void> {
  const { agents, skip_az, skip_gh, tools, apt_extra, config_dir, credentials_file, data_dir, on_progress, ...versions } = options;
  onProgress = onProgress ?? on_progress;
  const args: string[] = ['build', '--pull'];
  if ((versions.hc === undefined) !== (versions.hc_sha256 === undefined)) {
    throw new InvalidVersionError("'hc' and 'hc_sha256' go together: a new hc version needs its checksum");
  }
  if (versions.hc_sha256 !== undefined && !SHA256_RE.test(versions.hc_sha256)) {
    throw new InvalidVersionError("Invalid 'hc_sha256': must be 64 lowercase hex characters");
  }
  if ((versions.herdr === undefined) !== (versions.herdr_sha256 === undefined)) {
    throw new InvalidVersionError("'herdr' and 'herdr_sha256' go together: a new herdr version needs its checksum");
  }
  if (versions.herdr_sha256 !== undefined && !SHA256_RE.test(versions.herdr_sha256)) {
    throw new InvalidVersionError("Invalid 'herdr_sha256': must be 64 lowercase hex characters");
  }
  const pins: Array<[keyof RunnerVersions, string]> = [
    ['bond', 'BOND_VERSION'],
    ['hc', 'HC_VERSION'],
    ['hc_sha256', 'HC_SHA256'],
    ['herdr', 'HERDR_VERSION'],
    ['herdr_sha256', 'HERDR_SHA256'],
    ['pi', 'PI_VERSION'],
  ];
  for (const [field, argName] of pins) {
    const value = versions[field];
    if (value === undefined) continue;
    if (!VERSION_RE.test(value)) {
      throw new InvalidVersionError(
        `Invalid '${field}' version: must match ^[A-Za-z0-9._-]+$`
      );
    }
    args.push('--build-arg', `${argName}=${value}`);
  }

  // Image plan P2: the agent list (default pi = parity with the current image) and the
  // optional staged config/credentials.
  const agentList = agents === undefined ? ['pi'] : validateRunnerAgents(agents);
  args.push('--build-arg', `AGENTS=${agentList.join(',')}`);
  if (skip_az !== undefined) args.push('--build-arg', `SKIP_AZ=${skip_az ? '1' : '0'}`);
  if (skip_gh !== undefined) args.push('--build-arg', `SKIP_GH=${skip_gh ? '1' : '0'}`);
  let toolList: string[];
  let aptList: string[];
  try {
    toolList = tools === undefined ? [...DEFAULT_TOOLS] : validateToolGroups(tools);
    aptList = apt_extra === undefined ? [] : validateAptExtra(apt_extra);
  } catch (err) {
    throw new InvalidBuildOptionsError((err as Error).message);
  }
  args.push('--build-arg', `TOOLS=${toolList.join(',')}`);
  args.push('--build-arg', `RECIPE=${runnerRecipeHash()}`);
  args.push('--build-arg', `APT_EXTRA=${aptList.join(',')}`);
  if ((config_dir !== undefined || credentials_file !== undefined) && !data_dir) {
    throw new InvalidBuildOptionsError("'data_dir' is required to stage config or credentials");
  }

  const cleanup = stageBuildContext(runnerBuildContext, { config_dir, credentials_file, data_dir });
  try {
    let progress: BuildProgress = { step: 0, total: 0, detail: msg('es', 'rebuild.preparing'), detail_key: 'rebuild.preparing' };
    onProgress?.(progress);
    await exec('docker', [...args, '-t', image, runnerBuildContext], {
      env: { ...process.env, DOCKER_BUILDKIT: '0' },
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      onLine: (line: string) => {
        const next = parseBuildLine(line, progress);
        if (next !== progress) {
          progress = next;
          onProgress?.(progress);
        }
      },
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Full docker output stays in the orchestrator's log only, never in the HTTP body.
    console.error(`[bond-app] docker build failed for ${image}: ${detail}`);
    throw new RunnerBuildError(`Runner image build failed for ${image}`);
  } finally {
    cleanup();
  }
}
