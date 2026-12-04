/**
 * bond-orchestrator CLI: binary commands for running and integrating bond-orchestrator.
 * Subcommands:
 *   - start: start orchestrator in the foreground (default data dir ~/.bond-app).
 *   - install: install layout, mods and themes into herdr-app (~/.config/herdr-app).
 *   - open: open herdr-app and switch to the bond layout.
 *   - status: check health of orchestrator and integration status.
 *   - --version, --help.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { bootstrap } from './index.ts';
import type { ServerHooks } from './server/app.ts';
import { MIN_HC_VERSION, MIN_HERDR_APP_VERSION } from './runner/hc-client.ts';
import { install, parseInstallArgs, removeLauncher } from '../scripts/app-install.ts';
import { runDoctor, type DoctorDeps, type DoctorReport } from './core/doctor.ts';
import { collectDiagnosis, ISSUE_REPO } from './core/diagnose.ts';
import { inspectCleanup, runCleanup, type CleanupReport, type CleanupResult } from './core/cleanup.ts';
import { DockerClient } from './runner/docker-client.ts';
import {
  maybeHandleFirstRun,
  runSetup,
  runUninstall,
  runUpdate,
  warnFirstRunIfNeeded,
  type SetupDeps,
} from './core/setup-install.ts';
import {
  getServiceStatus,
  installService,
  restartService,
  startService,
  stopService,
  uninstallService,
  type ServiceAction,
  type ServiceDeps,
} from './core/service.ts';
import { defaultDataDir, defaultHerdrAppHome, defaultLauncherDataHome, defaultLocalBinDir } from './core/paths.ts';
import { restrictPathSync } from './core/permissions.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
export const VERSION = pkgJson.version as string;

export function findExecutable(
  name: string,
  customPath?: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const pathEnv = customPath ?? process.env.PATH ?? '';
  const candidates =
    platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(name)
      ? [`${name}.exe`, `${name}.cmd`, name]
      : [name];
  const mode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        fs.accessSync(full, mode);
        const st = fs.statSync(full);
        if (st.isFile()) return full;
      } catch {
        // not executable or does not exist
      }
    }
  }
  return null;
}

export function checkHttpHealth(
  host: string,
  port: number,
  timeoutMs = 1500
): Promise<{ ok: boolean; statusCode?: number; data?: any }> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: '/health',
        headers: { Host: `${host}:${port}` },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              resolve({ ok: true, statusCode: 200, data: JSON.parse(body) });
            } catch {
              resolve({ ok: true, statusCode: 200 });
            }
          } else {
            resolve({ ok: false, statusCode: res.statusCode });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.on('error', () => {
      resolve({ ok: false });
    });
  });
}

export interface OpenOptions {
  home?: string | null;
  timeoutMs?: number;
  herdrAppBin?: string | null;
}

export async function openHerdrApp(opts: OpenOptions = {}): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.home) {
    env.HERDR_APP_HOME = opts.home;
  }
  const herdrApp =
    opts.herdrAppBin ||
    findExecutable('herdr-app') ||
    findExecutable('herdr-app', defaultLocalBinDir());
  if (!herdrApp) {
    throw new Error('herdr-app not found on PATH');
  }

  const isRunning = () => {
    try {
      execFileSync(herdrApp, ['status'], { env, stdio: 'ignore', timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  };

  if (!isRunning()) {
    const child = spawn(herdrApp, [], {
      env,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    const start = Date.now();
    const timeout = opts.timeoutMs ?? 10_000;
    let up = false;
    while (Date.now() - start < timeout) {
      await new Promise((r) => setTimeout(r, 200));
      if (isRunning()) {
        up = true;
        break;
      }
    }
    if (!up) {
      throw new Error('Timed out waiting for herdr-app window to start');
    }
  }

  try {
    execFileSync(herdrApp, ['do', 'layout.switch', '--name', 'bond'], {
      env,
      stdio: 'pipe',
      timeout: 10_000,
    });
  } catch (err: any) {
    const msg = err?.stderr?.toString()?.trim() || err?.message || String(err);
    throw new Error(`Failed to switch layout to bond: ${msg}`);
  }
}

export interface StatusOptions {
  port: number;
  host: string;
  dataDir: string;
  home: string;
  timeoutMs?: number;
  herdrAppBin?: string | null;
}

export interface StatusResult {
  running: boolean;
  url: string;
  dataDir: string;
  herdrAppHome: string;
  layoutInstalled: boolean;
  modsInstalled: boolean;
  themesInstalled: boolean;
  herdrAppOpen: boolean;
  health?: any;
}

export async function queryStatus(opts: StatusOptions): Promise<StatusResult> {
  const url = `http://${opts.host}:${opts.port}`;
  let running = false;
  let health: any = undefined;

  try {
    const res = await checkHttpHealth(opts.host, opts.port, opts.timeoutMs ?? 1500);
    if (res.ok) {
      running = true;
      health = res.data;
    }
  } catch {
    running = false;
  }

  const layoutInstalled = fs.existsSync(path.join(opts.home, 'layouts', 'bond.json'));
  const modsInstalled = fs.existsSync(path.join(opts.home, 'mods', 'bond-board', '.bond-app'));
  const themesInstalled = fs.existsSync(path.join(opts.home, 'themes', 'bond-dark.json'));

  let herdrAppOpen = false;
  const herdrApp = opts.herdrAppBin || findExecutable('herdr-app');
  if (herdrApp) {
    try {
      execFileSync(herdrApp, ['status'], {
        env: { ...process.env, HERDR_APP_HOME: opts.home },
        stdio: 'ignore',
        timeout: 2000,
      });
      herdrAppOpen = true;
    } catch {
      herdrAppOpen = false;
    }
  }

  return {
    running,
    url,
    dataDir: opts.dataDir,
    herdrAppHome: opts.home,
    layoutInstalled,
    modsInstalled,
    themesInstalled,
    herdrAppOpen,
    health,
  };
}

/**
 * «Reiniciar orquestador»: start this same command again, detached, with the same argv,
 * execArgv and environment (so RUNNER_IMAGE, --port and --data-dir survive). Its output
 * goes to <data dir>/orchestrator.log: the terminal that started us may be gone.
 */
