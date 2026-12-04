import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { MIN_HC_VERSION, MIN_HERDR_APP_VERSION, compareVersions } from '../runner/hc-client.ts';
import { LABEL_RECIPE, runnerRecipeHash } from '../runner/image-builder.ts';
import { checkAppInstalled, type AppIntegrationCheckResult } from '../../scripts/app-install.ts';
import { checkHttpHealth } from '../cli.ts';
import { getServiceStatus, type ServiceDeps } from './service.ts';
import { defaultDataDir, defaultHerdrAppHome } from './paths.ts';
import { checkIcaclsOutput, currentWindowsUsername } from './permissions.ts';
import type { AzureLoginSummary } from '../types.ts';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export type DoctorPlatform = 'linux' | 'macos' | 'windows';

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorStatus;
  essential: boolean;
  detail: string;
  fix?: string;
  meta?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  platform: DoctorPlatform;
  checks: DoctorCheck[];
  summary: {
    ok: number;
    warn: number;
    fail: number;
  };
}

export interface CommandOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface SetupStateSummary {
  image?: { present: boolean; recipe?: string };
  recipe?: string;
}

export interface DoctorDeps {
  runCommand?: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
  checkHealth?: (host: string, port: number, timeoutMs?: number) => Promise<{ ok: boolean; statusCode?: number; data?: unknown }>;
  fetchSetupState?: (host: string, port: number, token: string, timeoutMs?: number) => Promise<SetupStateSummary | null>;
  /** Issue #4: the Azure session as the orchestrator sees it (GET /api/v1/settings/azure-login). */
  fetchAzureLogin?: (host: string, port: number, token: string, timeoutMs?: number) => Promise<AzureLoginSummary | null>;
  checkApp?: (home: string) => AppIntegrationCheckResult;
  getFreeSpaceBytes?: (targetPath: string) => number | null;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  username?: string;
  expectedRecipeHash?: () => string;
  serviceDeps?: ServiceDeps;
}

export interface DoctorOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  home?: string;
  runnerImage?: string;
  deps?: DoctorDeps;
}

export const MIN_DOCKER_FREE_BYTES = 4 * 1024 * 1024 * 1024; // ~4 GB for runner image

export function normalizePlatform(platform: NodeJS.Platform = process.platform): DoctorPlatform {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

export function readMinNodeVersion(root: string = repoRoot): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
    };
    const raw = pkg.engines?.node || '>=22.15.0';
    const m = /(\d+\.\d+\.\d+)/.exec(raw);
    return m ? m[1] : '22.15.0';
  } catch {
    return '22.15.0';
  }
}

export function readBondVersionFromEnv(root: string = repoRoot): string {
  try {
    const content = fs.readFileSync(path.join(root, 'runner', 'versions.env'), 'utf8');
    const m = /^BOND_VERSION=([^\s#]+)/m.exec(content);
    return m ? m[1].trim() : '1.16.8';
  } catch {
    return '1.16.8';
  }
}

async function defaultRunCommand(cmd: string, args: string[], timeoutMs = 10_000): Promise<CommandOutput> {
  try {
    const needsShell = process.platform === 'win32' && (cmd === 'npm' || cmd === 'bond' || cmd === 'bond-orchestrator');
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: needsShell,
    });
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

function defaultFetchSetupState(host: string, port: number, token: string, timeoutMs = 1500): Promise<SetupStateSummary | null> {
  return fetchApiJson<SetupStateSummary>(host, port, token, '/api/v1/setup', timeoutMs);
}

function defaultFetchAzureLogin(host: string, port: number, token: string, timeoutMs = 1500): Promise<AzureLoginSummary | null> {
  return fetchApiJson<AzureLoginSummary>(host, port, token, '/api/v1/settings/azure-login', timeoutMs);
}

function fetchApiJson<T>(
  host: string,
  port: number,
  token: string,
  apiPath: string,
  timeoutMs = 1500
): Promise<T | null> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: apiPath,
        headers: {
          Host: `${host}:${port}`,
          Authorization: `Bearer ${token}`,
        },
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
              resolve(JSON.parse(body) as T);
            } catch {
              resolve(null);
            }
          } else {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => {
      resolve(null);
    });
  });
}

