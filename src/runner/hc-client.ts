import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * P3 (D19): herdr-core (`hc`) client. The orchestrator registers each run's container as
 * an hc machine reached with `docker exec` (no SSH, no published port), starts the run's
 * agent in an hc terminal there as `runner`, and forgets the machine on teardown.
 *
 * hc talks to the core of the session in its environment (HC_SESSION, XDG_RUNTIME_DIR...).
 * In production that is the user's default session, the one Bond (bond-app) shows; tests point
 * it at a throwaway session so they never touch the user's core.
 */

export type HcExec = (
  file: string,
  args: string[],
  options: Record<string, unknown>
) => Promise<{ stdout: string; stderr: string }>;

export class HcError extends Error {
  kind: string;
  constructor(message: string, kind = 'hc_error') {
    super(message);
    this.name = 'HcError';
    this.kind = kind;
  }
}

/** Minimum versions the orchestrator is tested with: hc (herdr-core) and Bond (bond-app). */
export const MIN_HC_VERSION = '0.1.17';
/**
 * The herdr-core version bond pins (decision 2026-12-04, Bond independent from upstream):
 * setup installs exactly this one on the host, the runner image carries it
 * (runner/Dockerfile ARG HC_VERSION) and Bond pins the same one (src/brand.rs CORE_VERSION).
 * upstream's latest is never installed on its own; raising it is a deliberate change in all three.
 */
export const HC_VERSION = '0.1.22';
export const MIN_BOND_APP_VERSION = '1.0.0';

/**
 * Bond's version from `bond-app --version` (`bond-app 1.0.0`). Anything else is not Bond: the
 * `bond-app` this CLI had up to 0.3.30 answers a bare `0.3.30`.
 */
export function bondAppVersion(text: string): string | null {
  return /^bond-app (\d+\.\d+\.\d+)/m.exec(text.trim())?.[1] ?? null;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const HC_TIMEOUT_MS = 60_000;

/** The hc machine name of a run: `bond-<runId>`, lowercased (hc names are lowercase). */
export function machineNameForRun(runId: string): string {
  const name = `bond-${runId}`.toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new HcError(`Run id '${runId}' does not give a valid hc machine name`, 'usage');
  }
  return name;
}

/**
 * The script that exports the credentials meant for the agents of the run (plan
 * bond-app-azure-jira P0). Written by the orchestrator before the machine is added.
 */
export const AGENT_ENV_SCRIPT = '/home/runner/.config/bond-app/agent-env.sh';
/** Executable wrapper inside the container so `--via` needs no quotes or spaces (Windows-safe). */
export const AGENT_VIA_SCRIPT = '/home/runner/.config/bond-app/via.sh';

/**
 * The `--via` command that reaches a container as `runner`, like the hub spike (D19). It
 * invokes AGENT_VIA_SCRIPT, which loads AGENT_ENV_SCRIPT first (when present) and then runs
 * what hc sends ($1): the hc core it starts, and so every terminal of the run carries the
 * agent credentials. Using a wrapper script avoids nested single/double quotes in `--via`
 * that break on Windows when `hc` executes `docker exec`.
 */
export function viaCommandFor(containerName: string): string {
  if (!CONTAINER_RE.test(containerName)) {
    throw new HcError(`Invalid container name '${containerName}'`, 'usage');
  }
  return `docker exec -i -u runner -w /home/runner ${containerName} ${AGENT_VIA_SCRIPT}`;
}

