import { validateBranchName, validateGitHubUrl, type Run, type Ticket } from '../types.ts';
import { validateRepoUrl } from './repo-host.ts';

/**
 * P4: delivery of a run (commit, push of `feat/<ticket>`, pull request).
 *
 * With D20 the token can write to every repo of the account, so the limit is here: the
 * orchestrator, not the agent, pushes, and only the ticket's branch to the ticket's repo.
 * The agent never holds the token: it reaches the container only on stdin of a root
 * `docker exec` (D8) that pushes from a fresh repository with no hooks and no config the
 * agent could have written.
 */

export class PushNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushNotAllowedError';
  }
}

function normalizeRepoUrl(url: string): string {
  return url.trim().replace(/\.git$/, '').toLowerCase();
}

/**
 * Criterion 2: a run may push only its ticket's branch (never the base branch) to its
 * ticket's repo. Anything else is refused before any command runs.
 */
export function assertPushTarget(ticket: Ticket, repoUrl: string, branch: string): void {
  // GitHub or Azure Repos (plan bond-app-azure-jira P1); hubs stay GitHub (below).
  if (!validateRepoUrl(repoUrl) || normalizeRepoUrl(repoUrl) !== normalizeRepoUrl(ticket.repo_url)) {
    throw new PushNotAllowedError(`Push refused: '${repoUrl}' is not this ticket's repo (${ticket.repo_url})`);
  }
  if (!validateBranchName(branch) || branch.startsWith('refs/') || branch !== ticket.target_branch) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is not this ticket's branch (${ticket.target_branch})`);
  }
  if (branch === ticket.base_branch) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is the base branch`);
  }
}

/**
 * P5: the same guarantee per repo of a hub run. The repos of the run (the hub's, as the
 * analysis found them, and the hub itself) are the only targets; the branch is only the
 * ticket's and never that repo's base.
 */
export function assertHubPushTarget(ticket: Ticket, allowedUrls: string[], repoUrl: string, branch: string, base: string): void {
  const allowed = new Set(allowedUrls.map(normalizeRepoUrl));
  if (!validateRepoUrl(repoUrl) || !allowed.has(normalizeRepoUrl(repoUrl))) {
    throw new PushNotAllowedError(`Push refused: '${repoUrl}' is not a repo of this run`);
  }
  if (!validateBranchName(branch) || branch.startsWith('refs/') || branch !== ticket.target_branch) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is not this ticket's branch (${ticket.target_branch})`);
  }
  if (!validateBranchName(base) || branch === base) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is the base branch of ${repoUrl}`);
  }
}

/** P5: a hub repo's bundle (one per repo, so a retry never mixes them). */
export function bundlePathFor(name: string): string {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new PushNotAllowedError(`Invalid repo name '${name}'`);
  return `/tmp/bond-delivery-${name}.bundle`;
}

/** Where the runner leaves the bundle of the run's branch for the root push. */
export const BUNDLE_PATH = '/tmp/bond-delivery.bundle';

/** Exit codes of COMMIT_SCRIPT the orchestrator maps to a run outcome. */
export const COMMIT_EXIT = { treeChanged: 9 } as const;

/**
 * Límite y garantías de la guarda MEDIUM-2 (M-1, M-2, M-3):
 * - M-1: Si la captura del árbol de trabajo falla antes de la verificación (con verify_commands no vacío),
 *   la entrega falla en cerrado y el run se bloquea (no se entrega sin verificar).
 * - M-2: El commit se genera directamente desde el árbol verificado usando un índice temporal
 *   (GIT_INDEX_FILE) y `git commit-tree`, garantizando que el índice compartido (.git/index) con el
 *   agente vivo no puede interponerse ni alterar el commit.
 * - M-3: Para cerrar el «flip-flop», el orquestador verifica el árbol de trabajo al inicio de la
 *   verificación, después de cada comando de verificación y antes del commit. Como límite documentado:
 *   si un proceso en el contenedor mutara un archivo y lo restaurara exactamente a su estado inicial
 *   en medio de la ejecución de un mismo comando (flip-flop intra-comando), el árbol final verificado
 *   coincide idénticamente con el commit, pero para hermetismo completo contra agentes hostiles se
 *   requeriría congelar los procesos del contenedor (cgroups freezer) o montar el árbol en solo lectura.
 *
 * Runs as `runner` in the clone before verification to capture the working tree sha (MEDIUM-2).
 * Args: directory (default /workspace/repo).
 */
export const TREE_SCRIPT = [
  'set -eu',
  'cd "${1:-/workspace/repo}"',
  'tmp_index=$(mktemp)',
  'rm -f "$tmp_index"',
  'trap \'rm -f "$tmp_index"\' EXIT',
  'if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then',
  '  GIT_INDEX_FILE="$tmp_index" git read-tree HEAD',
  'fi',
  'GIT_INDEX_FILE="$tmp_index" git -c core.hooksPath=/dev/null add -A',
  'echo "tree=$(GIT_INDEX_FILE="$tmp_index" git write-tree)"',
].join('\n');

/**
 * Runs as `runner` in the clone. Args: target branch, commit message, author name, author
 * email, clone directory (optional), bundle path (optional), expected tree sha (optional, MEDIUM-2).
 * Commits whatever the agent left (hooks off), refuses if the clone is not on the
 * run's branch or if the tree changed after verification, bundles that branch and prints its head sha.
 * Nothing it prints decides what is pushed (review HIGH-1: the agent controls the clone and /tmp):
 * root checks the bundle against this sha and measures the branch against the real base from GitHub.
 *
 * M-2: Uses an isolated temporary index (GIT_INDEX_FILE) seeded from HEAD and `git commit-tree`
 * so the shared .git/index cannot interfere.
 */
export const COMMIT_SCRIPT = [
  'set -eu',
  // P5: $5 is the clone (a hub repo's worktree) and $6 the bundle; the single repo's by default.
  // MEDIUM-2: $7 is the expected tree sha from before verification.
  'cd "${5:-/workspace/repo}"',
  `bundle="\${6:-${BUNDLE_PATH}}"`,
  'cur=$(git symbolic-ref --quiet --short HEAD || true)',
  'if [ "$cur" != "$1" ]; then echo "the clone is on \'$cur\', not on the run branch \'$1\'" >&2; exit 3; fi',
  'tmp_index=$(mktemp)',
  'rm -f "$tmp_index"',
  'trap \'rm -f "$tmp_index"\' EXIT',
  'if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then',
  '  GIT_INDEX_FILE="$tmp_index" git read-tree HEAD',
  'fi',
  'GIT_INDEX_FILE="$tmp_index" git -c core.hooksPath=/dev/null add -A',
  'cur_tree=$(GIT_INDEX_FILE="$tmp_index" git write-tree)',
  'if [ -n "${7:-}" ]; then',
  `  if [ "$cur_tree" != "$7" ]; then echo "commit failed: working tree changed after verification ($cur_tree != $7)" >&2; exit ${COMMIT_EXIT.treeChanged}; fi`,
  'fi',
  'head_tree=$(git rev-parse --verify --quiet "HEAD^{tree}" 2>/dev/null || true)',
  'if [ "$cur_tree" != "$head_tree" ]; then',
  '  if git rev-parse --verify --quiet HEAD >/dev/null 2>&1; then',
  '    commit_sha=$(GIT_AUTHOR_NAME="$3" GIT_AUTHOR_EMAIL="$4" GIT_COMMITTER_NAME="$3" GIT_COMMITTER_EMAIL="$4" git commit-tree "$cur_tree" -p HEAD -m "$2")',
  '  else',
  '    commit_sha=$(GIT_AUTHOR_NAME="$3" GIT_AUTHOR_EMAIL="$4" GIT_COMMITTER_NAME="$3" GIT_COMMITTER_EMAIL="$4" git commit-tree "$cur_tree" -m "$2")',
  '  fi',
  '  git update-ref "refs/heads/$1" "$commit_sha"',
  'fi',
  'rm -f -- "$bundle"',
  'git bundle create -q "$bundle" "refs/heads/$1"',
  'echo "head=$(git rev-parse "refs/heads/$1")"',
].join('\n');

/** Exit codes of PUSH_SCRIPT the orchestrator maps to a run outcome. */
export const PUSH_EXIT = { mismatch: 6, nothingToDeliver: 7, workflows: 8, nonFastForward: 9 } as const;

/**
 * Runs as root with the token as the first line of stdin. Args: repo URL, branch, bundle,
 * expected head sha, base branch. Copies the bundle (read with runner's rights, capped)
 * into a private directory, fetches the branch into a fresh bare repo (no hooks, no
 * system/global config, HOME there) and, on that exact object:
 * - refuses unless the branch is the sha the commit step reported (a swapped bundle);
 * - fetches the real base from GitHub and refuses if the branch adds nothing to it, or if
 *   it changes anything under .github/workflows (review HIGH-1: a pushed workflow would run
 *   with the repo's secrets);
 * then pushes exactly `refs/heads/<branch>`, without force. The token lives only in these
 * root git processes' environment and is masked literally in the output.
 */
export const PUSH_SCRIPT = [
  'set -uo pipefail',
  'IFS= read -r RUNNER_TOKEN || true',
  'if [ -z "${RUNNER_TOKEN:-}" ]; then echo "runner-push: no token on stdin" >&2; exit 2; fi',
  'url="$1"; branch="$2"; bundle="$3"; expected="$4"; base="$5"',
  'case "$expected" in *[!0-9a-f]*|"") echo "runner-push: bad expected sha" >&2; exit 2;; esac',
  'if [ "${#expected}" -ne 40 ]; then echo "runner-push: bad expected sha" >&2; exit 2; fi',
  'if [ -L "$bundle" ] || [ ! -f "$bundle" ]; then echo "runner-push: no bundle to push" >&2; exit 4; fi',
  'd=$(mktemp -d); trap \'rm -rf "$d"\' EXIT',
  // Read as runner (never with root's rights: no symlink to a root file) and capped.
  'setpriv --reuid=runner --regid=runner --clear-groups head -c 524288000 -- "$bundle" > "$d/b.bundle" || { echo "runner-push: cannot read the bundle" >&2; exit 4; }',
  'export HOME="$d" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false',
  'git init -q --bare "$d/r.git" || exit 5',
  'git -C "$d/r.git" fetch -q "$d/b.bundle" "refs/heads/$branch:refs/heads/$branch" || { echo "runner-push: bad bundle" >&2; exit 5; }',
  'got=$(git -C "$d/r.git" rev-parse --verify --quiet "refs/heads/$branch^{commit}")',
  `if [ "$got" != "$expected" ]; then echo "runner-push: the bundle does not match the committed head ($got != $expected)" >&2; exit ${'${PUSH_EXIT_MISMATCH}'}; fi`,
  'export RUNNER_TOKEN',
  // Mask the token literally (awk index(), no pattern), reading it from the environment.
  'mask() { awk \'BEGIN { t = ENVIRON["RUNNER_TOKEN"] } { while (t != "" && (i = index($0, t)) > 0) $0 = substr($0, 1, i - 1) "***" substr($0, i + length(t)); print }\'; }',
  'g() { git -C "$d/r.git" -c core.hooksPath=/dev/null -c credential.helper= \\',
  '  -c \'credential.helper=!f() { echo username=x-access-token; echo "password=${RUNNER_TOKEN}"; }; f\' "$@"; }',
  'out="$(g fetch -q --no-tags "$url" "refs/heads/$base:refs/heads/_bond_base" 2>&1)" || { printf \'%s\\n\' "$out" | mask >&2; echo "runner-push: cannot fetch the base branch $base" >&2; exit 5; }',
  'ahead=$(git -C "$d/r.git" rev-list --count "refs/heads/_bond_base..refs/heads/$branch")',
  `if [ "$ahead" -eq 0 ]; then echo "runner-push: nothing to deliver: $branch adds no commit to $base"; exit ${'${PUSH_EXIT_NOTHING}'}; fi`,
  'wf=$( { git -C "$d/r.git" diff --name-only "refs/heads/_bond_base...refs/heads/$branch" -- .github/workflows;',
  '        git -C "$d/r.git" diff --name-only "refs/heads/_bond_base" "refs/heads/$branch" -- .github/workflows; } | sort -u)',
  `if [ -n "$wf" ]; then echo "runner-push: the branch changes .github/workflows: $(printf '%s' "$wf" | tr '\\n' ' ')"; exit ${'${PUSH_EXIT_WORKFLOWS}'}; fi`,
  // P2 (D4): if the target branch already exists on origin, fetch it and require fast-forward (never force).
  'ls_rc=0',
  'ls_out="$(g ls-remote --exit-code --heads "$url" "refs/heads/$branch" 2>&1)" || ls_rc=$?',
  'if [ "$ls_rc" -eq 0 ]; then',
  '  out="$(g fetch -q --no-tags "$url" "refs/heads/$branch:refs/heads/_bond_remote" 2>&1)" || { printf \'%s\\n\' "$out" | mask >&2; echo "runner-push: cannot fetch remote branch $branch" >&2; exit 5; }',
  '  if ! git -C "$d/r.git" merge-base --is-ancestor "refs/heads/_bond_remote" "refs/heads/$branch"; then',
  `    echo "runner-push: remote branch $branch advanced (not fast-forward); bundle kept at $bundle" >&2; exit ${'${PUSH_EXIT_NON_FF}'};`,
  '  fi',
  'elif [ "$ls_rc" -ne 2 ]; then',
  '  printf \'%s\\n\' "$ls_out" | mask >&2; echo "runner-push: cannot check remote branch $branch" >&2; exit 5;',
  'fi',
  'out="$(g push --porcelain "$url" "refs/heads/$branch:refs/heads/$branch" 2>&1)"',
  'rc=$?',
  'printf \'%s\\n\' "$out" | mask',
  'unset RUNNER_TOKEN',
  'echo "ahead=$ahead"',
  'exit $rc',
]
  .join('\n')
  .replace('${PUSH_EXIT_MISMATCH}', String(PUSH_EXIT.mismatch))
  .replace('${PUSH_EXIT_NOTHING}', String(PUSH_EXIT.nothingToDeliver))
  .replace('${PUSH_EXIT_WORKFLOWS}', String(PUSH_EXIT.workflows))
  .replace('${PUSH_EXIT_NON_FF}', String(PUSH_EXIT.nonFastForward));

export type SiblingPullRequest = string | { name: string; url?: string | null };

/** The pull request's body: the ticket summary, the run and its verification. */
export function pullRequestBody(ticket: Ticket, run: Run, verification: string[], target?: { base: string; others: SiblingPullRequest[] }): string {
  const lines = [`## ${ticket.title}`, ''];
  if (ticket.description) lines.push(ticket.description.trim(), '');
  if (ticket.prompt) lines.push('**Encargo al agente**', '', '> ' + ticket.prompt.trim().split('\n').join('\n> '), '');
  lines.push(`- Ticket: \`${ticket.id}\``, `- Run: \`${run.id}\``, `- Agente: ${ticket.agent}${ticket.model ? ` (${ticket.model})` : ''}`);
  lines.push(`- Rama: \`${ticket.target_branch}\` → \`${target?.base ?? ticket.base_branch}\``);
  if (target && target.others.length > 0) {
    const formatted = target.others.map((o) => (typeof o === 'string' ? o : o.url ? `[${o.name}](${o.url})` : o.name));
    lines.push(`- Mismo ticket en: ${formatted.join(', ')}`);
  }
  if (verification.length > 0) {
    lines.push('', '**Verificación**', '', ...verification.map((v) => `- ${v}`));
  } else {
    lines.push('', 'Sin comandos de verificación en el ticket.');
  }
  lines.push('', '_Abierto por bond-app._');
  return lines.join('\n');
}

