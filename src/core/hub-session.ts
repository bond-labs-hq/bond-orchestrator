/**
 * P5: a run's hub inside its container (the I/O; the pure part is hub.ts).
 *
 * The GitHub token only ever travels on stdin of `docker exec` into `runner-clone` (D8),
 * one clone at a time, as before. Every other step runs as `runner`, without the token:
 * a submodule is mounted by moving its GitHub clone into place (so it keeps the real
 * origin refs) and a symlinked repo by pointing the container's .bond/hub.local.toml at
 * its clone; then `bond hub sync --yes` and `bond hub check --json` do the rest.
 */
import path from 'node:path';
import type { DockerClient } from '../runner/docker-client.ts';
import type { HcClient } from '../runner/hc-client.ts';
import {
  CLONES_DIR,
  HUB_DIR,
  HubTomlError,
  buildHubLocalToml,
  agentesFailureMatters,
  githubParts,
  parseHubToml,
  teamAgentFor,
  repoNameFromUrl,
  setRepoUrlInHubToml,
  type HubProbe,
  type HubToml,
} from './hub.ts';
import { isValidAgent, validateBranchName, type HubAnalysisRepo, type HubFix, type Ticket } from '../types.ts';
import { validateRepoUrl } from './repo-host.ts';
import { unattendedFlags } from './agent-flags.ts';

export type TokenForRepo = string | ((url: string) => string | null | undefined);

function resolveRepoToken(token: TokenForRepo, url: string): string | null {
  const t = typeof token === 'function' ? token(url) : token;
  return t ? t : null;
}

/**
 * Files `bond sync` / `bond hub sync` writes (agent config, catalog copies, the manifest and
 * the generated blocks of AGENTS.md / CLAUDE.md): changes there come from bond, not the user.
 */
export function isBondGeneratedPath(p: string): boolean {
  return /^(\.agents|\.claude|\.pi|\.codex|\.github\/copilot)\//.test(p)
    || ['AGENTS.md', 'CLAUDE.md', '.mcp.json', 'opencode.json', '.bond/manifest.json', '.bond/hub.local.toml'].includes(p);
}

/**
 * What `bond init` commits in a repo that had no bond ("chore: add bond config"): the
 * generated files plus its bond.toml, the decisions README and its ignore lines.
 */
export function isBondConfigPath(p: string): boolean {
  return isBondGeneratedPath(p) || /^\.opencode\//.test(p)
    || ['.bond/bond.toml', 'docs/decisions/README.md', '.crush.json', '.gitignore', '.github/copilot-instructions.md'].includes(p);
}

export const BOND_CONFIG_COMMIT = 'chore: add bond config';

export class HubMountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubMountError';
  }
}

type ExecResult = { stdout: string; stderr: string; exitCode: number };

const RUNNER_ENV = ['env', 'HOME=/home/runner', 'USER=runner', 'GIT_TERMINAL_PROMPT=0', 'BOND_TEAM_NO_TABLE=1'];
const MODEL_RE = /^[A-Za-z0-9_./:@-]{1,120}$/;
/** Shell prefix: refuse when "$1" resolves (through symlinks) outside the hub. */
const INSIDE_HUB = `case "$(realpath -m -- "$1")" in ${HUB_DIR}/*) ;; *) echo "outside the hub: $1" >&2; exit 9;; esac; `;

function firstLine(text: string, max = 200): string {
  const line = text.split('\n').map((l) => l.replace(/^runner-clone: (ERROR: |git: )?/, '').trim()).find(Boolean) ?? '';
  return line.slice(0, max);
}

