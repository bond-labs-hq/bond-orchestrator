/**
 * «Nuevo hub» (menu Hubs): create a bond hub from the UI, without a terminal.
 *
 * The hub's repo comes from one of two places: bond-app creates it empty with the person's
 * credential (GitHub: the user or one of their organizations; Azure DevOps: a project of
 * the configured organization), or the person pastes the URL of an empty repo. Then a
 * short-lived runner container (network bridge, no mounts, removed at the end) clones it,
 * runs `bond hub init --yes` and one `bond hub add <url> --description` per repo, commits
 * and pushes the hub's base branch. The tokens reach the container only on stdin
 * (GIT_SETUP_COMMAND, 0600 files behind a credential helper); every other step runs as
 * `runner` without them.
 *
 * The member repos are left as their remote has them: `bond hub add` commits bond's config
 * in a repo that has none, but that commit is local and would need a push to their base
 * branch, so the hub pins each one at its remote base instead (the runs prepare them).
 */
import crypto from 'node:crypto';
import type { DockerClient } from '../runner/docker-client.ts';
import { validateBranchName } from '../types.ts';
import { repoHostOf, repoLabel, validateRepoUrl } from './repo-host.ts';
import { GIT_SETUP_COMMAND } from './delivery.ts';
import { parseHubToml, repoNameFromUrl } from './hub.ts';

export const HUB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const AZURE_PROJECT_RE = /^[^/\\?#%*:|"<>\n]{1,64}$/;
export const HUB_CREATE_MAX_REPOS = 30;
const DESCRIPTION_MAX = 200;

export type HubTarget =
  | { kind: 'existing'; url: string }
  | { kind: 'github'; owner: string; repo: string; private: boolean }
  | { kind: 'azure'; project: string; repo: string };

export interface HubCreateInput {
  /** A hub (default) or a catalog of skills, commands and MCP servers (`bond catalog create`). */
  kind?: 'hub' | 'catalog';
  name: string;
  base: string;
  target: HubTarget;
  repos: Array<{ url: string; base: string; description?: string }>;
  /**
   * Open a PR in each repo that had no bond, with bond's config, to its base branch (the one
   * its vertical PRs go to). Off: the repos stay as they are (the runs give them bond).
   */
  align: boolean;
}

/** The config PRs come from `chore/bond-config-<hub>` in each repo (a suffix when taken). */
export const BOND_CONFIG_PREFIX = 'chore/bond-config-';

/** The config branch of a hub: `chore/bond-config-<hub name>`, a valid git branch name. */
export function bondConfigBranch(hubName: string): string {
  const slug = hubName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'hub';
  return `${BOND_CONFIG_PREFIX}${slug}`;
}

export class HubCreateError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'HubCreateError';
    this.status = status;
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** The request body as a HubCreateInput, or a HubCreateError saying what is wrong. */
export function parseHubCreateInput(body: Record<string, unknown>): HubCreateInput {
  const name = str(body.name);
  if (!HUB_NAME_RE.test(name)) throw new HubCreateError('El nombre del hub: letras, números, «-», «_» o «.», hasta 64');
  const base = str(body.base) || 'main';
  if (!validateBranchName(base)) throw new HubCreateError(`Rama base no válida: '${base}'`);
  const t = (body.target ?? {}) as Record<string, unknown>;
  let target: HubTarget;
  if (t.kind === 'existing') {
    const url = str(t.url);
    if (!validateRepoUrl(url)) throw new HubCreateError('La URL del repo del hub: https://github.com/<dueño>/<repo> o https://dev.azure.com/<org>/<proyecto>/_git/<repo>');
    target = { kind: 'existing', url };
  } else if (t.kind === 'github') {
    const owner = str(t.owner);
    const repo = str(t.repo) || name;
    if (!GITHUB_OWNER_RE.test(owner)) throw new HubCreateError('Elige el dueño del repo en GitHub');
    if (!REPO_NAME_RE.test(repo)) throw new HubCreateError(`Nombre de repo no válido: '${repo}'`);
    target = { kind: 'github', owner, repo, private: t.private !== false };
  } else if (t.kind === 'azure') {
    const project = str(t.project);
    const repo = str(t.repo) || name;
    if (!AZURE_PROJECT_RE.test(project)) throw new HubCreateError('Elige el proyecto de Azure DevOps');
    if (!REPO_NAME_RE.test(repo) || repo.length > 64) throw new HubCreateError(`Nombre de repo no válido: '${repo}'`);
    target = { kind: 'azure', project, repo };
  } else {
    throw new HubCreateError("'target.kind' debe ser github, azure o existing");
  }
  const list = Array.isArray(body.repos) ? body.repos : [];
  if (list.length > HUB_CREATE_MAX_REPOS) throw new HubCreateError(`Como mucho ${HUB_CREATE_MAX_REPOS} repos`);
  const repos: HubCreateInput['repos'] = [];
  const names = new Set<string>();
  for (const raw of list) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const url = str(r.url);
    if (!validateRepoUrl(url)) throw new HubCreateError(`Repo no válido: '${url.slice(0, 200)}'`);
    let repoName: string;
    try {
      repoName = repoNameFromUrl(url).toLowerCase();
    } catch {
      throw new HubCreateError(`No sé nombrar el repo de '${url.slice(0, 200)}'`);
    }
    if (names.has(repoName)) throw new HubCreateError(`Dos repos se llamarían '${repoName}' en el hub`);
    names.add(repoName);
    const repoBase = str(r.base) || 'main';
    if (!validateBranchName(repoBase)) throw new HubCreateError(`Rama base no válida para ${repoLabel(url)}: '${repoBase}'`);
    const description = str(r.description).replace(/\s+/g, ' ');
    if (description.length > DESCRIPTION_MAX) throw new HubCreateError(`La descripción de ${repoLabel(url)} pasa de ${DESCRIPTION_MAX} caracteres`);
    repos.push({ url, base: repoBase, ...(description ? { description } : {}) });
  }
  return { name, base, target, repos, align: body.align !== false };
}

