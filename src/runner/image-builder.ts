import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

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

export class InvalidVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidVersionError';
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

/**
 * P2 criterion 7 (D7): rebuild the runner image to pick up new pinned versions of
 * bond, hc and the agents. Credentials are never part of the image, so a rebuild
 * never touches them; nothing secret is passed to `docker build`.
 */
export async function rebuildRunnerImage(
  image: string,
  versions: RunnerVersions = {},
  exec: DockerExec = execFileAsync as unknown as DockerExec
): Promise<void> {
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
  args.push('-t', image, runnerBuildContext);

  try {
    await exec('docker', args, {
      env: { ...process.env, DOCKER_BUILDKIT: '0' },
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Full docker output stays in the orchestrator's log only, never in the HTTP body.
    console.error(`[bond-app] docker build failed for ${image}: ${detail}`);
    throw new RunnerBuildError(`Runner image build failed for ${image}`);
  }
}
