import { validateBranchName, validateGitHubUrl, type Run, type Ticket } from '../types.ts';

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
  if (!validateGitHubUrl(repoUrl) || normalizeRepoUrl(repoUrl) !== normalizeRepoUrl(ticket.repo_url)) {
    throw new PushNotAllowedError(`Push refused: '${repoUrl}' is not this ticket's repo (${ticket.repo_url})`);
  }
  if (!validateBranchName(branch) || branch.startsWith('refs/') || branch !== ticket.target_branch) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is not this ticket's branch (${ticket.target_branch})`);
  }
  if (branch === ticket.base_branch) {
    throw new PushNotAllowedError(`Push refused: '${branch}' is the base branch`);
  }
}

/** Where the runner leaves the bundle of the run's branch for the root push. */
export const BUNDLE_PATH = '/tmp/bond-delivery.bundle';

/**
 * Runs as `runner` in the clone. Args: target branch, commit message, author name, author
 * email, base branch. Commits whatever the agent left (hooks off), refuses if the clone is
 * not on the run's branch, bundles that branch and prints how many commits it is ahead.
 */
export const COMMIT_SCRIPT = [
  'set -eu',
  'cd /workspace/repo',
  'cur=$(git symbolic-ref --quiet --short HEAD || true)',
  'if [ "$cur" != "$1" ]; then echo "the clone is on \'$cur\', not on the run branch \'$1\'" >&2; exit 3; fi',
  'git -c core.hooksPath=/dev/null add -A',
  'if ! git diff --cached --quiet; then',
  '  git -c core.hooksPath=/dev/null -c user.name="$3" -c user.email="$4" commit -q --no-verify -m "$2"',
  'fi',
  'ahead=$(git rev-list --count "refs/remotes/origin/$5..refs/heads/$1")',
  `rm -f ${BUNDLE_PATH}`,
  `if [ "$ahead" -gt 0 ]; then git bundle create -q ${BUNDLE_PATH} "refs/heads/$1"; fi`,
  'workflows=$(git diff --name-only "refs/remotes/origin/$5...refs/heads/$1" -- .github/workflows | wc -l)',
  'echo "ahead=$ahead"',
  'echo "workflows=$workflows"',
].join('\n');

/**
 * Runs as root with the token as the first line of stdin. Args: repo URL, branch, bundle.
 * Copies the bundle into a private directory, fetches the branch into a fresh bare repo
 * (no hooks, no system/global config, HOME there) and pushes exactly
 * `refs/heads/<branch>` to the URL, without force. The token lives only in that git
 * process's environment and is masked in its output.
 */
export const PUSH_SCRIPT = [
  'set -uo pipefail',
  'IFS= read -r RUNNER_TOKEN || true',
  'if [ -z "${RUNNER_TOKEN:-}" ]; then echo "runner-push: no token on stdin" >&2; exit 2; fi',
  'url="$1"; branch="$2"; bundle="$3"',
  'if [ -L "$bundle" ] || [ ! -f "$bundle" ]; then echo "runner-push: no bundle to push" >&2; exit 4; fi',
  'd=$(mktemp -d); trap \'rm -rf "$d"\' EXIT',
  // Read as runner (never with root's rights: no symlink to a root file) and capped.
  'setpriv --reuid=runner --regid=runner --clear-groups head -c 524288000 -- "$bundle" > "$d/b.bundle" || { echo "runner-push: cannot read the bundle" >&2; exit 4; }',
  'export HOME="$d" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false',
  'git init -q --bare "$d/r.git" || exit 5',
  'git -C "$d/r.git" fetch -q "$d/b.bundle" "refs/heads/$branch:refs/heads/$branch" || { echo "runner-push: bad bundle" >&2; exit 5; }',
  'export RUNNER_TOKEN',
  'out="$(git -C "$d/r.git" -c core.hooksPath=/dev/null -c credential.helper= \\',
  '  -c \'credential.helper=!f() { echo username=x-access-token; echo "password=${RUNNER_TOKEN}"; }; f\' \\',
  '  push --porcelain "$url" "refs/heads/$branch:refs/heads/$branch" 2>&1)"',
  'rc=$?',
  'out="${out//"$RUNNER_TOKEN"/***}"',
  'unset RUNNER_TOKEN',
  'printf \'%s\\n\' "$out"',
  'exit $rc',
].join('\n');

/** The pull request's body: the ticket summary, the run and its verification. */
export function pullRequestBody(ticket: Ticket, run: Run, verification: string[]): string {
  const lines = [`## ${ticket.title}`, ''];
  if (ticket.description) lines.push(ticket.description.trim(), '');
  if (ticket.prompt) lines.push('**Encargo al agente**', '', '> ' + ticket.prompt.trim().split('\n').join('\n> '), '');
  lines.push(`- Ticket: \`${ticket.id}\``, `- Run: \`${run.id}\``, `- Agente: ${ticket.agent}${ticket.model ? ` (${ticket.model})` : ''}`);
  lines.push(`- Rama: \`${ticket.target_branch}\` → \`${ticket.base_branch}\``);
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