/** Single-quote a word for the herdr pane's shell. */
function shq(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

export interface MountResult {
  hub: HubToml;
  inaccessible: Record<string, string>;
  missingBases: string[];
}

export class HubSession {
  private docker: DockerClient;
  private ctr: string;
  private hcClient?: HcClient;
  private hcMachine?: string;
  /** Called after each repo is mounted (the orchestrator refreshes the run; review H3). */
  onProgress: () => void = () => {};

  constructor(docker: DockerClient, containerName: string, hcClient?: HcClient, hcMachine?: string) {
    this.docker = docker;
    this.ctr = containerName;
    this.hcClient = hcClient;
    this.hcMachine = hcMachine;
  }

  /** A command as `runner`, with its HOME (bond and git read their config from there). */
  runner(cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return this.docker.exec(this.ctr, [...RUNNER_ENV, ...cmd], 'runner', timeoutMs);
  }

  private async mustRunner(cmd: string[], what: string, timeoutMs = 60_000): Promise<string> {
    const res = await this.runner(cmd, timeoutMs);
    if (res.exitCode !== 0) {
      throw new HubMountError(`${what} failed (exit ${res.exitCode}): ${firstLine(res.stderr || res.stdout)}`);
    }
    return res.stdout;
  }

  /** Write a file as runner from stdin (never a secret). */
  private async writeFile(path: string, content: string): Promise<void> {
    // Review L2: the hub is untrusted; a symlink it commits must not redirect the write.
    const res = await this.docker.injectStdin(this.ctr, ['sh', '-c', `${INSIDE_HUB}cat > "$1"`, '--', path], content, 'runner');
    if (res.exitCode !== 0) throw new HubMountError(`writing ${path} failed: ${firstLine(res.stderr)}`);
  }

  /** `runner-clone` with the token on stdin (D8). Returns null or the short failure. */
  private async clone(url: string, dest: string, token: string): Promise<string | null> {
    const res = await this.docker.injectStdin(
      this.ctr,
      ['sh', '-c', 'if [ "$1" = "--" ]; then shift; fi; exec runner-clone "$@"', '--', '--', url, dest],
      `${token}\n`,
      undefined,
      180_000
    );
    if (res.exitCode === 0) return null;
    const detail = (res.stderr || res.stdout).split(token).join('***');
    const gitLine = detail.split('\n').find((l) => l.startsWith('runner-clone: git:'));
    return firstLine(gitLine || detail) || `exit ${res.exitCode}`;
  }

  /** Git identity for the commits bond (hub init) and bond-app (fixes) make in the hub. */
  async prepare(login: string | undefined): Promise<void> {
    const name = login || 'bond-app';
    const email = login ? `${login}@users.noreply.github.com` : 'bond-app@localhost';
    await this.mustRunner(['git', 'config', '--global', 'user.name', name], 'git config');
    await this.mustRunner(['git', 'config', '--global', 'user.email', email], 'git config');
    await this.mustRunner(['git', 'config', '--global', 'init.defaultBranch', 'main'], 'git config');
    await this.mustRunner(['mkdir', '-p', CLONES_DIR], 'mkdir');
  }

  async readHubToml(hubRemoteUrl?: string | null): Promise<HubToml> {
    const res = await this.runner(['cat', `${HUB_DIR}/hub.toml`]);
    if (res.exitCode !== 0) throw new HubMountError('the hub has no hub.toml: it is not a bond hub');
    let remoteUrl = hubRemoteUrl ?? null;
    if (!remoteUrl) {
      const origin = await this.runner(['git', '-C', HUB_DIR, 'remote', 'get-url', 'origin']);
      if (origin.exitCode === 0 && origin.stdout.trim()) remoteUrl = origin.stdout.trim();
    }
    try {
      return parseHubToml(res.stdout, remoteUrl);
    } catch (err) {
      throw new HubMountError((err as HubTomlError).message);
    }
  }

  /**
   * Clone an existing hub on its base and mount its repos. Repos without a supported url,
   * without a credential for their host/org, or that the token cannot read, are left out
   * and reported (the analysis turns them into gaps): the mount itself only fails if the
   * hub cannot be cloned or read. When `targetBranch` is given (D5, ticket from PR),
   * creates a local branch from `origin/<targetBranch>` in the hub and in every repo where
   * that remote branch exists, without moving off their base.
   */
  async mountExisting(hubUrl: string, hubBase: string, token: TokenForRepo, targetBranch?: string): Promise<MountResult> {
    const hubToken = resolveRepoToken(token, hubUrl);
    if (!hubToken) throw new HubMountError(`the hub ${hubUrl} has no credential`);
    const err = await this.clone(hubUrl, HUB_DIR, hubToken);
    if (err) throw new HubMountError(`the hub ${hubUrl} could not be cloned: ${err}`);
    const hasBase = await this.runner(['git', '-C', HUB_DIR, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${hubBase}`]);
    if (hasBase.exitCode !== 0) throw new HubMountError(`the hub has no base branch '${hubBase}'`);
    await this.mustRunner(['git', '-C', HUB_DIR, 'checkout', '-q', '-B', hubBase, `origin/${hubBase}`], 'hub checkout');
    if (targetBranch && targetBranch !== hubBase) {
      const hasTarget = await this.runner(['git', '-C', HUB_DIR, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${targetBranch}`]);
      if (hasTarget.exitCode === 0) {
        await this.mustRunner(['git', '-C', HUB_DIR, 'branch', '-f', targetBranch, `origin/${targetBranch}`], 'hub branch');
      }
    }
    const hub = await this.readHubToml(hubUrl);
    return this.mountRepos(hub, token, undefined, targetBranch);
  }

  /** Clone each repo of hub.toml and put it where hub.toml says. */
  async mountRepos(hub: HubToml, token: TokenForRepo, only?: Set<string>, targetBranch?: string): Promise<MountResult> {
    const inaccessible: Record<string, string> = {};
    const missingBases: string[] = [];
    const sources: Array<{ name: string; source: string }> = [];
    for (const r of hub.repos) {
      if (r.link === 'symlink' && r.url && validateRepoUrl(r.url)) {
        sources.push({ name: r.name, source: `${CLONES_DIR}/${r.name}` });
      }
      if (only && !only.has(r.name)) continue;
      if (!r.url || !validateRepoUrl(r.url)) continue;
      const repoToken = resolveRepoToken(token, r.url);
      if (!repoToken) {
        inaccessible[r.name] = 'sin credencial para este host u organización';
        continue;
      }
      const clonePath = `${CLONES_DIR}/${r.name}`;
      const failure = await this.clone(r.url, clonePath, repoToken);
      if (failure) {
        inaccessible[r.name] = failure;
        continue;
      }
      const base = await this.runner(['git', '-C', clonePath, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${r.base}`]);
      if (base.exitCode !== 0) {
        missingBases.push(r.name);
      } else {
        await this.mustRunner(['git', '-C', clonePath, 'checkout', '-q', '-B', r.base, `origin/${r.base}`], `checkout of ${r.name}`);
      }
      if (targetBranch && targetBranch !== r.base) {
        const hasTarget = await this.runner(['git', '-C', clonePath, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${targetBranch}`]);
        if (hasTarget.exitCode === 0) {
          await this.mustRunner(['git', '-C', clonePath, 'branch', '-f', targetBranch, `origin/${targetBranch}`], `branch of ${r.name}`);
        }
      }
      if (r.link !== 'symlink') {
        await this.placeSubmodule(r.path, clonePath, r.name);
      }
      this.onProgress();
    }
    // Review L-5: only clones that are there (a repo that failed to clone has no source).
    const present: Array<{ name: string; source: string }> = [];
    for (const src of sources) {
      if ((await this.runner(['test', '-e', `${src.source}/.git`])).exitCode === 0) present.push(src);
    }
    sources.splice(0, sources.length, ...present);
    if (sources.length > 0) {
      await this.mustRunner(['mkdir', '-p', `${HUB_DIR}/.bond`], 'mkdir');
      await this.writeFile(`${HUB_DIR}/.bond/hub.local.toml`, buildHubLocalToml(sources));
    }
    return { hub, inaccessible, missingBases };
  }

  /**
   * A submodule from its GitHub clone: moved into its path (it keeps origin's refs), at
   * the commit the hub pins, then initialised and absorbed like `git submodule update`.
   */
  private async placeSubmodule(subPath: string, clonePath: string, name: string): Promise<void> {
    const target = `${HUB_DIR}/${subPath}`;
    const pinned = await this.runner(['git', '-C', HUB_DIR, 'ls-tree', 'HEAD', '--', subPath]);
    const sha = /^160000 commit ([0-9a-f]{40})\t/.exec(pinned.stdout)?.[1];
    await this.mustRunner(['sh', '-c', `${INSIDE_HUB}rmdir "$1" 2>/dev/null; mkdir -p "$(dirname "$1")" && mv "$2" "$1"`, '--', target, clonePath], `placing ${name}`);
    if (sha) {
      // The hub pins a commit; if it is not on GitHub the repo stays on its base.
      await this.runner(['git', '-C', target, 'checkout', '-q', '--detach', sha]);
    }
    await this.runner(['git', '-C', HUB_DIR, 'submodule', 'init', '--', subPath]);
    await this.runner(['git', '-C', HUB_DIR, 'submodule', 'absorbgitdirs', '--', subPath]);
  }

  /**
   * Create a hub from the ticket's repos: each one cloned and added as a symlink with its
   * url (from origin) and base in hub.toml, and the hub's first commit made by bond.
   */
  async createHub(ticket: Ticket, token: TokenForRepo): Promise<MountResult> {
    const inaccessible: Record<string, string> = {};
    const missingBases: string[] = [];
    await this.mustRunner(['mkdir', '-p', HUB_DIR], 'mkdir');
    await this.mustRunner(['git', 'init', '-q', '-b', 'main', HUB_DIR], 'git init');
    await this.mustRunner(['sh', '-c', `cd ${HUB_DIR} && bond hub init . --yes --name "$1" </dev/null`, '--', hubNameFor(ticket)], 'bond hub init', 180_000);
    for (const r of ticket.repos) {
      const name = repoNameFromUrl(r.url);
      const clonePath = `${CLONES_DIR}/${name}`;
      const repoToken = resolveRepoToken(token, r.url);
      if (!repoToken) {
        inaccessible[name] = 'sin credencial para este host u organización';
        continue;
      }
      const failure = await this.clone(r.url, clonePath, repoToken);
      if (failure) {
        inaccessible[name] = failure;
        continue;
      }
      const base = await this.runner(['git', '-C', clonePath, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${r.base_branch}`]);
      if (base.exitCode !== 0) {
        missingBases.push(name);
        continue;
      }
      await this.mustRunner(['git', '-C', clonePath, 'checkout', '-q', '-B', r.base_branch, `origin/${r.base_branch}`], `checkout of ${name}`);
      await this.hubAdd(clonePath, name, r.base_branch, r.agent);
      this.onProgress();
    }
    await this.commitHub('bond-app: create the hub of this run');
    const hub = await this.readHubToml();
    // A repo that could not be cloned is not in hub.toml: list it so the analysis says so.
    for (const name of Object.keys(inaccessible).concat(missingBases)) {
      const r = ticket.repos.find((t) => repoNameFromUrl(t.url) === name)!;
      if (!hub.repos.some((h) => h.name === name)) {
        hub.repos.push({ name, path: `repos/${name}`, url: r.url, base: r.base_branch, link: 'symlink' });
      }
    }
    return { hub, inaccessible, missingBases };
  }

  private async hubAdd(clonePath: string, name: string, base: string, agent?: string): Promise<void> {
    const args = ['bond', 'hub', 'add', clonePath, '--yes', '--name', name, '--base', base, '--link', 'symlink'];
    if (agent && isValidAgent(agent)) args.push('--agent', agent);
    await this.mustRunner(['sh', '-c', `cd ${HUB_DIR} && exec "$@" </dev/null`, '--', ...args], `bond hub add ${name}`, 180_000);
  }

  /** Commit whatever changed in the hub (nothing to commit is fine). */
  async commitHub(message: string): Promise<boolean> {
    await this.mustRunner(['git', '-C', HUB_DIR, 'add', '-A'], 'git add');
    const staged = await this.runner(['git', '-C', HUB_DIR, 'diff', '--cached', '--quiet']);
    if (staged.exitCode === 0) return false;
    await this.mustRunner(['git', '-C', HUB_DIR, 'commit', '-q', '-m', message], 'git commit');
    return true;
  }

  /** `bond hub sync --yes`; its failure becomes a check failure, not a mount error. */
  async sync(): Promise<string | null> {
    const res = await this.runner(['sh', '-c', `cd ${HUB_DIR} && bond hub sync --yes </dev/null`], 180_000);
    return res.exitCode === 0 ? null : firstLine(res.stderr || res.stdout) || `exit ${res.exitCode}`;
  }

  /**
   * `bond hub check --json`: failures as `repo: check: detail`. The `agentes` check looks at
   * every agent a repo's bond.toml lists, but a run only starts the team's agents (checked
   * apart, in the image): those failures are warnings.
   */
  async check(teamAgent: (repo: string) => string = () => 'pi'): Promise<{ failures: string[]; warnings: string[] }> {
    const res = await this.runner(['sh', '-c', `cd ${HUB_DIR} && bond hub check --json </dev/null`], 120_000);
    const failures: string[] = [];
    const warnings: string[] = [];
    let parsed: { repos?: Array<{ repo?: string; path?: string; checks?: Array<{ check?: string; level?: string; detail?: string }> }> };
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return { failures: [`bond hub check gave no JSON (exit ${res.exitCode}): ${firstLine(res.stderr)}`], warnings };
    }
    // What the run's own `bond hub sync` rewrites when the image's bond is newer than the
    // one the hub was synced with: agent config and catalog copies, not the user's work.
    // Also a repo of the hub that only moved because the run's sync gave it bond (a repo
    // without bond gets `bond init` and its config commit): that commit reaches the repo in
    // the run's branch, reviewed in its PR; it is not someone's uncommitted work.
    const onlyBondConfigCommits = async (sub: string): Promise<boolean> => {
      const pinned = await this.runner(['git', '-C', HUB_DIR, 'ls-tree', 'HEAD', '--', sub]);
      const sha = /^160000 commit ([0-9a-f]{40})\t/.exec(pinned.stdout)?.[1];
      if (!sha) return false;
      const dir = `${HUB_DIR}/${sub}`;
      const dirty = await this.runner(['git', '-C', dir, 'status', '--porcelain']);
      if (dirty.exitCode !== 0 || dirty.stdout.trim()) return false;
      const subjects = await this.runner(['git', '-C', dir, 'log', '--format=%s', `${sha}..HEAD`]);
      const lines = subjects.stdout.split('\n').filter(Boolean);
      if (subjects.exitCode !== 0 || lines.length === 0 || !lines.every((l) => l === BOND_CONFIG_COMMIT)) return false;
      const files = await this.runner(['git', '-C', dir, 'diff', '--name-only', sha, 'HEAD']);
      return files.exitCode === 0 && files.stdout.split('\n').filter(Boolean).every(isBondConfigPath);
    };
    const hubOnlyGenerated = async (): Promise<boolean> => {
      const st = await this.runner(['git', '-C', HUB_DIR, 'status', '--porcelain', '--untracked-files=all']);
      if (st.exitCode !== 0) return false;
      const paths = st.stdout.split('\n').map((l) => l.slice(3).trim()).filter(Boolean)
        .map((p) => (p.includes(' -> ') ? p.split(' -> ')[1] : p).replace(/^"|"$/g, ''));
      if (paths.length === 0) return false;
      for (const p of paths) {
        if (isBondGeneratedPath(p)) continue;
        if (!(await onlyBondConfigCommits(p))) return false;
      }
      return true;
    };
    for (const repo of parsed.repos ?? []) {
      for (const c of repo.checks ?? []) {
        if (c.level !== 'fail') continue;
        const text = `${repo.repo}: ${c.check}${c.detail ? `: ${c.detail}` : ''}`;
        // Review M-4: an `agentes` failure matters only if it names the team's agent there.
        // The hub itself starts no agent.
        if (c.check === 'agentes' && (repo.path === '.' || !agentesFailureMatters(c.detail, teamAgent(String(repo.repo))))) {
          warnings.push(`bond hub check: ${text}`);
        } else if (c.check === 'config') {
          // Agent config bond would regenerate (`bond sync`): drift between bond versions,
          // not a reason to stop the run.
          warnings.push(`bond hub check: ${text} (config generada por bond; no impide trabajar)`);
        } else if (c.check === 'cambios' && repo.path === '.' && (await hubOnlyGenerated())) {
          warnings.push(`bond hub check: ${text} (solo lo que genera bond al sincronizar el hub en el run: su config y, en los repos que no la tenían, su commit «${BOND_CONFIG_COMMIT}», que llega a cada repo en la rama del run)`);
        } else {
          failures.push(text);
        }
      }
    }
    return { failures, warnings };
  }

  /** Agents not installed in the image (`command -v`). */
  async missingAgents(agents: string[]): Promise<string[]> {
    const missing: string[] = [];
    for (const a of agents) {
      if (!isValidAgent(a)) continue;
      const res = await this.runner(['sh', '-c', 'command -v "$1" >/dev/null', '--', a]);
      if (res.exitCode !== 0) missing.push(a);
    }
    return missing;
  }

  /**
   * The hub agent: the given command (the prompt as its last argument) in the hub, as
   * runner, bounded by `timeout` inside the container too.
   */
  async runAgent(argv: string[], prompt: string, timeoutMs: number, home = '/home/runner'): Promise<ExecResult> {
    const secs = Math.max(1, Math.floor(timeoutMs / 1000));
    return this.docker.exec(
      this.ctr,
      ['env', `HOME=${home}`, 'USER=runner', 'GIT_TERMINAL_PROMPT=0', 'sh', '-c', `cd ${HUB_DIR} && exec timeout -k 5 "$0" "$@" </dev/null`, String(secs), ...argv, prompt],
      'runner',
      timeoutMs + 15_000
    );
  }

  /** A fresh, private directory for the hub agent's HOME (review M-1). */
  async makePrivateDir(dir: string): Promise<void> {
    await this.mustRunner(['sh', '-c', 'rm -rf -- "$1" && umask 077 && mkdir -p -- "$1"', '--', dir], 'mkdir');
  }

  async removeDir(dir: string): Promise<void> {
    await this.runner(['rm', '-rf', '--', dir]);
  }

  /** Create or move to the run's branch in the hub (the fixes and the team go there). */
  async checkoutBranch(branch: string): Promise<void> {
    if (!validateBranchName(branch)) throw new HubMountError(`Invalid branch '${branch}'`);
    await this.mustRunner(['git', '-C', HUB_DIR, 'checkout', '-q', '-B', branch], 'hub branch');
  }

  /**
   * «Aprobar arreglos»: apply the fixes on the hub's run branch and commit them. Each fix
   * that cannot be applied is returned with its reason; the rest are committed.
   */
  async applyFixes(fixes: HubFix[], branch: string, token: TokenForRepo): Promise<{ applied: string[]; failed: string[] }> {
    await this.checkoutBranch(branch);
    const applied: string[] = [];
    const failed: string[] = [];
    for (const fix of fixes) {
      if (fix.action === 'set_url') {
        const hubToml = await this.runner(['cat', `${HUB_DIR}/hub.toml`]);
        let text: string;
        try {
          text = setRepoUrlInHubToml(hubToml.stdout, fix.name, fix.url);
        } catch (err) {
          failed.push(`${fix.name}: ${(err as Error).message}`);
          continue;
        }
        await this.writeFile(`${HUB_DIR}/hub.toml`, text);
        const hub = await this.readHubToml();
        const res = await this.mountRepos(hub, token, new Set([fix.name]));
        if (res.inaccessible[fix.name]) failed.push(`${fix.name}: ${res.inaccessible[fix.name]}`);
        else applied.push(`url de ${fix.name}: ${fix.url}`);
      } else {
        const clonePath = `${CLONES_DIR}/${fix.name}`;
        // Review L-5: a retried approval finds the clone of the first try: reuse it if it
        // is that repo, instead of reporting the clone as failed.
        const existing = await this.runner(['git', '-C', clonePath, 'remote', 'get-url', 'origin']);
        const sameRepo = existing.exitCode === 0 && existing.stdout.trim().toLowerCase().replace(/\.git$/, '') === fix.url.toLowerCase().replace(/\.git$/, '');
        if (!sameRepo) {
          const repoToken = resolveRepoToken(token, fix.url);
          const failure = repoToken ? await this.clone(fix.url, clonePath, repoToken) : 'sin credencial para este host u organización';
          if (failure) {
            failed.push(`${fix.name}: ${failure}`);
            continue;
          }
        }
        const alreadyInHub = (await this.readHubToml()).repos.some((r) => r.name === fix.name);
        if (alreadyInHub) {
          applied.push(`${fix.name} ya estaba en el hub`);
          continue;
        }
        const head = await this.runner(['git', '-C', clonePath, 'symbolic-ref', '--short', 'HEAD']);
        const base = head.exitCode === 0 && validateBranchName(head.stdout.trim()) ? head.stdout.trim() : fix.base_branch;
        try {
          await this.hubAdd(clonePath, fix.name, base);
          applied.push(`bond hub add ${fix.url}`);
        } catch (err) {
          failed.push(`${fix.name}: ${(err as Error).message}`);
        }
      }
    }
    if (applied.length > 0) await this.commitHub(`bond-app: complete the hub for this run\n\n${applied.map((a) => `- ${a}`).join('\n')}`);
    return { applied, failed };
  }

  /** Set `default_agent` in a repo's .bond/bond.toml (a backup is kept to put it back). */
  async setDefaultAgent(repoPath: string, agent: string): Promise<void> {
    if (!isValidAgent(agent)) throw new HubMountError(`Invalid agent '${agent}'`);
    const file = `${HUB_DIR}/${repoPath}/.bond/bond.toml`;
    const script = [
      'f="$1"; a="$2"',
      '[ -f "$f" ] || exit 0',
      'cp -p -- "$f" "$f.bond-app-orig"',
      'if grep -q "^default_agent *=" "$f"; then',
      '  sed -i "s/^default_agent *=.*/default_agent = \"$a\"/" "$f"',
      'else',
      '  { printf \'default_agent = "%s"\\n\' "$a"; cat "$f.bond-app-orig"; } > "$f"',
      'fi',
    ].join('\n');
    await this.mustRunner(['sh', '-c', script, '--', file, agent], `default agent of ${repoPath}`);
  }

  async restoreDefaultAgent(repoPath: string): Promise<void> {
    const file = `${HUB_DIR}/${repoPath}/.bond/bond.toml`;
    await this.runner(['sh', '-c', '[ -f "$1.bond-app-orig" ] && mv -f -- "$1.bond-app-orig" "$1"; true', '--', file]);
  }

  /** The worktree where a repo's run branch is checked out, if any. */
  async worktreeOf(repoDir: string, branch: string): Promise<string | null> {
    const res = await this.runner(['git', '-C', repoDir, 'worktree', 'list', '--porcelain']);
    if (res.exitCode !== 0) return null;
    let path: string | null = null;
    for (const line of res.stdout.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      else if (line === `branch refs/heads/${branch}` && path) return path;
    }
    return null;
  }

  /** Whether a repo has the run branch. */
  async hasBranch(repoDir: string, branch: string): Promise<boolean> {
    const res = await this.runner(['git', '-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return res.exitCode === 0;
  }

  /** Bundle a branch as it is committed (the hub: its working tree is not delivered). */
  async bundleBranch(repoDir: string, branch: string, bundle: string): Promise<string> {
    const out = await this.mustRunner(
      ['sh', '-c', 'set -eu; rm -f -- "$3"; git -C "$1" bundle create -q "$3" "refs/heads/$2"; echo "head=$(git -C "$1" rev-parse "refs/heads/$2")"', '--', repoDir, branch, bundle],
      `bundle of ${repoDir}`
    );
    const sha = /head=([0-9a-f]{40})\b/.exec(out)?.[1];
    if (!sha) throw new HubMountError(`no head sha for ${repoDir}`);
    return sha;
  }

  /**
   * P1 criterion 6 & A-1: Check whether a real `bond team` command is currently executing
   * in the container by scanning `/proc/<pid>/cmdline` and checking argv elements, so
   * fallback does not compete with the leader and restoreDefaultAgent does not race.
   *
   * Note (A-1): We scan argv elements (some argv[i] whose basename is 'bond' followed by
   * argv[i+1] === 'team', or basename 'bond-team'), never matching on free substrings
   * of the command line, because the leader process (exec pi "$(cat orchestrator-prompt.txt)")
   * carries the prompt in its argv which literally contains "bond team '<branch>'".
   *
   * Fail-open design (M-2): If docker.exec fails or times out (e.g. docker daemon under load
   * or container unreachable), this returns `false` rather than blocking launches, allowing
   * recovery to proceed.
   */
  async isTeamCommandRunning(): Promise<boolean> {
    try {
      const res = await this.runner(['node', '-e', CHECK_TEAM_RUNNING_SCRIPT], 5_000);
      return res.exitCode === 0 && Boolean(res.stdout.trim());
    } catch {
      // Fail-open (M-2): On docker execution error, assume not running to prevent hanging launches
      return false;
    }
  }

  /**
   * Review L-2: whether the run's team is already open (every repo has its worktree on the
   * branch with an agent), e.g. after an orchestrator restart during the launch.
   * P1 criterion 1: with hc engine, decides reuse directly from hcClient with zero dockerClient.exec
   * calls, keeping the current docker exec behavior for herdr engine.
   */
  async teamOpen(branch: string, repoCount: number, engine = 'herdr', hcClient?: HcClient, machine?: string): Promise<boolean> {
    const client = hcClient || this.hcClient;
    const targetMachine = machine || this.hcMachine;
    if (engine === 'hc' && client && targetMachine) {
      try {
        const terminals = await client.getMachineTerminals(targetMachine);
        const liveRepoTerminals = terminals.filter(
          (t) => t.state === 'live' && t.labels?.['bond.branch'] === branch && t.name !== 'hub-leader' && !t.address?.endsWith('/t1')
        );
        if (repoCount > 0 && liveRepoTerminals.length >= repoCount) {
          return true;
        }
        return false;
      } catch {
        // Fall back to docker exec if hcClient query fails
      }
    }

    const engineEnv = engine === 'hc' ? 'BOND_TEAM_ENGINE=hc ' : '';
    const res = await this.runner(['sh', '-c', `cd ${HUB_DIR} && ${engineEnv}bond team status --json </dev/null`], 60_000);
    if (res.exitCode !== 0) return false;
    try {
      const list = JSON.parse(res.stdout) as Array<{ branch?: string; agent?: unknown }>;
      return list.filter((w) => w.branch === branch && w.agent).length >= repoCount && repoCount > 0;
    } catch {
      return false;
    }
  }

  /** The panes of the run's herdr server, or null while it is not up. */
  async herdrPanes(): Promise<string[] | null> {
    const res = await this.runner(['herdr', 'pane', 'list'], 15_000);
    if (res.exitCode !== 0) return null;
    try {
      const parsed = JSON.parse(res.stdout) as { result?: { panes?: Array<{ pane_id?: string }> } };
      return (parsed.result?.panes ?? []).map((p) => String(p.pane_id ?? '')).filter(Boolean);
    } catch {
      return null;
    }
  }

  /**
   * Start the team: herdr's TUI in an hc terminal of the run (the session the card opens),
   * then start the hub orchestrator agent (pi) in the first pane in the hub root.
   * Its prompt includes the ticket story and instructions to open the team with
   * `bond team <branch> --repos <repos> --no-table` (BOND_TEAM_NO_TABLE=1), coordinate repo
   * agents via `bond team prompt`, and report to the user (P7 criterion 9).
   */
  async launchTeam(
    hc: HcClient,
    machine: string,
    ticket: Ticket,
    repos: HubAnalysisRepo[],
    opts: { waitMs?: number; pollMs?: number; onTerminal?: (address: string) => void; defaultModel?: string | null } = {}
  ): Promise<string> {
    const waitMs = opts.waitMs ?? 180_000;
    const pollMs = opts.pollMs ?? 1000;
    const branch = ticket.target_branch;
    if (!validateBranchName(branch)) throw new HubMountError(`Invalid branch '${branch}'`);

    const teamEngine = ticket.team_engine || 'hc';

    if (teamEngine === 'herdr') {
      // P5/P7: Herdr TUI mode (selectable per ticket)
      await this.runner([
        'sh', '-c',
        'mkdir -p /home/runner/.config/herdr && ' +
        'if ! grep -q "sidebar_collapsed_mode" /home/runner/.config/herdr/config.toml 2>/dev/null; then ' +
        '  printf "\\n[ui]\\nsidebar_start_collapsed = true\\nsidebar_collapsed_mode = \\"hidden\\"\\n" >> /home/runner/.config/herdr/config.toml; ' +
        'fi'
      ], 10_000);

      const terminal = await hc.startTerminal(machine, ['herdr'], HUB_DIR, 'team');
      opts.onTerminal?.(terminal);
      const herdrDeadline = Date.now() + 30_000;
      let panes: string[] | null = null;
      while (Date.now() < herdrDeadline) {
        panes = await this.herdrPanes();
        if (panes && panes.length > 0) break;
        await new Promise((r) => setTimeout(r, pollMs));
      }
      if (!panes || panes.length === 0) throw new HubMountError('herdr did not start in the run');
      const pane = panes[0];

      await this.runner([
        'sh', '-c',
        'mkdir -p /home/runner/.pi/agent && ' +
        'node -e "const fs = require(\'fs\'); ' +
        'for (const file of [\'/home/runner/.pi/agent/trust.json\', \'/home/runner/.pi/agent/trusted.json\']) { ' +
        '  const d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, \'utf8\')) : {}; ' +
        '  d[\'/workspace/hub\'] = true; d[\'/workspace\'] = true; ' +
        '  fs.writeFileSync(file, JSON.stringify(d, null, 2)); ' +
        '}"'
      ], 15_000);

      const agents = new Map(repos.map((r) => [r, teamAgentFor(ticket, r.name)]));
      for (const [r, agent] of agents) await this.setDefaultAgent(r.path, agent);

      const story = [ticket.title, ticket.story ?? '', ticket.description ?? '', ticket.prompt ?? '']
        .filter((s) => s.trim())
        .join('\n\n');
      const repoList = repos.map((r) => r.name).join(',');
      const teamCmd = `bond team ${shq(branch)} --repos ${repoList} --no-table`;
      const promptText = [
        `You are the hub orchestrator agent for this ticket. / Eres el agente orquestador del hub para este ticket.`,
        `Ticket story / Historia del ticket:\n${story}`,
        `Instructions / Instrucciones:`,
        `1. Open the work team by running:`,
        `   ${teamCmd}`,
        `   (BOND_TEAM_NO_TABLE=1 is set in your environment).`,
        `2. Distribute tasks to the repository agents using:`,
        `   bond team prompt ${branch} "<task instructions>"`,
        `3. Coordinate repo agents via 'bond team status' and 'bond team collect', and report progress to the user here.`,
      ].join('\n\n');

      const promptPath = '/home/runner/.bond/orchestrator-prompt.txt';
      const writeRes = await this.docker.injectStdin(
        this.ctr,
        ['sh', '-c', 'mkdir -p /home/runner/.bond && exec cat > /home/runner/.bond/orchestrator-prompt.txt'],
        promptText,
        'runner',
        15_000
      );
      if (writeRes.exitCode !== 0) {
        throw new HubMountError(`Failed to write orchestrator prompt file: ${writeRes.stderr || writeRes.stdout}`);
      }

      const agentCmd = ticket.agent === 'pi' || !ticket.agent ? 'pi' : ticket.agent;
      let modelArg = '';
      const effectiveModel = ticket.model || (agentCmd === 'pi' ? opts.defaultModel : null);
      if (effectiveModel) {
        if (!MODEL_RE.test(effectiveModel)) throw new HubMountError(`Invalid model '${effectiveModel}'`);
        modelArg = `--model ${shq(effectiveModel)} `;
      }
      const runCmd = `cd ${HUB_DIR} && export BOND_TEAM_NO_TABLE=1 && exec ${leaderInvocation(agentCmd, modelArg, promptPath)}`;
      const runRes = await this.runner(['herdr', 'pane', 'run', pane, runCmd], 15_000);
      if (runRes.exitCode !== 0) throw new HubMountError(`herdr pane run failed: ${firstLine(runRes.stderr || runRes.stdout)}`);

      const teamDeadline = Date.now() + waitMs;
      let opened = false;
      while (Date.now() < teamDeadline) {
        if (await this.teamOpen(branch, repos.length)) {
          opened = true;
          break;
        }
        if (Date.now() - (teamDeadline - waitMs) > 10_000) {
          try {
            const listRes = await this.runner(['herdr', 'agent', 'list'], 10_000);
            if (listRes.exitCode === 0) {
              const data = JSON.parse(listRes.stdout);
              const agents = (data.result?.agents || []) as any[];
              const isLeader = (a: any) => {
                if (a.name === 'hub leader' || a.name === 'hub-leader' || a.name === 'leader' || a.name === 'orquestador') return true;
                const cleanCwd = a.cwd?.replace(/\/+$/, '');
                if (cleanCwd === HUB_DIR) return true;
                if (a.pane_id && (a.pane_id === pane || a.pane_id === 'w1:p1')) return true;
                return false;
              };
              const leader = agents.find(isLeader);
              if (leader) {
                const seq =
                  typeof leader.completion_seq === 'number'
                    ? leader.completion_seq
                    : Number(leader.completion_seq || 0);
                const isWaiting =
                  leader.agent_status === 'blocked' ||
                  leader.agent_status === 'waiting' ||
                  Boolean(leader.question) ||
                  ((leader.agent_status === 'idle' || leader.agent_status === 'done') && seq > 0);
                if (isWaiting) {
                  break;
                }
              }
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      if (!opened) {
        // P1 criterion 6 (M-3 de P7): if leader is currently executing bond team, wait for it
        if (await this.isTeamCommandRunning()) {
          const teamEnd = Date.now() + Math.min(waitMs, 60_000);
          while (Date.now() < teamEnd && (await this.isTeamCommandRunning())) {
            if (await this.teamOpen(branch, repos.length)) {
              opened = true;
              break;
            }
            await new Promise((r) => setTimeout(r, pollMs));
          }
        }
        if (!opened && !(await this.teamOpen(branch, repos.length))) {
          if (!(await this.isTeamCommandRunning())) {
            const fallbackCmd = `cd ${HUB_DIR} && BOND_TEAM_NO_TABLE=1 HERDR_ENV=1 HERDR_PANE_ID=${shq(pane)} bond team ${shq(branch)} --repos ${repoList} --no-table --yes </dev/null`;
            await this.runner(['sh', '-c', fallbackCmd], 60_000);
          }
        }
      }

      // P1 criterion 6: wait for any running bond team to complete before restoring default agents
      if (await this.isTeamCommandRunning()) {
        const restEnd = Date.now() + 30_000;
        while (Date.now() < restEnd && (await this.isTeamCommandRunning())) {
          await new Promise((r) => setTimeout(r, pollMs));
        }
      }

      for (const r of agents.keys()) await this.restoreDefaultAgent(r.path);
      return terminal;
    }

    // P9: HC engine (native panes per agent in Bond)
    await this.runner([
      'sh', '-c',
      'mkdir -p /home/runner/.pi/agent && ' +
      'node -e "const fs = require(\'fs\'); ' +
      'for (const file of [\'/home/runner/.pi/agent/trust.json\', \'/home/runner/.pi/agent/trusted.json\']) { ' +
      '  const d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, \'utf8\')) : {}; ' +
      '  d[\'/workspace/hub\'] = true; d[\'/workspace\'] = true; d[\'/home/runner/.herdr/worktrees\'] = true; ' +
      '  fs.writeFileSync(file, JSON.stringify(d, null, 2)); ' +
      '}"'
    ], 15_000);

    // Decision 2026-11-25 (usuario): a hub run opens ONE session, the hub leader (gru), not a
    // team. Opening repo agents spends tokens; the leader does it with `bond team` only if
    // the person asks. The leader gets the story, the hub's repos and which of them already
    // have the run branch (a ticket from a PR: D5 created it from origin), and works on the
    // repos from the hub itself (`git switch <branch>` in a repo before touching it).
    const story = [ticket.title, ticket.story ?? '', ticket.description ?? '', ticket.prompt ?? '']
      .filter((s) => s.trim())
      .join('\n\n');
    const repoLines: string[] = [];
    for (const r of repos) {
      const has = await this.runner(['git', '-C', `${HUB_DIR}/${r.path}`, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      repoLines.push(has.exitCode === 0
        ? `- ${r.name} (${r.path}): ya tiene la rama ${branch} (del remoto); \`git -C ${r.path} switch ${branch}\` antes de tocarlo.`
        : `- ${r.name} (${r.path}): sin la rama; si hay que cambiarlo, \`git -C ${r.path} switch -c ${branch} origin/${r.base}\`.`);
    }
    const repoList = repos.map((r) => r.name).join(',');
    const promptText = ticket.loop?.enabled ? 'Eres Gru. Espera a que la persona inicie el loop. No programes ni abras agentes.' : [
      `Eres gru, el agente principal de este run, en la raíz del hub (${HUB_DIR}). Trabajas solo: no hay otros agentes abiertos.`,
      `Historia del ticket:\n${story}`,
      `Rama del run: ${branch}. Repos del hub:\n${repoLines.join('\n')}`,
      [
        'Cómo trabajar:',
        '1. Lee la historia y el código de los repos implicados y trabaja tú desde el hub. Al acabar, deja los cambios commiteados en la rama del run de cada repo que toques; bond-app entrega desde ahí (push y PR por repo).',
        `2. No abras agentes por repo por tu cuenta: cuestan tokens. Si la tarea lo pide, propónselo a la persona y, solo si te lo pide, ábrelos con \`bond team ${shq(branch)} --repos <repos> --engine hc --no-table\` (repos de: ${repoList}) y repártelos con \`bond team prompt\`.`,
        '3. Informa aquí de lo que haces y pregunta lo que no esté claro.',
      ].join('\n'),
    ].join('\n\n');

    const promptPath = '/home/runner/.bond/orchestrator-prompt.txt';
    const writeRes = await this.docker.injectStdin(
      this.ctr,
      ['sh', '-c', 'mkdir -p /home/runner/.bond && exec cat > /home/runner/.bond/orchestrator-prompt.txt'],
      promptText,
      'runner',
      15_000
    );
    if (writeRes.exitCode !== 0) {
      throw new HubMountError(`Failed to write orchestrator prompt file: ${writeRes.stderr || writeRes.stdout}`);
    }

    const agentCmd = ticket.agent === 'pi' || !ticket.agent ? 'pi' : ticket.agent;
    let modelArg = '';
    const effectiveModel = ticket.model || (agentCmd === 'pi' ? opts.defaultModel : null);
    if (effectiveModel) {
      if (!MODEL_RE.test(effectiveModel)) throw new HubMountError(`Invalid model '${effectiveModel}'`);
      modelArg = `--model ${shq(effectiveModel)} `;
    }
    // Its own tab (no herdr.tab label: t1 is the bond-init shell's), named gru like the
    // main agent of a single-repo run, and signing its decisions as <kind>/gru (bond 1.16.8).
    const leaderShellCmd = `cd ${HUB_DIR} && export BOND_TEAM_ENGINE=hc BOND_TEAM_NO_TABLE=1 BOND_AGENT=${shq(`${agentCmd}/gru`)} && exec ${leaderInvocation(agentCmd, modelArg, promptPath)}`;
    const terminal = await hc.startTerminal(machine, ['sh', '-c', leaderShellCmd], HUB_DIR, 'gru');
    opts.onTerminal?.(terminal);
    return terminal;
  }
}