export function relaunchSelf(dataDir: string, spawnFn: typeof spawn = spawn): number | undefined {
  fs.mkdirSync(dataDir, { recursive: true });
  const logPath = path.join(dataDir, 'orchestrator.log');
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    restrictPathSync(logPath, 0o600);
  } catch {
    // ignore permission errors
  }
  try {
    const child = spawnFn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: process.env,
      cwd: process.cwd(),
    });
    child.unref();
    console.log(`[bond-orchestrator] Restarting in the background (pid ${child.pid}); log: ${logPath}`);
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

/** Append console.log/error/warn to <dataDir>/orchestrator.log as well (0600); never throws. */
export function teeConsoleToLog(dataDir: string): void {
  const logPath = path.join(dataDir, 'orchestrator.log');
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(logPath, `\n[bond-orchestrator] ${new Date().toISOString()} started by hand (bond-orchestrator start)\n`, { mode: 0o600 });
  } catch {
    return;
  }
  for (const level of ['log', 'error', 'warn'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      try {
        const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack ?? a.message : JSON.stringify(a))).join(' ');
        fs.appendFileSync(logPath, `${text}\n`);
      } catch {}
    };
  }
}

export async function handleStart(
  args: string[],
  bootstrapFn: (overrides?: any, hooks?: ServerHooks) => Promise<{ server: any; orchestrator: any; port: number }> = bootstrap,
  relaunchFn: (dataDir: string) => unknown = relaunchSelf,
  setupDeps?: SetupDeps
): Promise<number> {
  const overrides: Record<string, any> = {};
  // Started by the user service itself (its unit/plist/task passes --as-service; launchd also
  // names the job in XPC_SERVICE_NAME, for plists from before the flag): the service being
  // «active» is this very process, not another one on the port (issue #5).
  let asService = /(^|\.)bond-app\.|bond-labs-hq\.orchestrator/.test(process.env.XPC_SERVICE_NAME ?? '');
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--as-service') {
      asService = true;
    } else if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      overrides.port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      overrides.host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      overrides.dataDir = path.resolve(v);
    } else if (arg === '-h' || arg === '--help') {
      printStartHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for start`);
    }
  }

  const isTTY = setupDeps?.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (isTTY) {
    const firstRun = await maybeHandleFirstRun({
      fromStart: true,
      dataDir: overrides.dataDir,
      deps: setupDeps,
    });
    if (firstRun.ranSetup && !firstRun.setupOk) {
      return 1;
    }
  } else {
    warnFirstRunIfNeeded({ dataDir: overrides.dataDir, deps: setupDeps });
  }

  const startPort = overrides.port ?? parseInt(process.env.BOND_APP_PORT || '6969', 10);
  const startHost = overrides.host ?? process.env.BOND_APP_HOST ?? '127.0.0.1';
  const startDataDir =
    overrides.dataDir ?? process.env.BOND_APP_DATA_DIR ?? defaultDataDir();

  if (bootstrapFn === bootstrap || setupDeps?.serviceDeps || setupDeps?.checkHealth) {
    const svcStatus = await getServiceStatus({
      port: startPort,
      host: startHost,
      dataDir: startDataDir,
      deps: setupDeps?.serviceDeps,
    });
    if (svcStatus.active && !asService) {
      console.error(
        `bond-orchestrator: port ${startPort} is already in use by the bond-orchestrator user service (${svcStatus.serviceName}).`
      );
      console.error('Stop it first with: bond-orchestrator service stop');
      return 1;
    }

    const checkHealthFn = setupDeps?.checkHealth ?? checkHttpHealth;
    const existingHealth = await checkHealthFn(startHost, startPort, 1000).catch(() => ({ ok: false }));
    if (existingHealth.ok) {
      console.error(
        `bond-orchestrator: port ${startPort} is already in use by a running orchestrator at http://${startHost}:${startPort}.`
      );
      return 1;
    }
  }

  // Started by hand — or as a Windows scheduled task (unlike launchd/systemd, schtasks does not
  // capture stdout/stderr into orchestrator.log): copy output to <data dir>/orchestrator.log
  // so bond-orchestrator diagnose sees it (issue #8, #11).
  if ((!asService || process.platform === 'win32') && bootstrapFn === bootstrap) teeConsoleToLog(startDataDir);

  return new Promise<number>((resolve, reject) => {
    let shuttingDown = false;
    let restartRequested = false;
    let serverInstance: any = null;
    let orchestratorInstance: any = null;
    let bootstrapPromise: Promise<{ server: any; orchestrator: any }> | null = null;

    const cleanupListeners = () => {
      process.removeListener('SIGINT', sigintHandler);
      process.removeListener('SIGTERM', sigtermHandler);
    };

    const shutdown = async (sig: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      cleanupListeners();
      console.log(`\n[bond-orchestrator] Received ${sig}, stopping orchestrator...`);
      if (bootstrapPromise && (!serverInstance || !orchestratorInstance)) {
        try {
          const res = await bootstrapPromise;
          serverInstance = res.server;
          orchestratorInstance = res.orchestrator;
        } catch {
          // ignore bootstrap failure if interrupted by signal
        }
      }
      try {
        if (serverInstance) {
          await new Promise<void>((r) => {
            serverInstance.close(() => r());
            // Keep-alive connections (the mods poll) would hold close() open.
            serverInstance.closeAllConnections?.();
          });
        }
      } catch (err: any) {
        console.warn(`[bond-orchestrator] Error closing HTTP server: ${err?.message || err}`);
      }
      try {
        if (orchestratorInstance) {
          await orchestratorInstance.stop();
        }
      } catch (err: any) {
        console.warn(`[bond-orchestrator] Error stopping orchestrator: ${err?.message || err}`);
      }
      console.log('[bond-orchestrator] Orchestrator stopped cleanly.');
      if (restartRequested) {
        const dataDir = orchestratorInstance?.config?.dataDir
          || overrides.dataDir
          || defaultDataDir();
        try {
          relaunchFn(dataDir);
        } catch (err: any) {
          console.error(`[bond-orchestrator] Could not restart: ${err?.message || err}`);
          resolve(1);
          return;
        }
      }
      resolve(0);
    };

    const sigintHandler = () => { void shutdown('SIGINT'); };
    const sigtermHandler = () => { void shutdown('SIGTERM'); };

    process.once('SIGINT', sigintHandler);
    process.once('SIGTERM', sigtermHandler);

    const hooks: ServerHooks = {
      onRestart: () => {
        restartRequested = true;
        void shutdown('restart request');
      },
    };
    bootstrapPromise = bootstrapFn(overrides, hooks);
    bootstrapPromise
      .then(({ server, orchestrator }) => {
        serverInstance = server;
        orchestratorInstance = orchestrator;
      })
      .catch((err) => {
        if (!shuttingDown) {
          cleanupListeners();
          reject(err);
        }
      });
  });
}

