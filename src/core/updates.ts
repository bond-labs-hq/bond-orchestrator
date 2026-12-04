/**
 * «Hay versión nueva»: the orchestrator asks npm, at start and then once a day, for the latest
 * bond-orchestrator and bond, and compares them with what is installed. The app shows it in the status
 * bar and Ajustes → Avanzado, whose «Actualizar» runs `bond-orchestrator update`. The only network call
 * is to registry.npmjs.org; without network it says nothing (no error to the person).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const UPDATE_PACKAGES = { bond_app: '@bond-labs-hq/bond-orchestrator', bond: '@jmanuelcorral/bond' } as const;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface PackageUpdate {
  installed: string | null;
  latest: string | null;
  update: boolean;
}

export interface UpdateStatus {
  bond_app: PackageUpdate;
  bond: PackageUpdate;
  /** Something to update. */
  available: boolean;
  checked_at: string | null;
  /** Why the last check could not ask npm (no network...): for Ajustes, not an alarm. */
  error: string | null;
}

/** a < b for plain x.y.z versions (pre-releases count as lower). */
export function isNewer(latest: string | null, installed: string | null): boolean {
  if (!latest || !installed) return false;
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const a = parse(latest);
  const b = parse(installed);
  for (let i = 0; i < 3; i++) {
    if ((a.nums[i] ?? 0) !== (b.nums[i] ?? 0)) return (a.nums[i] ?? 0) > (b.nums[i] ?? 0);
  }
  return a.pre === null && b.pre !== null;
}

export interface UpdateDeps {
  /** The latest version npm has for a package (registry.npmjs.org/<pkg>/latest). */
  latestVersion?: (pkg: string) => Promise<string | null>;
  /** The installed bond (`bond --version`). */
  bondVersion?: () => Promise<string | null>;
  /** This bond-orchestrator's version. */
  appVersion?: string;
  now?: () => number;
}

async function npmLatest(pkg: string): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}/latest`, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`npm respondió ${res.status}`);
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === 'string' ? body.version : null;
  } finally {
    clearTimeout(timer);
  }
}

async function installedBond(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('bond', ['--version'], { timeout: 10_000, shell: process.platform === 'win32' });
    return /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

function ownVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

export class UpdateChecker {
  private status: UpdateStatus;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<UpdateStatus> | null = null;
  private deps: Required<UpdateDeps>;

  constructor(deps: UpdateDeps = {}) {
    this.deps = {
      latestVersion: deps.latestVersion ?? npmLatest,
      bondVersion: deps.bondVersion ?? installedBond,
      appVersion: deps.appVersion ?? ownVersion(),
      now: deps.now ?? Date.now,
    };
    const empty = (installed: string | null): PackageUpdate => ({ installed, latest: null, update: false });
    this.status = { bond_app: empty(this.deps.appVersion), bond: empty(null), available: false, checked_at: null, error: null };
  }

  get(): UpdateStatus {
    return { ...this.status, bond_app: { ...this.status.bond_app }, bond: { ...this.status.bond } };
  }

  /** Ask npm now (one request at a time). Never throws: a failure is kept in `error`. */
  check(): Promise<UpdateStatus> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const bondInstalled = await this.deps.bondVersion().catch(() => null);
      try {
        const [appLatest, bondLatest] = await Promise.all([
          this.deps.latestVersion(UPDATE_PACKAGES.bond_app),
          this.deps.latestVersion(UPDATE_PACKAGES.bond),
        ]);
        const app: PackageUpdate = { installed: this.deps.appVersion, latest: appLatest, update: isNewer(appLatest, this.deps.appVersion) };
        const bond: PackageUpdate = { installed: bondInstalled, latest: bondLatest, update: isNewer(bondLatest, bondInstalled) };
        this.status = { bond_app: app, bond, available: app.update || bond.update, checked_at: new Date(this.deps.now()).toISOString(), error: null };
      } catch (err) {
        this.status = {
          ...this.status,
          bond: { ...this.status.bond, installed: bondInstalled },
          checked_at: new Date(this.deps.now()).toISOString(),
          error: String((err as Error).message || err).slice(0, 200),
        };
      }
      return this.get();
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Check now and then every `intervalMs` (0: only now). */
  start(intervalMs = UPDATE_CHECK_INTERVAL_MS): void {
    void this.check();
    if (intervalMs > 0) {
      this.timer = setInterval(() => void this.check(), intervalMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