/**
 * Inside the container, as runner (no secrets): clone the hub's repo (it must be empty),
 * `bond hub init`, one `bond hub add` per repo (url, base, description in triples), pin
 * every submodule at its remote branch and commit. The push is a separate step, after
 * bond-app has read hub.toml back.
 */
export const HUB_CREATE_SCRIPT = [
  'set -eu',
  'url="$1"; name="$2"; base="$3"; cfgbranch="$4"; shift 4',
  'dir="$HOME/hub-new"',
  'rm -rf "$dir"',
  'git clone -q -- "$url" "$dir"',
  'cd "$dir"',
  'if git rev-parse -q --verify HEAD >/dev/null 2>&1 || [ -n "$(git ls-remote --heads origin)" ]; then',
  '  echo "el repo del hub no está vacío: bond-app solo crea el hub en un repo sin commits" >&2; exit 20',
  'fi',
  // The hub's first commit goes to main; a gitflow hub gets its develop (its base) from there.
  'git symbolic-ref HEAD refs/heads/main',
  'echo "==> bond hub init (base $base)"',
  'bond hub init --yes --name "$name" --base "$base" </dev/null',
  // Every `bond hub add` first: each one syncs the whole hub (and gives bond to repos without
  // it, on whatever branch they are), so the repos are placed after the last one.
  'add_all() {',
  '  while [ "$#" -ge 4 ]; do',
  '    u="$1"; b="$2"; d="$3"; shift 4',
  '    echo "==> bond hub add $u (base $b)"',
  '    if [ -n "$d" ]; then bond hub add "$u" --base "$b" --description "$d" --yes </dev/null',
  '    else bond hub add "$u" --base "$b" --yes </dev/null; fi',
  '  done',
  '}',
  // bond commits its config on the repo's current branch whatever --base says: put each repo
  // on its base, carry that commit there for the PR, and pin the hub at the remote base.
  // Each repo: url, base, description, and whether it gets a config PR (1/0).
  'place_all() {',
  '  while [ "$#" -ge 4 ]; do',
  '    u="$1"; b="$2"; align="$4"; shift 4',
  '    key=$(git config -f .gitmodules --get-regexp "^submodule\\..*\\.url$" | while read -r k v; do [ "$v" = "$u" ] && echo "$k"; done | head -n 1)',
  '    [ -n "$key" ] || { echo "bond hub add no dejó $u en .gitmodules" >&2; exit 21; }',
  '    path=$(git config -f .gitmodules --get "${key%.url}.path")',
  '    (',
  '      cd "$path"',
  '      git fetch -q origin "$b" || { echo "el repo $u no tiene la rama $b" >&2; exit 22; }',
  '      c=""',
  '      if [ "$(git log -1 --format=%s)" = "chore: add bond config" ] && ! git merge-base --is-ancestor HEAD "origin/$b"; then c=$(git rev-parse HEAD); fi',
  '      git checkout -q -B "$b" "origin/$b"',
  '      if [ -n "$c" ] && [ "$align" = 1 ]; then',
  '        if git cherry-pick "$c" >/dev/null 2>&1; then',
  // Another hub's config branch may be there already: never overwrite it, take the next name.
  '          br="$cfgbranch"; n=1',
  '          while git ls-remote --exit-code --heads origin "$br" >/dev/null 2>&1 && [ "$n" -lt 20 ]; do n=$((n+1)); br="$cfgbranch-$n"; done',
  '          if git push -q origin "HEAD:refs/heads/$br" 2>/dev/null; then echo "BOND_PR $u $b $br";',
  '          else echo "BOND_NOPR $u no se pudo subir la rama $br (¿el repo limita qué ramas se pueden crear?)"; fi',
  '        else git cherry-pick --abort 2>/dev/null || true; echo "BOND_NOPR $u la config de bond no encaja en $b"; fi',
  '        git reset -q --hard "origin/$b"',
  '      fi',
  '    ) || exit $?',
  '  done',
  '}',
  'add_all "$@"',
  'place_all "$@"',
  'git add -A',
  'git diff --cached --quiet || git commit -qm "bond hub: $name"',
  'if [ "$base" != main ]; then git branch -f "$base"; fi',
].join('\n');