export async function handleInstall(args: string[]): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    printInstallHelp();
    return 0;
  }

  if (args.includes('--remove-launcher')) {
    const dataHome = defaultLauncherDataHome();
    const { removed, kept } = removeLauncher(dataHome);
    console.log(
      removed.length
        ? `bond-orchestrator: launcher removed:\n  ${removed.join('\n  ')}`
        : 'bond-orchestrator: no bond launcher to remove'
    );
    if (kept.length) console.log(`  kept (edited, or not bond-orchestrator's):\n  ${kept.join('\n  ')}`);
    return 0;
  }

  const opts = parseInstallArgs(args);
  const res = install(opts);
  console.log(`bond-orchestrator: installed in ${res.home}`);
  console.log(`  layout: ${res.layout}`);
  console.log(`  mods: ${res.mods.join(', ')}`);
  console.log(`  themes: ${res.themes.join(', ')}`);
  if (res.launcher) {
    console.log(`  launcher «bond»: ${res.launcher.desktop}`);
  }
  console.log(
    `  herdr-app ${res.versions.herdrApp ?? '?'} (min ${MIN_HERDR_APP_VERSION}), hc ${res.versions.hc ?? '?'} (min ${MIN_HC_VERSION})`
  );
  if (res.checked.length) console.log(`  herdr-app check passed: ${res.checked.join(', ')}`);
  console.log('  Switch to it in herdr-app with ctrl-shift-l, or: herdr-app do layout.switch --name bond');
  return 0;
}