/**
 * LOOP P0: the hub leader's command line, unattended like every other launch (agent-flags.ts):
 * `<agent> <its options> [--model m] [-i] "$(cat <prompt file>)"`.
 */
export function leaderInvocation(agentCmd: string, modelArg: string, promptPath: string): string {
  const flags = isValidAgent(agentCmd) ? unattendedFlags(agentCmd) : { before: [], promptFlag: null };
  const before = flags.before.map((f) => `${f} `).join('');
  const promptFlag = flags.promptFlag ? `${flags.promptFlag} ` : '';
  return `${agentCmd} ${before}${modelArg}${promptFlag}"$(cat ${promptPath})"`;
}

/** The hub name for a created hub: the ticket id, safe for paths. */
export function hubNameFor(ticket: Ticket): string {
  return `hub-${ticket.id}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 64);
}

/**
 * A URL for a repo without one: the same owner as the hub (or as the ticket's first
 * repo), if the token can read it. `canRead` asks GitHub.
 */
export async function proposeUrls(
  hub: HubToml,
  ticket: Ticket,
  canRead: (owner: string, repo: string) => Promise<boolean>
): Promise<Record<string, string>> {
  const owner = githubParts(ticket.hub_url || ticket.repo_url)?.owner;
  const out: Record<string, string> = {};
  if (!owner) return out;
  for (const r of hub.repos) {
    if (r.url) continue;
    try {
      if (await canRead(owner, r.name)) out[r.name] = `https://github.com/${owner}/${r.name}.git`;
    } catch {
      // no proposal: a person fills the url in
    }
  }
  return out;
}