/**
 * «Nuevo catálogo», inside the container as runner: clone the catalog's repo (empty),
 * `bond catalog create` (catalog.toml, skills/, commands/ and mcps/ with their READMEs),
 * `bond catalog check`, and commit on main. The push is HUB_PUSH_SCRIPT (same folder).
 */
export const CATALOG_CREATE_SCRIPT = [
  'set -eu',
  'url="$1"; name="$2"',
  'dir="$HOME/hub-new"',
  'rm -rf "$dir"',
  'git clone -q -- "$url" "$dir"',
  'cd "$dir"',
  'if git rev-parse -q --verify HEAD >/dev/null 2>&1 || [ -n "$(git ls-remote --heads origin)" ]; then',
  '  echo "el repo del catálogo no está vacío: bond-app solo crea el catálogo en un repo sin commits" >&2; exit 20',
  'fi',
  'git symbolic-ref HEAD refs/heads/main',
  'echo "==> bond catalog create --name $name"',
  'bond catalog create --name "$name" </dev/null',
  'bond catalog check </dev/null',
  'git add -A',
  'git commit -qm "bond catalog: $name"',
].join('\n');

/** The catalog request: its name and where its repo comes from (the hub's rules). */
export function parseCatalogCreateInput(body: Record<string, unknown>): HubCreateInput {
  const parsed = parseHubCreateInput({ ...body, base: 'main', repos: [], align: false });
  return { ...parsed, kind: 'catalog', repos: [], align: false };
}

/** Push the hub: main (its first commit) and, with gitflow, its base too (the credential helper has the token). */
export const HUB_PUSH_SCRIPT = 'set -eu; cd "$HOME/hub-new"; git push -q origin refs/heads/main:refs/heads/main; if [ "$1" != main ]; then git push -q origin "refs/heads/$1:refs/heads/$1"; fi';

/** The script's report: the repos whose bond config is waiting in bond/config (for a PR), and the ones that could not. */
export function parseAlignment(stdout: string): { prs: Array<{ url: string; base: string; head: string }>; problems: string[] } {
  const prs: Array<{ url: string; base: string; head: string }> = [];
  const problems: string[] = [];
  for (const line of stdout.split('\n')) {
    const pr = /^BOND_PR (\S+) (\S+) (\S+)$/.exec(line.trim());
    if (pr) prs.push({ url: pr[1], base: pr[2], head: pr[3] });
    const no = /^BOND_NOPR (\S+) (.+)$/.exec(line.trim());
    if (no) problems.push(`${repoLabel(no[1])}: ${no[2]}`);
  }
  return { prs, problems };
}

export type HubJobState = 'running' | 'done' | 'failed';

export interface HubJob {
  id: string;
  /** What it creates: a hub or a catalog. */
  kind: 'hub' | 'catalog';
  name: string;
  state: HubJobState;
  /** What it is doing now, for the dialog. */
  step: string;
  /** The hub's repo once known (created or given). */
  hub_url: string | null;
  /** True when bond-app created that repo in this job. */
  created_repo: boolean;
  error: string | null;
  /** The PRs with bond's config (repo, url; `reused`: another hub's PR still open, not a new one), and what could not be opened. */
  prs: Array<{ repo: string; url: string; reused?: boolean }>;
  pr_problems: string[];
  log: string[];
  started_at: string;
  finished_at: string | null;
}