export async function handleOpen(args: string[]): Promise<number> {
  let home: string | null = null;
  let timeoutMs = 10_000;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '--timeout') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--timeout requires a value');
      timeoutMs = parseInt(v, 10);
    } else if (arg === '-h' || arg === '--help') {
      printOpenHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for open`);
    }
  }

  await openHerdrApp({ home, timeoutMs });
  console.log('bond-orchestrator: opened herdr-app with layout bond');
  return 0;
}

export async function handleStatus(args: string[]): Promise<number> {
  let port = parseInt(process.env.BOND_APP_PORT || '6969', 10);
  let host = process.env.BOND_APP_HOST || '127.0.0.1';
  let dataDir = defaultDataDir();
  let home = defaultHerdrAppHome();
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printStatusHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for status`);
    }
  }

  const res = await queryStatus({ port, host, dataDir, home });

  if (json) {
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }

  if (res.running) {
    console.log(`bond-orchestrator: running (${res.url})`);
  } else {
    console.log('bond-orchestrator: stopped');
  }
  console.log(`  data dir: ${res.dataDir}`);
  console.log(`  herdr-app home: ${res.herdrAppHome}`);
  console.log(`  layout: ${res.layoutInstalled ? 'installed' : 'not installed'}`);
  console.log(`  mods: ${res.modsInstalled ? 'installed' : 'not installed'}`);
  console.log(`  themes: ${res.themesInstalled ? 'installed' : 'not installed'}`);
  console.log(`  herdr-app window: ${res.herdrAppOpen ? 'open' : 'not open'}`);

  return res.running ? 0 : 1;
}

/**
 * `bond-orchestrator diagnose [--out <file.zip>] [--issue [--yes]]`: the logs, doctor, versions, the
 * service and the last runs in a zip without secrets (works with the orchestrator down).
 * `--issue` shows what it will send and, once confirmed, opens an issue in bond-labs-hq/bond-orchestrator
 * with gh; the zip is attached by the person (GitHub's API cannot attach files).
 */
export function revealIssueAndZipCommands(
  url: string,
  zipPath: string,
  platform: NodeJS.Platform = process.platform
): Array<{ cmd: string; args: string[] }> {
  const cmds: Array<{ cmd: string; args: string[] }> = [];
  if (/^https?:\/\//i.test(url)) {
    if (platform === 'win32') cmds.push({ cmd: 'cmd', args: ['/c', 'start', '', url] });
    else if (platform === 'darwin') cmds.push({ cmd: 'open', args: [url] });
    else cmds.push({ cmd: 'xdg-open', args: [url] });
  }
  if (platform === 'win32') {
    cmds.push({ cmd: 'explorer', args: [`/select,${path.win32.resolve(zipPath)}`] });
  } else if (platform === 'darwin') {
    cmds.push({ cmd: 'open', args: ['-R', zipPath] });
  } else {
    cmds.push({ cmd: 'xdg-open', args: [path.dirname(zipPath)] });
  }
  return cmds;
}

export async function handleDiagnose(args: string[]): Promise<number> {
  let dataDir = defaultDataDir();
  let home = defaultHerdrAppHome();
  let port = parseInt(process.env.BOND_APP_PORT || '6969', 10);
  let host = process.env.BOND_APP_HOST || '127.0.0.1';
  let out: string | null = null;
  let issue = false;
  let yes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error(`${arg} requires a value`);
      return v;
    };
    if (arg === '--data-dir') dataDir = path.resolve(value());
    else if (arg === '--home') home = path.resolve(value());
    else if (arg === '--port') port = parseInt(value(), 10);
    else if (arg === '--host') host = value();
    else if (arg === '--out') out = path.resolve(value());
    else if (arg === '--issue') issue = true;
    else if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: bond-orchestrator diagnose [--out <file.zip>] [--issue [--yes]] [--data-dir <dir>] [--home <dir>]