export const CHECK_TEAM_RUNNING_SCRIPT = `
const fs = require('fs');
const path = require('path');
try {
  const pids = fs.readdirSync('/proc').filter((p) => /^\\d+$/.test(p));
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    try {
      const raw = fs.readFileSync('/proc/' + pid + '/cmdline');
      if (!raw || raw.length === 0) continue;
      const parts = raw.toString('utf8').split('\\0').filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const base = path.basename(parts[i]).replace(/\\.[cm]?js$/, '');
        if (base === 'bond-team') {
          process.stdout.write('running\\n');
          process.exit(0);
        }
        if (base === 'bond' && parts[i + 1] === 'team') {
          process.stdout.write('running\\n');
          process.exit(0);
        }
      }
    } catch {}
  }
} catch {}
process.exit(1);
`.trim().replace(/\n\s*/g, ' ');

/**
 * P1 criterion 6 & A-1: Evaluates whether a process's argv elements represent
 * a real `bond team` invocation, rather than substring matching the whole command line.
 */
export function isBondTeamArgv(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const base = path.basename(argv[i]).replace(/\.[cm]?js$/, '');
    if (base === 'bond-team') {
      return true;
    }
    if (base === 'bond' && argv[i + 1] === 'team') {
      return true;
    }
  }
  return false;
}

export type { HubProbe };