type ExecResult = { stdout: string; stderr: string; exitCode: number };

export interface HubCreatorDeps {
  docker: Pick<DockerClient, 'createAndStartContainer' | 'waitForHealthy' | 'exec' | 'injectStdin' | 'stopAndRemoveContainer'>;
  image: string;
  instanceId?: string;
  /** Create the hub's repo on its host; returns its clone URL. */
  createRepo(target: Exclude<HubTarget, { kind: 'existing' }>, description: string): Promise<string>;
  /** The token for a repo URL (GitHub token, or the org's Azure PAT), or null. */
  tokenFor(url: string): string | null;
  identity(url: string): { name: string; email: string };
  addFavorite(url: string): void;
  /** An open PR in that repo from a `chore/bond-config-*` branch (another hub's), or null. */
  findBondConfigPr(url: string): Promise<{ url: string; head: string } | null>;
  /** Open (or find) the PR `head` -> `base` in a repo; returns its web URL. */
  openPullRequest(url: string, pr: { head: string; base: string; title: string; body: string }): Promise<string>;
  now?: () => Date;
  /** Where each step goes besides the job (orchestrator.log by default); never a token (they are redacted before). */
  log?: (line: string) => void;
}

const RUNNER_ENV = ['env', 'HOME=/home/runner', 'USER=runner', 'GIT_TERMINAL_PROMPT=0'];
const LOG_MAX = 60;

function hostOf(url: string): string | null {
  const h = repoHostOf(url);
  return h === 'azure' ? 'dev.azure.com' : h === 'github' ? 'github.com' : null;
}

export class HubCreator {
  private deps: HubCreatorDeps;
  private jobs = new Map<string, HubJob>();

  constructor(deps: HubCreatorDeps) {
    this.deps = deps;
  }

  get(id: string): HubJob | null {
    const j = this.jobs.get(id);
    return j ? { ...j, log: [...j.log], prs: [...j.prs], pr_problems: [...j.pr_problems] } : null;
  }

  /** Whether a job is still running (one at a time: they share nothing, but it keeps it simple). */
  busy(): boolean {
    return [...this.jobs.values()].some((j) => j.state === 'running');
  }

  /**
   * Check what can be checked at once (credentials for every host), then run the job in
   * the background. Returns the job to poll.
   */
  start(input: HubCreateInput): HubJob {
    if (this.busy()) throw new HubCreateError('Ya se está creando un hub: espera a que acabe', 409);
    const hubUrlKnown = input.target.kind === 'existing' ? input.target.url : null;
    const hubHost = hubUrlKnown ?? (input.target.kind === 'github' ? 'https://github.com/x/y' : null);
    if (hubHost && !this.deps.tokenFor(hubHost)) {
      throw new HubCreateError(input.target.kind === 'existing' ? `Sin credencial para ${repoLabel(hubHost)}: configúrala en Ajustes` : 'Sin sesión de GitHub: configúrala en Ajustes', 409);
    }
    for (const r of input.repos) {
      if (!this.deps.tokenFor(r.url)) throw new HubCreateError(`Sin credencial para ${repoLabel(r.url)}: configúrala en Ajustes`, 409);
    }
    const now = (this.deps.now ?? (() => new Date()))();
    const job: HubJob = {
      id: crypto.randomBytes(6).toString('hex'),
      kind: input.kind ?? 'hub',
      name: input.name,
      state: 'running',
      step: 'Empezando',
      hub_url: hubUrlKnown,
      created_repo: false,
      error: null,
      prs: [],
      pr_problems: [],
      log: [],
      started_at: now.toISOString(),
      finished_at: null,
    };
    this.jobs.set(job.id, job);
    for (const old of [...this.jobs.keys()].slice(0, Math.max(0, this.jobs.size - 20))) this.jobs.delete(old);
    void this.run(job, input);
    return this.get(job.id)!;
  }

  private note(job: HubJob, step: string | null, line?: string): void {
    if (step) job.step = step;
    for (const l of (line ?? step ?? '').split('\n').map((x) => x.trimEnd()).filter(Boolean)) {
      job.log.push(l);
      (this.deps.log ?? ((x: string) => console.log(x)))(`[bond-app] ${job.kind === 'catalog' ? 'catalog' : 'hub'} ${job.name} (${job.id}): ${l}`);
    }
    if (job.log.length > LOG_MAX) job.log.splice(0, job.log.length - LOG_MAX);
  }