Zips the orchestrator and herdr-app logs, bond-orchestrator doctor, versions (bond, hc, herdr-app,
docker), the user service and the last runs, with tokens and credentials replaced by ***.
--issue shows the summary it will send and opens an issue in ${ISSUE_REPO} with gh; then
drag the zip into the issue.`);
      return 0;
    } else throw new Error(`unknown option '${arg}' for diagnose`);
  }

  console.log('Recogiendo el diagnóstico (doctor, versiones, logs)…');
  const report = await runDoctor({ port, host, dataDir, home });
  let service: { status: string; unitPath: string | null } | undefined;
  try {
    const st = await getServiceStatus({ dataDir });
    service = { status: JSON.stringify(st, null, 2), unitPath: st.unitPath };
  } catch {}
  const d = await collectDiagnosis({ dataDir, herdrAppHome: home, doctorJson: JSON.stringify(report, null, 2), service, version: VERSION });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const zipPath = out ?? path.join(dataDir, 'diagnostics', `bond-orchestrator-diagnose-${stamp}.zip`);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(zipPath, d.zip, { mode: 0o600 });
  console.log(`\nZip: ${zipPath}`);
  console.log(`Contiene: ${d.files.join(', ')}`);
  console.log('Tokens y credenciales sustituidos por ***. Revísalo antes de compartirlo si quieres.');
  if (!issue) return 0;

  const auth = await new Promise<boolean>((resolve) => {
    const child = spawn('gh', ['auth', 'status'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
  if (!auth) {
    console.error(`\nPara abrir la issue hace falta gh con sesión (gh auth login). Mientras, abre una a mano en https://github.com/${ISSUE_REPO}/issues/new y adjunta el zip.`);
    return 1;
  }
  const firstFail = report.checks.find((c) => c.status === 'fail') ?? report.checks.find((c) => c.status === 'warn');
  const title = `Diagnóstico: ${firstFail ? `${firstFail.name} — ${firstFail.detail}`.slice(0, 90) : 'informe'} (bond-orchestrator ${VERSION}, ${report.platform})`;
  console.log(`\n--- Se abrirá esta issue en ${ISSUE_REPO} ---\nTítulo: ${title}\n\n${d.summary}\n--- fin ---\n`);
  if (!yes) {
    process.stdout.write('¿La abro? [s/N] ');
    const answer = await new Promise<string>((resolve) => {
      process.stdin.resume();
      process.stdin.once('data', (b) => { process.stdin.pause(); resolve(String(b).trim().toLowerCase()); });
    });
    if (!['s', 'si', 'sí', 'y', 'yes'].includes(answer)) {
      console.log('No se ha abierto nada. El zip queda en', zipPath);
      return 0;
    }
  }
  const bodyFile = path.join(path.dirname(zipPath), `issue-${stamp}.md`);
  fs.writeFileSync(bodyFile, d.summary, { mode: 0o600 });
  const url = await new Promise<string | null>((resolve) => {
    let outText = '';
    const child = spawn('gh', ['issue', 'create', '-R', ISSUE_REPO, '--title', title, '--body-file', bodyFile], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', (b) => { outText += String(b); });
    child.on('error', () => resolve(null));
    child.on('exit', (code) => resolve(code === 0 ? (/https:\/\/\S+/.exec(outText)?.[0] ?? outText.trim()) : null));
  });
  if (!url) {
    console.error('gh no pudo abrir la issue. El zip queda en', zipPath);
    return 1;
  }
  console.log(`\nIssue abierta: ${url}`);
  console.log(`Ahora arrastra el zip a un comentario de la issue (GitHub no deja adjuntarlo por API):\n  ${zipPath}`);
  for (const { cmd, args: cmdArgs } of revealIssueAndZipCommands(url, zipPath)) {
    try {
      const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch {
      // best-effort: headless / no GUI
    }
  }
  return 0;
}

export async function handleClean(args: string[]): Promise<number> {
  let dryRun = false;
  let includeDanglingImages = false;
  let allInstances = false;
  let json = false;
  let port = parseInt(process.env.BOND_APP_PORT || '6969', 10);
  let host = process.env.BOND_APP_HOST || '127.0.0.1';
  let dataDir = process.env.BOND_APP_DATA_DIR ? path.resolve(process.env.BOND_APP_DATA_DIR) : defaultDataDir();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error(`${arg} requires a value`);
      return v;
    };
    if (arg === '--dry-run' || arg === '-n') dryRun = true;
    else if (arg === '--images') includeDanglingImages = true;
    else if (arg === '--all-instances') allInstances = true;
    else if (arg === '--json') json = true;
    else if (arg === '--port') port = parseInt(value(), 10);
    else if (arg === '--host') host = value();
    else if (arg === '--data-dir') dataDir = path.resolve(value());
    else if (arg === '-h' || arg === '--help') {
      printCleanHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for clean`);
    }
  }

  let token: string | null = null;
  try {
    token = fs.readFileSync(path.join(dataDir, 'api.token'), 'utf8').trim() || null;
  } catch {
    token = null;
  }

  let report: CleanupReport | null = null;
  let result: CleanupResult | null = null;
  let viaOrchestrator = false;

  if (token) {
    try {
      const url = dryRun
        ? `http://${host}:${port}/api/v1/cleanup?all_instances=${allInstances ? '1' : '0'}`
        : `http://${host}:${port}/api/v1/cleanup`;
      const res = await fetch(url, {
        method: dryRun ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: dryRun ? undefined : JSON.stringify({ include_dangling_images: includeDanglingImages, all_instances: allInstances }),
      });
      if (res.ok) {
        const data = await res.json();
        if (dryRun) report = data as CleanupReport;
        else result = data as CleanupResult;
        viaOrchestrator = true;
      }
    } catch {
      // Orchestrator not reachable; fall back to standalone Docker/dataDir cleanup.
    }
  }

  if (!viaOrchestrator) {
    const dockerClient = new DockerClient();
    const ctx = {
      dockerClient,
      dataDir,
      protectedRunIds: new Set<string>(),
      allInstances,
    };
    if (dryRun) {
      report = await inspectCleanup(ctx);
    } else {
      result = await runCleanup({ ...ctx, includeDanglingImages });
    }
  }

  if (json) {
    console.log(JSON.stringify(dryRun ? report : result, null, 2));
    return result && result.errors.length > 0 ? 1 : 0;
  }

  if (dryRun && report) {
    console.log('bond-orchestrator clean (dry-run)');
    console.log(`  contenedores huérfanos: ${report.containers.length}`);
    console.log(`  volúmenes huérfanos:    ${report.volumes.length}`);
    console.log(`  redes huérfanas:        ${report.networks.length}`);
    console.log(`  capturas de runs:       ${report.captures.length}`);
    console.log(`  imágenes <none>:        ${report.dangling_images}`);
    return 0;
  }

  if (result) {
    const r = result.removed;
    console.log('bond-orchestrator clean');
    console.log(`  contenedores eliminados: ${r.containers}`);
    console.log(`  volúmenes eliminados:    ${r.volumes}`);
    console.log(`  redes eliminadas:        ${r.networks}`);
    console.log(`  máquinas hc eliminadas:  ${r.machines}`);
    console.log(`  capturas eliminadas:     ${r.captures}`);
    if (includeDanglingImages) {
      console.log(`  imágenes <none> pruned:  ${r.dangling_images}`);
    }
    if (result.errors.length > 0) {
      for (const e of result.errors) console.error(`  error: ${e}`);
      return 1;
    }
  }
  return 0;
}