/** The `--via` of a run on this computer: its script, quoted for the sh line hc runs. */
export function hostViaCommand(viaScript: string): string {
  if (!viaScript.startsWith('/') || /[\0\n]/.test(viaScript)) {
    throw new HcError(`Invalid via script '${viaScript}'`, 'usage');
  }
  return `'${viaScript.replace(/'/g, `'\\''`)}'`;
}

export interface HcMachineInfo {
  name: string;
  target?: string;
  host?: string;
  state?: string;
}

export interface HcTerminalDetails {
  parent?: string;
  address?: string;
  name?: string;
  cwd?: string;
  state: string | null;
  status: string | null;
  exit_code: number | null;
  turn?: number;
  labels?: Record<string, string>;
  agent?: string;
  /** `hc get`: the command the terminal runs (issue #3 tells the agent kind from it). */
  argv?: string[];
}

export class HcClient {
  private bin: string;
  private exec: HcExec;

  constructor(bin = process.env.BOND_APP_HC_BIN || 'hc', exec: HcExec = execFileAsync as unknown as HcExec) {
    this.bin = bin;
    this.exec = exec;
  }

  private async call(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
    try {
      const { stdout } = await this.exec(this.bin, args, {
        env,
        timeout: HC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
      const text = String(stdout).trim();
      return text ? JSON.parse(text) : {};
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string; code?: string | number };
      if (e.code === 'ENOENT') {
        throw new HcError(`hc not found ('${this.bin}'): install herdr-core ${MIN_HC_VERSION} or newer`, 'not_installed');
      }
      const stderr = String(e.stderr || '');
      try {
        const parsed = JSON.parse(stderr.trim()) as { error?: { kind?: string; message?: string } };
        if (parsed.error) {
          throw new HcError(parsed.error.message || 'hc failed', parsed.error.kind || 'hc_error');
        }
      } catch (parseErr) {
        if (parseErr instanceof HcError) throw parseErr;
      }
      throw new HcError(`hc ${args[0]} ${args[1] ?? ''} failed: ${stderr || e.message || 'unknown error'}`.trim());
    }
  }

  /** `hc machine add --via 'docker exec -i -u runner ...' --name <name> --install`. */
  async addMachine(name: string, containerName: string): Promise<void> {
    if (!NAME_RE.test(name)) throw new HcError(`Invalid hc machine name '${name}'`, 'usage');
    await this.call(['machine', 'add', '--via', viaCommandFor(containerName), '--name', name, '--install', '--json']);
  }

  /**
   * «Sin contenedor» (decision 2026-12-09): the machine of a run on this computer, reached by
   * a local `--via` script, with a core session of its own (named like the machine) so its
   * terminals are not the person's and stopping the run stops them all (stopSession).
   */
  async addHostMachine(name: string, viaScript: string): Promise<void> {
    if (!NAME_RE.test(name)) throw new HcError(`Invalid hc machine name '${name}'`, 'usage');
    await this.call(['machine', 'add', '--via', hostViaCommand(viaScript), '--name', name, '--session', name, '--install', '--json']);
  }

  /**
   * Start the core of a run's own session on this computer with the run's environment (`hc
   * server start` keeps the caller's): its terminals inherit it. The --via's `connect` would
   * start it without. Already running is fine.
   */
  async startSession(session: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (!NAME_RE.test(session) || !session.startsWith('bond-')) throw new HcError(`Invalid run session '${session}'`, 'usage');
    const childEnv: NodeJS.ProcessEnv = { ...env, HC_SESSION: session };
    delete childEnv.HC_TERMINAL_ID;
    try {
      await this.call(['server', 'start', '--json'], childEnv);
    } catch (err) {
      if (err instanceof HcError && /already|running/i.test(err.message)) return;
      throw err;
    }
  }

  /**
   * Stop the core of a session of this computer (a run without a container: its own session).
   * Not running is fine. Never the session Bond shows: only `bond-<run>` names.
   */
  async stopSession(session: string): Promise<void> {
    if (!NAME_RE.test(session) || !session.startsWith('bond-')) throw new HcError(`Invalid run session '${session}'`, 'usage');
    try {
      await this.call(['server', 'stop', '--json'], { ...process.env, HC_SESSION: session });
    } catch {
      /* not running */
    }
  }

  /** Forget a machine. An unknown machine is already gone: not an error. */
  async removeMachine(name: string): Promise<void> {
    try {
      await this.call(['machine', 'rm', name, '--json']);
    } catch (err) {
      if (err instanceof HcError && (err.kind === 'machine_unknown' || err.kind === 'not_installed')) return;
      throw err;
    }
  }

  async listMachines(): Promise<string[]> {
    const res = (await this.call(['machine', 'ls', '--json'])) as { machines?: Array<{ name?: string }> };
    return (res.machines ?? []).map((m) => String(m.name ?? '')).filter(Boolean);
  }

  async listMachinesDetails(): Promise<HcMachineInfo[]> {
    const res = (await this.call(['machine', 'ls', '--json'])) as {
      machines?: Array<{ name?: string; target?: string; host?: string; state?: string }>;
    };
    return (res.machines ?? [])
      .map((m) => ({
        name: String(m.name ?? ''),
        target: m.target ? String(m.target) : undefined,
        host: m.host ? String(m.host) : undefined,
        state: m.state ? String(m.state) : undefined,
      }))
      .filter((m) => Boolean(m.name));
  }

  /**
   * Start the run's agent in a background terminal on that machine. Returns its address
   * (`<machine>/t1`). Only delegates have an explicit parent. Never inherit the
   * orchestrator’s own terminal. Labels it with herdr.space=s1 and herdr.tab=t1 with --keep so Bond
   * adopts it into its own space without an extra shell.
   */
  async startTerminal(
    machine: string | null,
    argv: string[],
    cwd: string,
    name = 'gru',
    labels: Record<string, string> = { 'herdr.space': 's1', 'herdr.tab': 't1' },
    parent?: string
  ): Promise<string> {
    if (argv.length === 0) throw new HcError('Empty agent command', 'usage');
    const labelArgs = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
    const res = (await this.call([
      'run', ...(machine ? ['--on', machine] : []), '--bg', '--json',
      ...(parent ? ['--parent', parent] : ['--no-parent']), '--no-notify',
      ...(machine ? ['--keep'] : []), ...labelArgs,
      '--name', name, '--cwd', cwd, '--', ...argv,
    ])) as { address?: string };
    if (!res.address) throw new HcError('hc run returned no terminal address');
    return res.address;
  }

  /**
   * Issue #3: end a terminal's program (`hc kill`: hangup, then escalate) and remove it
   * (`hc rm`), so its name is free for the agent that replaces it. Already finished or gone is
   * fine; the session files stay in the container.
   */
  async killTerminal(address: string): Promise<void> {
    try {
      await this.call(['kill', address, '--json']);
    } catch {
      /* already finished */
    }
    try {
      await this.call(['rm', address, '--json']);
    } catch {
      /* already removed */
    }
  }

  /** Set labels on a terminal (`hc label <address> <key>=<value>`). */
  async labelTerminal(address: string, labels: Record<string, string>): Promise<void> {
    const args = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    if (args.length === 0) return;
    await this.call(['label', address, ...args, '--json']);
  }

  /**
   * `hc get <address>`: the terminal's state (`live`, `finished`), the agent's status,
   * the exit code and turn count. hc 0.1.20 reports the status as `{app, state}` (state: idle,
   * working, done, blocked, error); older cores as a bare string. Both become the state string.
   */
  async getTerminal(address: string): Promise<HcTerminalDetails> {
    const res = (await this.call(['get', address, '--json'])) as {
      parent?: string;
      state?: string;
      status?: unknown;
      exit_code?: number;
      turn?: number;
      name?: string;
      cwd?: string;
      labels?: Record<string, string>;
      foreground?: { name?: string };
      argv?: unknown;
    };
    const rawAgent = (res as any).agent || res.name || res.foreground?.name;
    const isGeneric = rawAgent === 'agent' || rawAgent === 'gru' || (typeof rawAgent === 'string' && /^t\d+$/.test(rawAgent));
    const agent = isGeneric ? undefined : rawAgent;
    return {
      address,
      ...(res.parent ? { parent: res.parent } : {}),
      name: res.name,
      cwd: res.cwd,
      state: res.state ?? null,
      status: agentStatusOf(res.status),
      exit_code: res.exit_code ?? null,
      turn: typeof res.turn === 'number' ? res.turn : 0,
      labels: res.labels ?? {},
      agent,
      argv: Array.isArray(res.argv) ? res.argv.map(String) : undefined,
    };
  }

  /**
   * P9: List live terminals across machines, or only terminals on a specific machine.
   */
  async listTerminals(machine?: string, opts: { all?: boolean } = {}): Promise<Array<{
    address: string;
    parent?: string;
    name?: string;
    cwd?: string;
    state?: string;
    status?: unknown;
    exit_code?: number | null;
    turn?: number;
    labels?: Record<string, string>;
    agent?: string;
  }>> {
    // --all: finished terminals too (issue #3 relaunches an agent whose program has ended).
    const res = (await this.call(['ls', '--json', ...(opts.all ? ['--all'] : [])])) as {
      terminals?: Array<{
        address: string;
        parent?: string;
        name?: string;
        cwd?: string;
        state?: string;
        status?: unknown;
        exit_code?: number | null;
        turn?: number;
        labels?: Record<string, string>;
        agent?: string;
        foreground?: { name?: string };
      }>;
    };
    const all = (res.terminals ?? []).map((t) => ({
      address: t.address,
      ...(t.parent ? { parent: t.parent } : {}),
      name: t.name,
      cwd: t.cwd,
      state: t.state,
      status: t.status,
      exit_code: t.exit_code,
      turn: t.turn,
      labels: t.labels,
      agent: t.agent || t.foreground?.name,
    }));
    if (!machine) return all;
    const prefix = `${machine}/`;
    return all.filter((t) => t.address.startsWith(prefix) || t.address === machine);
  }

  /**
   * P9: Query all terminals of a machine with full details (labels, status, turn)
   * directly from hc, with NO docker exec.
   * P1 criterion 3: obtains state from `hc ls --json` without N+1 `hc get` per terminal,
   * falling back to `getTerminal` only if the data is missing from ls.
   */
  async getMachineTerminals(machine: string, opts: { all?: boolean } = {}): Promise<HcTerminalDetails[]> {
    const listed = await this.listTerminals(machine, opts);
    const details = await Promise.all(
      listed.map(async (t) => {
        const hasStatus = t.status !== undefined;
        const hasLabels = t.labels !== undefined && typeof t.labels === 'object' && t.labels !== null;
        if (hasStatus && hasLabels) {
          return {
            address: t.address,
            name: t.name,
            cwd: t.cwd,
            state: t.state ?? null,
            status: agentStatusOf(t.status),
            exit_code: t.exit_code ?? null,
            turn: typeof t.turn === 'number' ? t.turn : 0,
            labels: t.labels,
            agent: t.agent || t.name,
          };
        }
        try {
          const detail = await this.getTerminal(t.address);
          return {
            ...detail,
            agent: detail.agent && detail.agent !== 'agent' && detail.agent !== 'gru' ? detail.agent : (t.agent || t.name),
          };
        } catch {
          return {
            address: t.address,
            name: t.name,
            cwd: t.cwd,
            state: t.state ?? null,
            status: t.status !== undefined ? agentStatusOf(t.status) : null,
            exit_code: t.exit_code ?? null,
            turn: typeof t.turn === 'number' ? t.turn : 0,
            labels: t.labels ?? {},
            agent: t.agent || t.name,
          };
        }
      })
    );
    return details;
  }

  /**
   * P4: paste a message into the agent's terminal and press Enter (`hc send`). `--force`
   * types even if the agent is waiting on a dialog: a person's nudge must reach it.
   */
  async sendText(address: string, text: string): Promise<void> {
    if (!text.trim()) throw new HcError('Empty message', 'usage');
    await this.call(['send', '--json', '--force', '--', address, text]);
  }

  /**
   * P2: Print terminal screen and history (`hc read <address>`).
   */
  async readTerminal(address: string, lines = 100): Promise<string> {
    try {
      const { stdout } = await this.exec(this.bin, ['read', address, '--lines', String(lines)], {
        env: process.env,
        timeout: HC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
      return String(stdout);
    } catch {
      return '';
    }
  }

  /**
   * Review M1: a missing agent binary or one that rejects its argv exits at once. Give the
   * program a moment, then fail the start if its terminal already finished.
   */
  async assertTerminalAlive(address: string, settleMs = 1500): Promise<void> {
    await new Promise((r) => setTimeout(r, settleMs));
    const t = await this.getTerminal(address);
    if (t.state === 'finished') {
      throw new HcError(`The agent exited right after starting (exit code ${t.exit_code ?? '?'}) in ${address}`, 'agent_exited');
    }
  }
}

/** hc's agent status, `{app, state}` (0.1.20) or a bare string (older), as a string. */
export function agentStatusOf(status: unknown): string | null {
  if (typeof status === 'string') return status || null;
  if (status && typeof status === 'object' && typeof (status as { state?: unknown }).state === 'string') {
    return (status as { state: string }).state || null;
  }
  return null;
}

/** Compare dotted versions numerically: -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