/** Last lines of a command's output, for the agent and the logs (bounded). */
export function tail(text: string, lines = 20, maxChars = 2000): string {
  const t = text.trim().split('\n').slice(-lines).join('\n');
  return t.length > maxChars ? t.slice(-maxChars) : t;
}

/**
 * Decision 2026-11-25 (git en el run): runs inside the container as `runner` (node), with a
 * JSON object on stdin — { name, email, branch, repos: [{dir, base}], creds: [{host, token}] }.
 * Sets the person's identity and push defaults, writes each host's token to
 * ~/.config/bond-app/git-credentials.d/<host> (0600) behind a credential helper, and a
 * global pre-push hook that only lets the run's branch through (fast-forward, no deletion,
 * nothing under .github/workflows). Tokens only travel on stdin. Plain JS on purpose: it is
 * serialised with toString() and run with `node -e`.
 */
function gitSetupInContainer() {
  const fs = require('fs');
  const path = require('path');
  const execFileSync = require('child_process').execFileSync;
  const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
  const home = process.env.HOME || '/home/runner';
  const dir = path.join(home, '.config', 'bond-app');
  const credDir = path.join(dir, 'git-credentials.d');
  const hookDir = path.join(dir, 'git-hooks');
  for (const d of [dir, credDir, hookDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const git = (...a: string[]) => execFileSync('git', a, { stdio: ['ignore', 'ignore', 'inherit'] });
  git('config', '--global', 'user.name', String(cfg.name));
  git('config', '--global', 'user.email', String(cfg.email));
  git('config', '--global', 'push.default', 'current');
  git('config', '--global', 'push.autoSetupRemote', 'true');
  git('config', '--global', 'core.hooksPath', hookDir);
  fs.writeFileSync(path.join(dir, 'git-push-branch'), String(cfg.branch) + '\n', { mode: 0o600 });
  for (const r of cfg.repos || []) {
    try { git('-C', String(r.dir), 'config', 'bondapp.base', String(r.base)); } catch (e) { /* not a checkout yet */ }
  }
  const helper = path.join(dir, 'git-credential');
  fs.writeFileSync(helper, [
    '#!/bin/sh',
    '# bond-app: the run token of each host (0600 files written by bond-app).',
    '[ "$1" = get ] || exit 0',
    'host=',
    'while IFS= read -r line; do [ -z "$line" ] && break; case "$line" in host=*) host=${line#host=};; esac; done',
    'case "$host" in ""|*[!A-Za-z0-9.-]*) exit 0;; esac',
    'f="$HOME/.config/bond-app/git-credentials.d/$host"',
    '[ -r "$f" ] || exit 0',
    'user=bond-app; [ "$host" = github.com ] && user=x-access-token',
    'printf "username=%s\\npassword=%s\\n" "$user" "$(cat "$f")"',
    ''].join('\n'), { mode: 0o700 });
  for (const f of fs.readdirSync(credDir)) fs.rmSync(path.join(credDir, f), { force: true });
  for (const c of cfg.creds || []) {
    if (!/^[A-Za-z0-9.-]+$/.test(String(c.host))) continue;
    fs.writeFileSync(path.join(credDir, String(c.host)), String(c.token), { mode: 0o600 });
  }
  if ((cfg.creds || []).length) {
    try { git('config', '--global', '--unset-all', 'credential.helper'); } catch (e) { /* none set */ }
    git('config', '--global', 'credential.helper', '!' + helper);
  }
  fs.writeFileSync(path.join(hookDir, 'pre-push'), [
    '#!/bin/sh',
    '# bond-app: a push from the run only updates the run branch, fast-forward, and never',
    '# touches .github/workflows (the same barriers as the delivery).',
    'branch=$(cat "$HOME/.config/bond-app/git-push-branch" 2>/dev/null)',
    'zero=0000000000000000000000000000000000000000',
    'base=$(git config bondapp.base 2>/dev/null || true)',
    'while read -r lref lsha rref rsha; do',
    '  [ -n "$rref" ] || continue',
    '  if [ "$rref" != "refs/heads/$branch" ]; then echo "bond-app: desde el run solo se hace push de su rama ($branch), no de $rref" >&2; exit 1; fi',
    '  if [ "$lsha" = "$zero" ]; then echo "bond-app: la rama del run no se borra" >&2; exit 1; fi',
    '  from=',
    '  if [ "$rsha" != "$zero" ]; then',
    '    if ! git cat-file -e "$rsha^{commit}" 2>/dev/null; then echo "bond-app: la rama remota tiene commits que no tienes; haz git fetch y unelos antes del push" >&2; exit 1; fi',
    '    if ! git merge-base --is-ancestor "$rsha" "$lsha"; then echo "bond-app: push que no es fast-forward rechazado (desde el run no se fuerza)" >&2; exit 1; fi',
    '    from=$rsha',
    '  elif [ -n "$base" ]; then',
    '    from=$(git merge-base "$lsha" "origin/$base" 2>/dev/null || true)',
    '  fi',
    '  if [ -n "$from" ] && [ -n "$(git diff --name-only "$from" "$lsha" -- .github/workflows)" ]; then echo "bond-app: el push cambia .github/workflows; eso no sale de un run" >&2; exit 1; fi',
    'done',
    'exit 0',
    ''].join('\n'), { mode: 0o700 });
}

/** The command that runs gitSetupInContainer (its config on stdin). */
export const GIT_SETUP_COMMAND = ['sh', '-c', 'set -eu; umask 077; exec node -e "$1"', 'bond-git-setup', `(${gitSetupInContainer.toString()})()`];

/**
 * Decision 2026-11-25 (bond sync en el run): in /workspace/repo, if it is a bond repo with a
 * clean tree, run `bond sync` and commit whatever it rewrote as `chore: bond sync (bond X)`
 * (the person's identity is already configured). Prints `committed` and `message=...` when
 * it made a commit, `clean` when there was nothing to sync, `skipped` otherwise.
 */
export const BOND_SYNC_COMMIT_SCRIPT = [
  'set -eu',
  'cd /workspace/repo',
  'command -v bond >/dev/null 2>&1 && [ -f .bond/bond.toml ] || { echo skipped; exit 0; }',
  '[ -z "$(git status --porcelain)" ] || { echo skipped; exit 0; }',
  'bond sync </dev/null >/dev/null',
  '[ -n "$(git status --porcelain)" ] || { echo clean; exit 0; }',
  "v=$(bond --version 2>/dev/null | head -n1 | tr -d '\\r')",
  'msg="chore: bond sync (bond ${v:-?})"',
  'git add -A',
  'git commit -q -m "$msg"',
  'echo committed',
  "printf 'message=%s\\n' \"$msg\"",
].join('\n');