export async function handleDoctor(args: string[], deps?: DoctorDeps): Promise<number> {
  let port = parseInt(process.env.BOND_APP_PORT || '6969', 10);
  let host = process.env.BOND_APP_HOST || '127.0.0.1';
  let dataDir = defaultDataDir();
  let home = defaultHerdrAppHome();
  let runnerImage: string | undefined = undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '--image') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--image requires a value');
      runnerImage = v;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printDoctorHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for doctor`);
    }
  }

  const report: DoctorReport = await runDoctor({ port, host, dataDir, home, runnerImage, deps });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  console.log(`bond-orchestrator doctor (${report.platform})`);
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✗';
    console.log(`  ${icon} ${c.name}: ${c.detail}`);
    if (c.fix) {
      console.log(`    fix: ${c.fix}`);
    }
  }
  console.log(`Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail`);

  return report.ok ? 0 : 1;
}

export async function handleSetup(args: string[], deps?: SetupDeps): Promise<number> {
  let yes = false;
  let noLauncher = false;
  let noService = false;
  let dryRun = false;
  let port: number | undefined = undefined;
  let host: string | undefined = undefined;
  let dataDir: string | undefined = undefined;
  let home: string | undefined = undefined;
  let runnerImage: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--yes' || arg === '-y') {
      yes = true;
    } else if (arg === '--no-launcher') {
      noLauncher = true;
    } else if (arg === '--no-service') {
      noService = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '--image') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--image requires a value');
      runnerImage = v;
    } else if (arg === '-h' || arg === '--help') {
      printSetupHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for setup`);
    }
  }

  const res = await runSetup({
    yes,
    noLauncher,
    noService,
    dryRun,
    port,
    host,
    dataDir,
    home,
    runnerImage,
    deps,
  });
  return res.ok ? 0 : 1;
}

export async function handleUpdate(args: string[], deps?: SetupDeps): Promise<number> {
  let dryRun = false;
  let port: number | undefined = undefined;
  let host: string | undefined = undefined;
  let dataDir: string | undefined = undefined;
  let home: string | undefined = undefined;
  let runnerImage: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '--image') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--image requires a value');
      runnerImage = v;
    } else if (arg === '-h' || arg === '--help') {
      printUpdateHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for update`);
    }
  }

  const res = await runUpdate({ dryRun, port, host, dataDir, home, runnerImage, deps });
  return res.ok ? 0 : 1;
}

export async function handleUninstall(args: string[], deps?: SetupDeps): Promise<number> {
  let purge = false;
  let yes = false;
  let dryRun = false;
  let port: number | undefined = undefined;
  let host: string | undefined = undefined;
  let dataDir: string | undefined = undefined;
  let home: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--purge') {
      purge = true;
    } else if (arg === '--yes' || arg === '-y') {
      yes = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--home') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--home requires a value');
      home = path.resolve(v);
    } else if (arg === '-h' || arg === '--help') {
      printUninstallHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for uninstall`);
    }
  }

  const res = await runUninstall({ purge, yes, dryRun, port, host, dataDir, home, deps });
  return res.ok ? 0 : 1;
}