function defaultGetFreeSpaceBytes(targetPath: string): number | null {
  try {
    let probe = targetPath;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const stat = fs.statfsSync(probe);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

function extractSemver(text: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(text);
  return m ? m[1] : null;
}

function formatGiB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function fixByPlatform(platform: DoctorPlatform, fixes: Record<DoctorPlatform, string>): string {
  return fixes[platform];
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const deps = options.deps ?? {};
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const checkHealth = deps.checkHealth ?? checkHttpHealth;
  const fetchSetupState = deps.fetchSetupState ?? defaultFetchSetupState;
  const fetchAzureLogin = deps.fetchAzureLogin ?? defaultFetchAzureLogin;
  const checkApp = deps.checkApp ?? checkAppInstalled;
  const getFreeSpaceBytes = deps.getFreeSpaceBytes ?? defaultGetFreeSpaceBytes;
  const platform = normalizePlatform(deps.platform ?? process.platform);

  const port = options.port ?? parseInt(process.env.BOND_APP_PORT || '6969', 10);
  const host = options.host ?? process.env.BOND_APP_HOST ?? '127.0.0.1';
  const rawPlatform = deps.platform ?? process.platform;
  const dataDir = options.dataDir ?? defaultDataDir({ platform: rawPlatform });
  const home = options.home ?? defaultHerdrAppHome({ platform: rawPlatform });
  const explicitImage = options.runnerImage;
  const runnerImage = explicitImage ?? (process.env.RUNNER_IMAGE || 'bond-app-runner:p5');

  const checks: DoctorCheck[] = [];

  // 1. Node.js
  const minNode = readMinNodeVersion();
  const nodeVer = (deps.nodeVersion ?? process.versions.node).replace(/^v/, '');
  const nodeOk = compareVersions(nodeVer, minNode) >= 0;
  checks.push({
    id: 'node',
    name: 'Node.js',
    status: nodeOk ? 'ok' : 'fail',
    essential: true,
    detail: nodeOk ? `v${nodeVer} (>= ${minNode})` : `v${nodeVer} < ${minNode}`,
    fix: nodeOk
      ? undefined
      : fixByPlatform(platform, {
          linux: `Install Node.js >= ${minNode} (e.g. nvm install 22 && nvm use 22, or via your distro package manager)`,
          macos: `Install Node.js >= ${minNode} (e.g. brew install node@22 or nvm install 22)`,
          windows: `Install Node.js >= ${minNode} (e.g. winget install OpenJS.NodeJS.LTS)`,
        }),
    meta: { version: nodeVer, min: minNode },
  });

  // 2. Docker (CLI, daemon without sudo, free space) & runner image pre-check
  const dockerVersionRes = await runCommand('docker', ['--version']);
  let dockerReady = false;
  let imageInspectRes: CommandOutput | null = null;
  if (!dockerVersionRes.ok) {
    checks.push({
      id: 'docker',
      name: 'Docker',
      status: 'fail',
      essential: true,
      detail: 'docker CLI not found',
      fix: fixByPlatform(platform, {
        linux: 'Install Docker Engine (https://docs.docker.com/engine/install/) and run: sudo usermod -aG docker $USER && newgrp docker',
        macos: 'Install Docker Desktop for Apple Silicon (brew install --cask docker)',
        windows: 'Install Docker Desktop for Windows with WSL2 (winget install Docker.DockerDesktop)',
      }),
    });
  } else {
    const dockerVer = extractSemver(dockerVersionRes.stdout) || dockerVersionRes.stdout.trim();
    const dockerInfoRes = await runCommand('docker', ['info', '--format', '{{.ServerVersion}}']);
    if (!dockerInfoRes.ok) {
      const errText = `${dockerInfoRes.stderr} ${dockerInfoRes.error ?? ''}`.toLowerCase();
      const permDenied = errText.includes('permission denied') || errText.includes('got permission denied');
      checks.push({
        id: 'docker',
        name: 'Docker',
        status: 'fail',
        essential: true,
        detail: permDenied
          ? `CLI ${dockerVer} installed, but daemon requires permissions (no sudo allowed)`
          : `CLI ${dockerVer} installed, but Docker daemon is not reachable`,
        fix: permDenied
          ? fixByPlatform(platform, {
              linux: 'Add your user to the docker group: sudo usermod -aG docker $USER && newgrp docker',
              macos: 'Restart Docker Desktop (open -a Docker)',
              windows: 'Ensure your user is in the docker-users group and Docker Desktop is running',
            })
          : fixByPlatform(platform, {
              linux: 'Start the Docker daemon: sudo systemctl start docker',
              macos: 'Start Docker Desktop: open -a Docker',
              windows: 'Start Docker Desktop from the Start Menu',
            }),
        meta: { version: dockerVer },
      });
    } else {
      dockerReady = true;
      imageInspectRes = await runCommand('docker', ['image', 'inspect', runnerImage, '--format', `{{index .Config.Labels "${LABEL_RECIPE}"}}`]);
      const freeBytes = getFreeSpaceBytes(os.tmpdir());
      const spaceOk = freeBytes === null || freeBytes >= MIN_DOCKER_FREE_BYTES;
      if (!spaceOk && !imageInspectRes.ok) {
        checks.push({
          id: 'docker',
          name: 'Docker',
          status: 'fail',
          essential: true,
          detail: `CLI ${dockerVer}, daemon ok, but only ${formatGiB(freeBytes)} free (~4.0 GB needed for runner image)`,
          fix: fixByPlatform(platform, {
            linux: 'Free disk space (e.g. docker system prune) so at least 4 GB is available',
            macos: 'Free disk space in macOS / Docker Desktop (Settings → Resources → Disk image size)',
            windows: 'Free disk space on Windows / Docker Desktop WSL2 disk',
          }),
          meta: { version: dockerVer, freeBytes },
        });
      } else {
        checks.push({
          id: 'docker',
          name: 'Docker',
          status: spaceOk ? 'ok' : 'warn',
          essential: true,
          detail: spaceOk
            ? `CLI ${dockerVer}, daemon accessible${freeBytes !== null ? `, ${formatGiB(freeBytes)} free` : ''}`
            : `CLI ${dockerVer}, daemon accessible, low free disk space (${formatGiB(freeBytes!)})`,
          fix: spaceOk
            ? undefined
            : fixByPlatform(platform, {
                linux: 'Free disk space (e.g. docker system prune)',
                macos: 'Free disk space in Docker Desktop Resources',
                windows: 'Free disk space in Docker Desktop WSL2',
              }),
          meta: { version: dockerVer, freeBytes },
        });
      }
    }
  }

  // 3. herdr-app
  const herdrAppRes = await runCommand('herdr-app', ['--version']);
  const herdrAppVer = herdrAppRes.ok ? extractSemver(herdrAppRes.stdout) : null;
  const herdrAppOk = Boolean(herdrAppVer && compareVersions(herdrAppVer, MIN_HERDR_APP_VERSION) >= 0);
  // Installed but unable to start: a system library is missing (usually the graphical stack on a
  // server or a minimal install, e.g. libxcb.so.1).
  const missingLib = herdrAppRes.ok
    ? null
    : /error while loading shared libraries: ([^\s:]+)/.exec(`${herdrAppRes.stderr}\n${herdrAppRes.error ?? ''}`)?.[1] ?? null;
  checks.push({
    id: 'herdr-app',
    name: 'herdr-app',
    status: herdrAppOk ? 'ok' : 'fail',
    essential: true,
    detail: missingLib
      ? `installed but cannot start: missing system library ${missingLib}`
      : !herdrAppRes.ok
      ? `not found (min ${MIN_HERDR_APP_VERSION})`
      : herdrAppOk
        ? `${herdrAppVer} (>= ${MIN_HERDR_APP_VERSION})`
        : `${herdrAppVer ?? 'unknown'} < ${MIN_HERDR_APP_VERSION}`,
    fix: herdrAppOk
      ? undefined
      : missingLib
      ? `Install the package that provides ${missingLib} (herdr-app is a desktop app; on Debian/Ubuntu: sudo apt install libxcb1 libxkbcommon0, on Arch: sudo pacman -S libxcb libxkbcommon)`
      : fixByPlatform(platform, {
          linux: `Download herdr-app >= ${MIN_HERDR_APP_VERSION} from https://releases.herdr.dev/app/latest.json (linux-x86_64 or linux-aarch64), verify sha256, and place binary in ~/.local/bin/herdr-app`,
          macos: `Download herdr-app >= ${MIN_HERDR_APP_VERSION} from https://releases.herdr.dev/app/latest.json (macos-aarch64), verify sha256, and place binary in ~/.local/bin/herdr-app`,
          windows: `Download herdr-app >= ${MIN_HERDR_APP_VERSION} from https://releases.herdr.dev/app/latest.json (windows-x86_64), verify sha256, place herdr-app.exe in %LOCALAPPDATA%\\Programs\\bond and add to PATH`,
        }),
    meta: { version: herdrAppVer, min: MIN_HERDR_APP_VERSION },
  });

  // 4. hc (herdr-core)
  const hcRes = await runCommand('hc', ['--version']);
  const hcVer = hcRes.ok ? extractSemver(hcRes.stdout) : null;
  const hcOk = Boolean(hcVer && compareVersions(hcVer, MIN_HC_VERSION) >= 0);
  checks.push({
    id: 'hc',
    name: 'hc (herdr-core)',
    status: hcOk ? 'ok' : 'fail',
    essential: true,
    detail: !hcRes.ok
      ? `not found (min ${MIN_HC_VERSION})`
      : hcOk
        ? `${hcVer} (>= ${MIN_HC_VERSION})`
        : `${hcVer ?? 'unknown'} < ${MIN_HC_VERSION}`,
    fix: hcOk
      ? undefined
      : fixByPlatform(platform, {
          linux: `Download herdr-core >= ${MIN_HC_VERSION} from https://releases.herdr.dev/core/latest.json, verify sha256, install herdr-core in ~/.local/bin and symlink hc -> herdr-core`,
          macos: `Download herdr-core >= ${MIN_HC_VERSION} from https://releases.herdr.dev/core/latest.json, verify sha256, install herdr-core in ~/.local/bin and symlink hc -> herdr-core`,
          windows: `Download herdr-core >= ${MIN_HC_VERSION} from https://releases.herdr.dev/core/latest.json (windows-x86_64.zip), verify sha256, place herdr-core.exe and hc.exe in %LOCALAPPDATA%\\Programs\\bond and add to PATH`,
        }),
    meta: { version: hcVer, min: MIN_HC_VERSION },
  });

  // 5. bond CLI
  const targetBondVersion = readBondVersionFromEnv();
  const bondRes = await runCommand('bond', ['--version']);
  const bondVer = bondRes.ok ? extractSemver(bondRes.stdout) : null;
  const bondMissing = !bondRes.ok;
  const bondOutdated = !bondMissing && bondVer !== null && compareVersions(bondVer, targetBondVersion) < 0;
  checks.push({
    id: 'bond',
    name: 'bond CLI',
    status: bondMissing ? 'fail' : bondOutdated ? 'warn' : 'ok',
    essential: true,
    detail: bondMissing
      ? `not found (expected ${targetBondVersion})`
      : bondOutdated
        ? `${bondVer} < ${targetBondVersion}`
        : `${bondVer ?? 'installed'} (target ${targetBondVersion})`,
    fix:
      !bondMissing && !bondOutdated
        ? undefined
        : fixByPlatform(platform, {
            linux: `npm install -g @jmanuelcorral/bond@${targetBondVersion} --@jmanuelcorral:registry=https://registry.npmjs.org/`,
            macos: `npm install -g @jmanuelcorral/bond@${targetBondVersion} --@jmanuelcorral:registry=https://registry.npmjs.org/`,
            windows: `npm install -g @jmanuelcorral/bond@${targetBondVersion} --@jmanuelcorral:registry=https://registry.npmjs.org/`,
          }),
    meta: { version: bondVer, target: targetBondVersion },
  });

  // 6. gh CLI (optional)
  const ghRes = await runCommand('gh', ['--version']);
  const ghVer = ghRes.ok ? extractSemver(ghRes.stdout) : null;
  checks.push({
    id: 'gh',
    name: 'GitHub CLI (gh)',
    status: ghRes.ok ? 'ok' : 'warn',
    essential: false,
    detail: ghRes.ok ? `${ghVer ?? 'installed'} (optional)` : 'not found (optional)',
    fix: ghRes.ok
      ? undefined
      : fixByPlatform(platform, {
          linux: 'Optional: install gh (https://cli.github.com/) if you use GitHub CLI workflows',
          macos: 'Optional: brew install gh',
          windows: 'Optional: winget install GitHub.cli',
        }),
    meta: { version: ghVer },
  });

  // 7. Layout, mods and themes in herdr-app home
  let appStatus: AppIntegrationCheckResult;
  try {
    appStatus = checkApp(home);
  } catch (err: unknown) {
    appStatus = {
      installed: false,
      upToDate: false,
      missing: ['app'],
      outdated: [],
      foreign: [],
    };
  }
  const appOk = appStatus.installed && appStatus.upToDate;
  const appProblems = [...appStatus.missing, ...appStatus.outdated, ...appStatus.foreign];
  checks.push({
    id: 'app-integration',
    name: 'Layout, mods & themes',
    status: !appStatus.installed ? 'fail' : appOk ? 'ok' : 'warn',
    essential: true,
    detail: appOk
      ? `installed and up to date in ${home}`
      : !appStatus.installed
        ? `missing in ${home}: ${appStatus.missing.join(', ')}`
        : `outdated or modified in ${home}: ${appProblems.join(', ')}`,
    fix: appOk
      ? undefined
      : fixByPlatform(platform, {
          linux: `bond-orchestrator install --home "${home}"${appStatus.outdated.length || appStatus.foreign.length ? ' --force' : ''}`,
          macos: `bond-orchestrator install --home "${home}"${appStatus.outdated.length || appStatus.foreign.length ? ' --force' : ''}`,
          windows: `bond-orchestrator install --home "${home}"${appStatus.outdated.length || appStatus.foreign.length ? ' --force' : ''}`,
        }),
    meta: { home, ...appStatus },
  });

  // 8. Data directory and token permissions
  const tokenPath = path.join(dataDir, 'token');
  if (!fs.existsSync(dataDir)) {
    checks.push({
      id: 'data-dir',
      name: 'Data dir & token',
      status: 'warn',
      essential: false,
      detail: `${dataDir} does not exist yet (created on first start)`,
      fix: fixByPlatform(platform, {
        linux: `mkdir -p "${dataDir}" && chmod 700 "${dataDir}" (or run bond-orchestrator start)`,
        macos: `mkdir -p "${dataDir}" && chmod 700 "${dataDir}" (or run bond-orchestrator start)`,
        windows: `Run bond-orchestrator start to initialize ${dataDir}`,
      }),
      meta: { dataDir, tokenPath },
    });
  } else {
    let dirPermBad = false;
    let tokenPermBad = false;
    const tokenExists = fs.existsSync(tokenPath);
    if (platform !== 'windows') {
      try {
        const dStat = fs.statSync(dataDir);
        if ((dStat.mode & 0o077) !== 0) dirPermBad = true;
      } catch {
        dirPermBad = true;
      }
      if (tokenExists) {
        try {
          const tStat = fs.statSync(tokenPath);
          if ((tStat.mode & 0o077) !== 0) tokenPermBad = true;
        } catch {
          tokenPermBad = true;
        }
      }
    } else {
      const winUser = currentWindowsUsername(deps.username);
      if (winUser) {
        const dirAcl = await runCommand('icacls', [dataDir]);
        if (dirAcl.ok && !checkIcaclsOutput(dirAcl.stdout, winUser).ok) {
          dirPermBad = true;
        }
        if (tokenExists) {
          const tokAcl = await runCommand('icacls', [tokenPath]);
          if (tokAcl.ok && !checkIcaclsOutput(tokAcl.stdout, winUser).ok) {
            tokenPermBad = true;
          }
        }
      }
    }
    if (dirPermBad || tokenPermBad) {
      const expectedLabel = platform === 'windows' ? 'user-only ACL' : '0700';
      const expectedTokenLabel = platform === 'windows' ? 'user-only ACL' : '0600';
      const issues = [
        ...(dirPermBad ? [`${dataDir} permissions too open (expected ${expectedLabel})`] : []),
        ...(tokenPermBad ? [`${tokenPath} permissions too open (expected ${expectedTokenLabel})`] : []),
      ];
      const winFixParts = [
        ...(dirPermBad ? [`icacls "${dataDir}" /inheritance:r /grant:r "%USERNAME%:F"`] : []),
        ...(tokenPermBad ? [`icacls "${tokenPath}" /inheritance:r /grant:r "%USERNAME%:F"`] : []),
      ];
      checks.push({
        id: 'data-dir',
        name: 'Data dir & token',
        status: 'fail',
        essential: true,
        detail: issues.join('; '),
        fix: fixByPlatform(platform, {
          linux: `${dirPermBad ? `chmod 700 "${dataDir}"` : ''}${dirPermBad && tokenPermBad ? ' && ' : ''}${tokenPermBad ? `chmod 600 "${tokenPath}"` : ''}`,
          macos: `${dirPermBad ? `chmod 700 "${dataDir}"` : ''}${dirPermBad && tokenPermBad ? ' && ' : ''}${tokenPermBad ? `chmod 600 "${tokenPath}"` : ''}`,
          windows: winFixParts.join(' && '),
        }),
        meta: { dataDir, tokenPath, tokenExists, dirPermBad, tokenPermBad },
      });
    } else if (!tokenExists) {
      checks.push({
        id: 'data-dir',
        name: 'Data dir & token',
        status: 'warn',
        essential: false,
        detail: `${dataDir} ok, token not created yet (generated on first start)`,
        fix: fixByPlatform(platform, {
          linux: 'Run bond-orchestrator start once to generate the API token',
          macos: 'Run bond-orchestrator start once to generate the API token',
          windows: 'Run bond-orchestrator start once to generate the API token',
        }),
        meta: { dataDir, tokenPath, tokenExists: false },
      });
    } else {
      checks.push({
        id: 'data-dir',
        name: 'Data dir & token',
        status: 'ok',
        essential: true,
        detail: `${dataDir} and token permissions ok`,
        meta: { dataDir, tokenPath, tokenExists: true },
      });
    }
  }

  // 9. Orchestrator status
  let healthOk = false;
  try {
    const h = await checkHealth(host, port, 1500);
    healthOk = h.ok;
  } catch {
    healthOk = false;
  }
  checks.push({
    id: 'orchestrator',
    name: 'Orchestrator API',
    status: healthOk ? 'ok' : 'warn',
    essential: false,
    detail: healthOk ? `listening at http://${host}:${port}` : `not reachable at http://${host}:${port}`,
    fix: healthOk
      ? undefined
      : fixByPlatform(platform, {
          linux: `Start the orchestrator: bond-orchestrator start --port ${port}`,
          macos: `Start the orchestrator: bond-orchestrator start --port ${port}`,
          windows: `Start the orchestrator: bond-orchestrator start --port ${port}`,
        }),
    meta: { host, port, running: healthOk },
  });

  // 9b. User service status
  const svcStatus = await getServiceStatus({
    port,
    host,
    dataDir,
    deps: {
      runCommand,
      platform: deps.platform,
      ...deps.serviceDeps,
    },
  });
  let svcStatusVal: DoctorStatus = 'warn';
  let svcDetail = svcStatus.detail;
  let svcFix: string | undefined;
  if (!svcStatus.supported || !svcStatus.available) {
    svcStatusVal = 'warn';
  } else if (svcStatus.installed && svcStatus.active) {
    svcStatusVal = 'ok';
  } else if (svcStatus.installed && !svcStatus.active) {
    svcStatusVal = 'warn';
    svcFix = 'bond-orchestrator service start';
  } else {
    svcStatusVal = 'warn';
    svcDetail = 'not installed (orchestrator runs manually with bond-orchestrator start)';
    svcFix = 'bond-orchestrator service install';
  }
  checks.push({
    id: 'service',
    name: 'User service',
    status: svcStatusVal,
    essential: false,
    detail: svcDetail,
    fix: svcFix,
    meta: {
      manager: svcStatus.manager,
      supported: svcStatus.supported,
      available: svcStatus.available,
      installed: svcStatus.installed,
      active: svcStatus.active,
      enabled: svcStatus.enabled,
      unitPath: svcStatus.unitPath,
    },
  });

  // 10. Runner image
  let liveSetup: SetupStateSummary | null = null;
  let apiToken = process.env.BOND_APP_AUTH_TOKEN || '';
  if (!apiToken && healthOk && fs.existsSync(tokenPath)) {
    try {
      apiToken = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch {
      apiToken = '';
    }
  }
  if (!explicitImage && healthOk) {
    if (apiToken) {
      try {
        liveSetup = await fetchSetupState(host, port, apiToken, 1500);
      } catch {
        liveSetup = null;
      }
    }
  }

  if (liveSetup?.image) {
    const expectedRecipe = liveSetup.recipe || (deps.expectedRecipeHash ?? runnerRecipeHash)();
    if (!liveSetup.image.present) {
      checks.push({
        id: 'runner-image',
        name: 'Runner image',
        status: 'warn',
        essential: false,
        detail: `orchestrator reports runner image not found (built in app wizard)`,
        fix: fixByPlatform(platform, {
          linux: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
          macos: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
          windows: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: docker build -t ${runnerImage} runner/)`,
        }),
        meta: { image: runnerImage, present: false, source: 'api' },
      });
    } else {
      const imageRecipe = liveSetup.image.recipe ?? '';
      const recipeOk = imageRecipe === expectedRecipe;
      checks.push({
        id: 'runner-image',
        name: 'Runner image',
        status: recipeOk ? 'ok' : 'warn',
        essential: false,
        detail: recipeOk
          ? `orchestrator image present and recipe up to date (${expectedRecipe})`
          : `orchestrator image recipe outdated (image: ${imageRecipe || 'none'}, current: ${expectedRecipe})`,
        fix: recipeOk
          ? undefined
          : fixByPlatform(platform, {
              linux: `Rebuild '${runnerImage}' in Settings → Image (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
              macos: `Rebuild '${runnerImage}' in Settings → Image (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
              windows: `Rebuild '${runnerImage}' in Settings → Image (or: docker build -t ${runnerImage} runner/)`,
            }),
        meta: { image: runnerImage, present: true, imageRecipe, expectedRecipe, source: 'api' },
      });
    }
  } else if (!dockerReady) {
    checks.push({
      id: 'runner-image',
      name: 'Runner image',
      status: 'warn',
      essential: false,
      detail: `cannot inspect '${runnerImage}' because Docker is not ready`,
      fix: fixByPlatform(platform, {
        linux: 'Fix Docker first, then build the runner image from the app wizard or Settings',
        macos: 'Fix Docker first, then build the runner image from the app wizard or Settings',
        windows: 'Fix Docker first, then build the runner image from the app wizard or Settings',
      }),
      meta: { image: runnerImage },
    });
  } else {
    const inspect = imageInspectRes ?? (await runCommand('docker', ['image', 'inspect', runnerImage, '--format', `{{index .Config.Labels "${LABEL_RECIPE}"}}`]));
    if (!inspect.ok) {
      checks.push({
        id: 'runner-image',
        name: 'Runner image',
        status: 'warn',
        essential: false,
        detail: `image '${runnerImage}' not found (built in app wizard)`,
        fix: fixByPlatform(platform, {
          linux: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
          macos: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
          windows: `Open herdr-app wizard or Settings → Image to build '${runnerImage}' (or: docker build -t ${runnerImage} runner/)`,
        }),
        meta: { image: runnerImage, present: false },
      });
    } else {
      const imageRecipe = inspect.stdout.trim();
      const expectedRecipe = (deps.expectedRecipeHash ?? runnerRecipeHash)();
      const recipeOk = imageRecipe === expectedRecipe;
      checks.push({
        id: 'runner-image',
        name: 'Runner image',
        status: recipeOk ? 'ok' : 'warn',
        essential: false,
        detail: recipeOk
          ? `'${runnerImage}' present and recipe up to date (${expectedRecipe})`
          : `'${runnerImage}' recipe outdated (image: ${imageRecipe || 'none'}, current: ${expectedRecipe})`,
        fix: recipeOk
          ? undefined
          : fixByPlatform(platform, {
              linux: `Rebuild '${runnerImage}' in Settings → Image (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
              macos: `Rebuild '${runnerImage}' in Settings → Image (or: DOCKER_BUILDKIT=0 docker build -t ${runnerImage} runner/)`,
              windows: `Rebuild '${runnerImage}' in Settings → Image (or: docker build -t ${runnerImage} runner/)`,
            }),
        meta: { image: runnerImage, present: true, imageRecipe, expectedRecipe },
      });
    }
  }

  // Issue #4: the Azure session for the runs (optional: only tickets with «Login de Azure» use it).
  if (healthOk && apiToken) {
    let az: AzureLoginSummary | null = null;
    try {
      az = await fetchAzureLogin(host, port, apiToken, 1500);
    } catch {
      az = null;
    }
    if (az) checks.push(azureLoginCheck(az));
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    ok: summary.fail === 0,
    platform,
    checks,
    summary,
  };
}

/** Issue #4: the Azure session line of doctor: who, which subscription, and until when. */
export function azureLoginCheck(az: AzureLoginSummary, now = Date.now()): DoctorCheck {
  const fix = 'Inicia sesión en Ajustes → Azure → «Iniciar sesión en Azure»';
  if (!az.configured) {
    return { id: 'azure-login', name: 'Azure login', status: 'ok', essential: false, detail: 'sin sesión (opcional: solo la usan los tickets con «Login de Azure»)', meta: { configured: false } };
  }
  const sub = az.subscription ? `${az.subscription.name} (${az.subscription.id})` : 'sin suscripción';
  const ends = az.expires_at ? Date.parse(az.expires_at) : NaN;
  const days = Number.isFinite(ends) ? Math.floor((ends - now) / 86_400_000) : null;
  const expired = az.expired || (days !== null && days < 0);
  const soon = !expired && days !== null && days < 14;
  return {
    id: 'azure-login',
    name: 'Azure login',
    status: expired || soon || !az.subscription ? 'warn' : 'ok',
    essential: false,
    detail: `${az.user || 'cuenta desconocida'} · ${sub} · ${expired ? 'caducada' : days === null ? 'caducidad desconocida' : `caduca en ~${days} días`}`,
    fix: expired || soon || !az.subscription ? fix : undefined,
    meta: { configured: true, user: az.user, subscription: az.subscription ?? null, expires_at: az.expires_at ?? null },
  };
}