  /** The job, start to end; never throws (the job keeps the error). */
  async run(job: HubJob, input: HubCreateInput): Promise<void> {
    const secrets: string[] = [];
    const redact = (text: string) => secrets.reduce((s, t) => (t ? s.split(t).join('***') : s), text);
    let container: string | null = null;
    try {
      if (input.target.kind !== 'existing') {
        this.note(job, `Creando el repo ${input.target.kind === 'github' ? `${input.target.owner}/${input.target.repo} en GitHub` : `${input.target.project}/${input.target.repo} en Azure DevOps`}`);
        job.hub_url = await this.deps.createRepo(input.target, job.kind === 'catalog' ? `Catálogo de bond: ${input.name}` : `Hub de bond: ${input.name}`);
        job.created_repo = true;
        this.note(job, null, `repo creado: ${job.hub_url}`);
      }
      const hubUrl = job.hub_url!;
      const creds: Array<{ host: string; token: string }> = [];
      for (const url of [hubUrl, ...input.repos.map((r) => r.url)]) {
        const host = hostOf(url);
        if (!host || creds.some((c) => c.host === host)) continue;
        const token = this.deps.tokenFor(url);
        if (!token) throw new HubCreateError(`Sin credencial para ${repoLabel(url)}`);
        creds.push({ host, token });
        secrets.push(token);
      }

      this.note(job, 'Preparando un contenedor');
      const runId = `hub-${job.id}`;
      const info = await this.deps.docker.createAndStartContainer({
        runId,
        ticketId: 'hub-create',
        instanceId: this.deps.instanceId,
        image: this.deps.image,
        network: 'bridge',
      });
      container = info.containerName;
      await this.deps.docker.waitForHealthy(container, 30_000);
      const { name, email } = this.deps.identity(hubUrl);
      const setup = await this.deps.docker.injectStdin(container, GIT_SETUP_COMMAND, JSON.stringify({ name, email, branch: input.base, repos: [], creds }), 'runner', 30_000);
      if (setup.exitCode !== 0) throw new HubCreateError(`git en el contenedor: ${redact(setup.stderr || setup.stdout).slice(0, 300)}`);

      if (job.kind === 'catalog') {
        this.note(job, 'Creando el catálogo');
        const made = await this.exec(container, ['sh', '-c', CATALOG_CREATE_SCRIPT, 'bond-catalog-create', hubUrl, input.name], 180_000);
        this.note(job, null, redact(`${made.stdout}\n${made.stderr}`).split('\n').slice(-12).join('\n'));
        if (made.exitCode !== 0) {
          const why = redact(made.stderr || made.stdout).trim().split('\n').filter(Boolean).pop() ?? `exit ${made.exitCode}`;
          throw new HubCreateError(made.exitCode === 20 ? 'El repo del catálogo no está vacío: usa uno sin commits' : `bond catalog: ${why.slice(0, 300)}`);
        }
        this.note(job, 'Subiendo la rama main');
        const pushedCat = await this.exec(container, ['sh', '-c', HUB_PUSH_SCRIPT, 'bond-hub-push', 'main'], 180_000);
        if (pushedCat.exitCode !== 0) throw new HubCreateError(`push: ${redact(pushedCat.stderr || pushedCat.stdout).trim().split('\n').pop()?.slice(0, 300) ?? `exit ${pushedCat.exitCode}`}`);
        job.state = 'done';
        this.note(job, 'Catálogo creado', `catálogo ${input.name} en ${hubUrl}: úsalo en un repo con bond catalog add ${hubUrl}`);
        return;
      }

      // A repo shared with another hub may have its config PR open already: no second one.
      const prFor = new Map<string, boolean>();
      for (const r of input.repos) {
        let open: { url: string; head: string } | null = null;
        if (input.align) {
          try {
            open = await this.deps.findBondConfigPr(r.url);
          } catch {
            open = null; // unknown: try our own
          }
        }
        if (open) {
          job.prs.push({ repo: repoLabel(r.url), url: open.url, reused: true });
          this.note(job, null, `${repoLabel(r.url)}: ya tiene abierta la PR de config de bond ${open.url}`);
        }
        prFor.set(r.url, input.align && !open);
      }
      this.note(job, `Creando el hub con ${input.repos.length} repo${input.repos.length === 1 ? '' : 's'}`);
      const args = [hubUrl, input.name, input.base, bondConfigBranch(input.name), ...input.repos.flatMap((r) => [r.url, r.base, r.description ?? '', prFor.get(r.url) ? '1' : '0'])];
      const made = await this.exec(container, ['sh', '-c', HUB_CREATE_SCRIPT, 'bond-hub-create', ...args], 600_000);
      this.note(job, null, redact(`${made.stdout}\n${made.stderr}`).split('\n').slice(-25).join('\n'));
      if (made.exitCode !== 0) {
        const why = redact(made.stderr || made.stdout).trim().split('\n').filter(Boolean).pop() ?? `exit ${made.exitCode}`;
        throw new HubCreateError(made.exitCode === 20 ? 'El repo del hub no está vacío: usa uno sin commits' : `bond hub: ${why.slice(0, 300)}`);
      }
      const alignment = parseAlignment(made.stdout);

      // What bond wrote, before it goes out: every repo asked for is in hub.toml.
      const toml = await this.exec(container, ['cat', '/home/runner/hub-new/hub.toml']);
      if (toml.exitCode !== 0) throw new HubCreateError('bond hub init no dejó hub.toml');
      const hub = parseHubToml(toml.stdout, hubUrl);
      const missing = input.repos.filter((r) => !hub.repos.some((h) => (h.url ?? '').toLowerCase().replace(/\.git$/, '') === r.url.toLowerCase().replace(/\.git$/, '')));
      if (missing.length > 0) throw new HubCreateError(`bond hub add no añadió ${missing.map((m) => repoLabel(m.url)).join(', ')}`);

      this.note(job, input.base === 'main' ? 'Subiendo la rama main' : `Subiendo las ramas main y ${input.base}`);
      const pushed = await this.exec(container, ['sh', '-c', HUB_PUSH_SCRIPT, 'bond-hub-push', input.base], 180_000);
      if (pushed.exitCode !== 0) throw new HubCreateError(`push: ${redact(pushed.stderr || pushed.stdout).trim().split('\n').pop()?.slice(0, 300) ?? `exit ${pushed.exitCode}`}`);

      this.deps.addFavorite(hubUrl);
      // bond's config for the repos that had none, as a PR to each one's base.
      job.pr_problems.push(...alignment.problems);
      for (const pr of alignment.prs) {
        this.note(job, `Abriendo la PR de config de bond en ${repoLabel(pr.url)}`);
        try {
          const web = await this.deps.openPullRequest(pr.url, {
            head: pr.head,
            base: pr.base,
            title: `bond: configuración para el hub ${input.name}`,
            body: [
              `Este repo entra en el hub **${input.name}** (${hubUrl}), con \`${pr.base}\` como rama base: de ella salen los runs y a ella van sus PR.`,
              '',
              'La PR añade la configuración de bond (`bond init`): `.bond/bond.toml`, la config de los agentes, las skills y el bloque de bond en `AGENTS.md`. No toca código.',
              '',
              'Mientras no se fusione, los runs del hub preparan esa config ellos mismos (con un aviso que no los bloquea).',
              '',
              '_Abierta por bond-app al crear el hub._',
            ].join('\n'),
          });
          job.prs.push({ repo: repoLabel(pr.url), url: web });
          this.note(job, null, `PR: ${web}`);
        } catch (err) {
          job.pr_problems.push(`${repoLabel(pr.url)}: ${redact((err as Error).message).slice(0, 200)}`);
        }
      }
      job.state = 'done';
      this.note(job, 'Hub creado', `hub ${input.name} en ${hubUrl} (añadido a favoritos)`);
    } catch (err) {
      job.state = 'failed';
      let message = redact((err as Error)?.message ?? String(err));
      if (job.created_repo && job.hub_url) message += `. El repo ${job.hub_url} ya está creado y vacío: reintenta con «Usar uno vacío» y su URL`;
      job.error = message;
      this.note(job, 'Error', message);
    } finally {
      if (container) await this.deps.docker.stopAndRemoveContainer(container).catch(() => 0);
      job.finished_at = (this.deps.now ?? (() => new Date()))().toISOString();
    }
  }

  private exec(container: string, cmd: string[], timeoutMs = 60_000): Promise<ExecResult> {
    return this.deps.docker.exec(container, [...RUNNER_ENV, ...cmd], 'runner', timeoutMs);
  }
}