export async function handleService(args: string[], deps?: ServiceDeps): Promise<number> {
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    printServiceHelp();
    return 0;
  }

  const sub = args[0] as ServiceAction;
  const validActions: ServiceAction[] = ['status', 'install', 'start', 'stop', 'restart', 'uninstall'];
  if (!validActions.includes(sub)) {
    throw new Error(`unknown service action '${args[0]}' (expected: ${validActions.join('|')})`);
  }

  let port: number | undefined = undefined;
  let host: string | undefined = undefined;
  let dataDir: string | undefined = undefined;
  let runnerImage: string | undefined = undefined;
  let serviceName: string | undefined = undefined;
  let json = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--port requires a value');
      port = parseInt(v, 10);
    } else if (arg === '--host') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--host requires a value');
      host = v;
    } else if (arg === '--data-dir') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--data-dir requires a value');
      dataDir = path.resolve(v);
    } else if (arg === '--image') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--image requires a value');
      runnerImage = v;
    } else if (arg === '--name') {
      const v = args[++i];
      if (!v || v.startsWith('--')) throw new Error('--name requires a value');
      serviceName = v;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printServiceHelp();
      return 0;
    } else {
      throw new Error(`unknown option '${arg}' for service ${sub}`);
    }
  }

  const opts = { port, host, dataDir, runnerImage, serviceName, deps };

  if (sub === 'status') {
    const st = await getServiceStatus(opts);
    if (json) {
      console.log(JSON.stringify(st, null, 2));
      return st.supported && st.active ? 0 : 1;
    }
    console.log(`bond-orchestrator service (${st.manager}): ${st.detail}`);
    if (st.unitPath) console.log(`  unit: ${st.unitPath}`);
    console.log(`  installed: ${st.installed ? 'yes' : 'no'}, active: ${st.active ? 'yes' : 'no'}`);
    return st.supported && st.active ? 0 : 1;
  }

  const actionMap = {
    install: installService,
    start: startService,
    stop: stopService,
    restart: restartService,
    uninstall: uninstallService,
  } as const;

  const res = await actionMap[sub](opts);
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.ok) {
    console.log(`bond-orchestrator service ${sub}: ${res.detail}`);
  } else {
    console.error(`bond-orchestrator service ${sub}: ${res.detail}`);
  }
  return res.ok ? 0 : 1;
}

export function printHelp(): void {
  console.log(`Usage: bond-orchestrator <command> [options]

Commands:
  setup     Check requirements, install binaries/mods, prepare ~/.bond-app and open herdr-app
  update    Update bond-orchestrator and bond via npm, reinstall mods, restart service and check image
  uninstall Remove service, bond-orchestrator mods/layout/themes and launcher (data only with --purge)
  service   Manage the orchestrator user service (status|install|start|stop|restart|uninstall)
  start     Run the orchestrator in the foreground (default data dir: ~/.bond-app)
  install   Install bond layout, mods and themes into herdr-app
  open      Open herdr-app and switch to the bond layout
  status    Check the status of the orchestrator and herdr-app integration
  doctor    Diagnose requirements, binaries, mods, data dir, orchestrator and image
  clean     Remove orphaned bond-orchestrator containers, volumes, networks and captures
  diagnose  Zip logs and diagnostics (no secrets) to report a problem; --issue opens a GitHub issue

Options:
  -v, --version  Show version number
  -h, --help     Show help
`);
}

function printStartHelp(): void {
  console.log(`Usage: bond-orchestrator start [options]

Run the local orchestrator in the foreground.

Options:
  --port <port>      HTTP port to listen on (default: 6969 or $BOND_APP_PORT)
  --host <host>      Loopback interface to bind to (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory for database and token (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --as-service       Started by the user service itself (its unit, plist or task passes it)
  -h, --help         Show this help
`);
}

function printInstallHelp(): void {
  console.log(`Usage: bond-orchestrator install [options]

Install bond layout, mods and themes into herdr-app.

Options:
  --home <dir>          Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --api <url>           Orchestrator API URL (default: http://127.0.0.1:6969/api/v1)
  --token-file <path>   Path to the 0600 token file (default: <data-dir>/token)
  --check               Run herdr-app check on each installed mod
  --skip-version-check  Skip herdr-app and hc minimum version verification
  --force               Overwrite existing layout or themes even if modified
  --launcher            Install desktop launcher (.desktop file and icons in XDG data dir)
  --remove-launcher     Remove desktop launcher installed by bond-orchestrator
  -h, --help            Show this help
`);
}

function printOpenHelp(): void {
  console.log(`Usage: bond-orchestrator open [options]

Open herdr-app (if not running) and switch to the bond layout.

Options:
  --home <dir>      Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --timeout <ms>    Timeout in milliseconds waiting for herdr-app to open (default: 10000)
  -h, --help        Show this help
`);
}

function printStatusHelp(): void {
  console.log(`Usage: bond-orchestrator status [options]

Check the status of the orchestrator and herdr-app integration.
Exits 0 if running (or if --json is used), 1 if stopped or on error.

Options:
  --port <port>      Orchestrator port to query (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host to query (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --home <dir>       Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --json             Output status in JSON format (always exits 0 if query succeeds)
  -h, --help         Show this help
`);
}

function printCleanHelp(): void {
  console.log(`Usage: bond-orchestrator clean [options]

Remove orphaned bond-orchestrator Docker containers, dangling volumes, networks and old captures.

Options:
  -n, --dry-run      Show what would be removed without deleting anything
  --images           Also prune dangling (<none>) Docker images
  --all-instances    Also clean resources from other bond-orchestrator instances
  --port <port>      Orchestrator port (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --json             Output JSON
  -h, --help         Show this help
`);
}

