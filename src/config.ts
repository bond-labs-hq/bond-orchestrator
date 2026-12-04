import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { defaultDataDir } from './core/paths.ts';
import { restrictPathSync } from './core/permissions.ts';

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  runnerImage: string;
  network: string;
  defaultTimeoutMinutes: number;
  defaultBudgetUsd: number;
  reconcileIntervalMs: number;
  watchdogIntervalMs: number;
  scratchDir: string;
  authToken: string;
  instanceId: string;
  cpus: number;
  memory: string;
  pidsLimit: number;
  /**
   * P3: the command started in the run's hc terminal. Null: the ticket's agent (with the
   * ticket prompt as its first message). BOND_APP_AGENT_COMMAND (JSON array) overrides it,
   * e.g. '["bash"]' for a stub session without a paid agent.
   */
  agentCommand: string[] | null;
  /**
   * D-G (image plan): how a run launches its agent. `bond` (default): `bond tui --agent X`
   * inside the container - bond is the harness (skills, AGENTS.md, sync, decisions, the
   * status bar). `pi`: the bare agent CLI. A `bond` run falls back to the bare launcher
   * when the image has no usable bond or the repo is not a bond repo.
   */
  runnerLauncher: 'bond' | 'pi';
  /** P4 criterion 3: verification failures in a row before the run goes to `blocked`. */
  maxVerifyFailures: number;
  /** Issue #3 P3: how often the stuck-agent check runs (full context, exhausted budget); 0 = off. */
  stuckCheckIntervalMs: number;
  /** A pi agent with a full context (or a failed compaction) is relaunched with a handoff on its own; BOND_APP_AUTO_RELAUNCH=0 turns it off. */
  autoRelaunchContext: boolean;
  /** Ask npm at start and once a day whether bond-orchestrator or bond have a newer version; BOND_APP_UPDATE_CHECK=0 turns it off. */
  updateCheck: boolean;
  /** P4: time limit of each verify command. */
  verifyTimeoutMs: number;
  /**
   * P5: the hub agent of the analysis. Null: the ticket's pi in print mode with read-only
   * tools. BOND_APP_ANALYSIS_COMMAND (JSON array; the prompt goes last) overrides it, and
   * "off" leaves only the fixed checks.
   */
  analysisCommand: string[] | 'off' | null;
  /** P5: time limit of the hub agent's answer. */
  analysisTimeoutMs: number;
  /** D2: growing backoff delays between push/PR retries (default: [1000, 2000], up to 3 attempts). */
  deliveryRetryDelaysMs: number[];
}

export function parseAnalysisCommand(raw: string | undefined): string[] | 'off' | null {
  if (!raw) return null;
  if (raw.trim() === 'off') return 'off';
  try {
    return parseAgentCommand(raw);
  } catch {
    throw new Error('BOND_APP_ANALYSIS_COMMAND must be "off" or a non-empty JSON array of strings');
  }
}

export function parseAgentCommand(raw: string | undefined): string[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('BOND_APP_AGENT_COMMAND must be a JSON array of strings');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((a) => typeof a === 'string' && a.length > 0)) {
    throw new Error('BOND_APP_AGENT_COMMAND must be a non-empty JSON array of strings');
  }
  return parsed as string[];
}

export function getOrCreateAuthToken(dataDir: string): string {
  if (dataDir === ':memory:') {
    return 'test-token-in-memory-mode-1234567890';
  }
  // N8: Only apply mode 0700 / user ACL if creating the directory; do not alter pre-existing dirs
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      restrictPathSync(dataDir, 0o700);
    } catch {
      // ignore
    }
  }

  const tokenPath = path.join(dataDir, 'token');
  if (fs.existsSync(tokenPath)) {
    try {
      restrictPathSync(tokenPath, 0o600);
    } catch {
      // ignore
    }
    return fs.readFileSync(tokenPath, 'utf8').trim();
  }

  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 });
  try {
    restrictPathSync(tokenPath, 0o600);
  } catch {
    // ignore
  }
  return token;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir || defaultDataDir();
  const host = overrides.host || process.env.BOND_APP_HOST || '127.0.0.1';

  // D13: refuse to start on non-loopback interface
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopback) {
    throw new Error(`Refusing to start on non-loopback interface '${host}'. bond-orchestrator only allows local loopback (D13).`);
  }

  const dbPath = overrides.dbPath || process.env.BOND_APP_DB_PATH || path.join(dataDir, 'bond-app.sqlite');
  const authToken = overrides.authToken || process.env.BOND_APP_AUTH_TOKEN || getOrCreateAuthToken(dataDir);

  // N6: Token minimum length check
  if (!authToken || authToken.length < 16) {
    throw new Error('BOND_APP_AUTH_TOKEN must be at least 16 characters long for security (N6)');
  }

  // H3: Always compute instanceId from the resolved absolute dbPath
  const resolvedDbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  const instanceId =
    overrides.instanceId ||
    process.env.BOND_APP_INSTANCE_ID ||
    crypto.createHash('sha256').update(resolvedDbPath).digest('hex').slice(0, 12);

  return {
    port: parseInt(process.env.BOND_APP_PORT || '6969', 10),
    host,
    dataDir,
    dbPath,
    runnerImage: process.env.RUNNER_IMAGE || 'bond-app-runner:p5',
    network: process.env.RUNNER_NETWORK || 'bridge',
    defaultTimeoutMinutes: 20,
    defaultBudgetUsd: 1.0,
    reconcileIntervalMs: 5000,
    watchdogIntervalMs: 1000,
    scratchDir: process.env.BOND_APP_SCRATCH_DIR || (process.env.XDG_RUNTIME_DIR || os.tmpdir()),
    authToken,
    instanceId,
    cpus: parseFloat(process.env.BOND_APP_CPUS || '2'),
    memory: process.env.BOND_APP_MEMORY || '2g',
    pidsLimit: parseInt(process.env.BOND_APP_PIDS_LIMIT || '200', 10),
    agentCommand: parseAgentCommand(process.env.BOND_APP_AGENT_COMMAND),
    runnerLauncher: process.env.RUNNER_LAUNCHER === 'pi' ? 'pi' : 'bond',
    maxVerifyFailures: Math.max(1, parseInt(process.env.BOND_APP_MAX_VERIFY_FAILURES || '3', 10) || 3),
    stuckCheckIntervalMs: Math.max(0, parseInt(process.env.BOND_APP_STUCK_CHECK_MS || '60000', 10) || 0),
    autoRelaunchContext: process.env.BOND_APP_AUTO_RELAUNCH !== '0',
    updateCheck: process.env.BOND_APP_UPDATE_CHECK !== '0',
    verifyTimeoutMs: 10 * 60 * 1000,
    analysisCommand: parseAnalysisCommand(process.env.BOND_APP_ANALYSIS_COMMAND),
    analysisTimeoutMs: 5 * 60 * 1000,
    deliveryRetryDelaysMs: [1000, 2000],
    ...overrides,
  };
}
