import path from 'node:path';
import os from 'node:os';

export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  runnerImage: string;
  network: string;
  defaultTimeoutMinutes: number;
  defaultBudgetUsd: number;
  reconcileIntervalMs: number;
  watchdogIntervalMs: number;
  scratchDir: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const baseDir = process.env.BOND_APP_DATA_DIR || path.join(os.homedir(), '.bond-app');
  return {
    port: parseInt(process.env.BOND_APP_PORT || '3000', 10),
    host: process.env.BOND_APP_HOST || '127.0.0.1',
    dbPath: process.env.BOND_APP_DB_PATH || path.join(baseDir, 'bond-app.sqlite'),
    runnerImage: process.env.RUNNER_IMAGE || process.env.SPIKE_IMAGE || 'bond-app-spike:p0',
    network: process.env.RUNNER_NETWORK || 'bridge',
    defaultTimeoutMinutes: 20,
    defaultBudgetUsd: 1.0,
    reconcileIntervalMs: 5000,
    watchdogIntervalMs: 1000,
    scratchDir: process.env.BOND_APP_SCRATCH_DIR || (process.env.XDG_RUNTIME_DIR || os.tmpdir()),
    ...overrides,
  };
}