function printDoctorHelp(): void {
  console.log(`Usage: bond-orchestrator doctor [options]

Diagnose environment requirements without modifying anything.
Exits 0 if no essential check fails, 1 otherwise.

Options:
  --port <port>      Orchestrator port to query (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host to query (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --home <dir>       Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --image <name>     Runner image name (default: bond-app-runner:p5 or $RUNNER_IMAGE)
  --json             Output report in JSON format
  -h, --help         Show this help
`);
}

function printSetupHelp(): void {
  console.log(`Usage: bond-orchestrator setup [options]

Idempotent installer: checks Node and Docker, installs/updates herdr-app and hc
(with sha256 verification), installs bond CLI and bond-orchestrator, installs layout/mods/themes,
prepares ~/.bond-app and token, checks runner image, opens herdr-app and writes setup.json.

Options:
  --yes, -y          Accept defaults without interactive prompts (installs desktop launcher and user service)
  --no-launcher      Skip installing the desktop launcher
  --no-service       Skip installing the orchestrator user service (run manually with bond-orchestrator start)
  --dry-run          Show what would be done without modifying anything
  --port <port>      Orchestrator port (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --home <dir>       Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --image <name>     Runner image name (default: bond-app-runner:p5 or $RUNNER_IMAGE)
  -h, --help         Show this help
`);
}

function printUpdateHelp(): void {
  console.log(`Usage: bond-orchestrator update [options]

Update bond-orchestrator and bond via npm (public registry), reinstall layout/mods/themes,
restart the user service if installed, and warn if the runner image recipe is outdated.

Options:
  --dry-run          Show what would be done without modifying anything
  --port <port>      Orchestrator port (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --home <dir>       Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  --image <name>     Runner image name (default: bond-app-runner:p5 or $RUNNER_IMAGE)
  -h, --help         Show this help
`);
}

function printUninstallHelp(): void {
  console.log(`Usage: bond-orchestrator uninstall [options]

Remove the orchestrator user service, bond-orchestrator's layout/mods/themes and desktop launcher.
Preserves ~/.bond-app unless --purge is given. Never uninstalls herdr-app, hc or bond.

Options:
  --purge            Also remove ~/.bond-app (database, token and credentials)
  --yes, -y          Confirm --purge without prompting
  --dry-run          Show what would be done without modifying anything
  --port <port>      Orchestrator port (default: 6969 or $BOND_APP_PORT)
  --host <host>      Orchestrator host (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --home <dir>       Target herdr-app config directory (default: ~/.config/herdr-app or $HERDR_APP_HOME)
  -h, --help         Show this help
`);
}

function printServiceHelp(): void {
  console.log(`Usage: bond-orchestrator service <action> [options]

Manage the orchestrator user service (systemd --user on Linux, launchd on macOS).

Actions:
  status      Show service installation and running state
  install     Write unit/plist file, enable and start the service
  start       Start the installed service
  stop        Stop the running service
  restart     Restart the service
  uninstall   Stop, disable and remove the unit/plist file

Options:
  --port <port>      Orchestrator port (default: 6969 or $BOND_APP_PORT)
  --host <host>      Loopback host to bind to (default: 127.0.0.1 or $BOND_APP_HOST)
  --data-dir <path>  Data directory (default: ~/.bond-app or $BOND_APP_DATA_DIR)
  --image <name>     Runner image name to store in service environment ($RUNNER_IMAGE)
  --name <name>      Custom unit/label name (default: bond-orchestrator / io.github.bond-labs-hq.orchestrator)
  --json             Output result in JSON format
  -h, --help         Show this help
`);
}

export async function runCli(argv: string[], setupDeps?: SetupDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd) {
    printHelp();
    const firstRun = await maybeHandleFirstRun({ fromStart: false, deps: setupDeps });
    return firstRun.setupOk ? 0 : 1;
  }
  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return 0;
  }
  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    console.log(VERSION);
    return 0;
  }

  switch (cmd) {
    case 'setup':
      return await handleSetup(rest, setupDeps);
    case 'update':
      return await handleUpdate(rest, setupDeps);
    case 'uninstall':
      return await handleUninstall(rest, setupDeps);
    case 'service':
      return await handleService(rest, setupDeps?.serviceDeps);
    case 'start':
      return await handleStart(rest, bootstrap, relaunchSelf, setupDeps);
    case 'install':
      return await handleInstall(rest);
    case 'open':
      return await handleOpen(rest);
    case 'status':
      return await handleStatus(rest);
    case 'doctor':
      return await handleDoctor(rest);
    case 'clean':
      return await handleClean(rest);
    case 'diagnose':
      return await handleDiagnose(rest);
    default:
      console.error(`bond-orchestrator: unknown command '${cmd}'\n`);
      printHelp();
      return 1;
  }
}
