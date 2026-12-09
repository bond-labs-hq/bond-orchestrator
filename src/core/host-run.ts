/**
 * «Sin contenedor» (decision 2026-12-09): the pieces of a run on this computer that differ
 * from a container's — the clone, git in the clone, the tools the host needs. Everything is
 * the person's (no root, no runner) and git is configured only in the run's clone: the
 * person's global git config is never touched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeHostFile, type HostRunLayout, type RunPlace } from './run-place.ts';

/**
 * runner/runner-clone.sh for the host: the token on stdin, an inline credential helper, the
 * token masked in the output and the destination removed on failure (no chown: there is no
 * runner). Args: url, dest.
 */
export const HOST_CLONE_SCRIPT = [
  'set -uo pipefail',
  'url="${1:?url}"; dest="${2:?dest}"',
  'dest_existed=0; [ -e "$dest" ] && dest_existed=1',
  'IFS= read -r RUNNER_TOKEN || true',
  'if [ -z "${RUNNER_TOKEN:-}" ]; then echo "host-clone: ERROR: no token on stdin" >&2; exit 2; fi',
  'export RUNNER_TOKEN',
  'out="$(GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false \\',
  '  git -c credential.helper= \\',
  '      -c \'credential.helper=!f() { echo username=x-access-token; echo "password=${RUNNER_TOKEN}"; }; f\' \\',
  '      clone --quiet "$url" "$dest" 2>&1)"',
  'rc=$?',
  'out="${out//"$RUNNER_TOKEN"/***}"',
  'unset RUNNER_TOKEN',
  'if [ $rc -ne 0 ]; then',
  '  echo "host-clone: ERROR: clone of $url failed (exit $rc): the host rejected the token or it has no access to the repo." >&2',
  '  printf \'%s\\n\' "$out" | sed \'s/^/host-clone: git: /\' >&2',
  '  [ "$dest_existed" = 0 ] && rm -rf -- "$dest"',
  '  exit 3',
  'fi',
  'echo "host-clone: cloned $url into $dest"',
].join('\n');

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The credential helper of the run's clone: each host's token from the run's folder (0600). */
export function hostCredentialHelper(credDir: string): string {
  return [
    '#!/bin/sh',
    '# bond-app: the run token of each host (0600 files of this run, written by bond-app).',
    '[ "$1" = get ] || exit 0',
    'host=',
    'while IFS= read -r line; do [ -z "$line" ] && break; case "$line" in host=*) host=${line#host=};; esac; done',
    'case "$host" in ""|*[!A-Za-z0-9.-]*) exit 0;; esac',
    `f=${shQuote(credDir)}/"$host"`,
    '[ -r "$f" ] || exit 0',
    'user=bond-app; [ "$host" = github.com ] && user=x-access-token',
    'printf "username=%s\\npassword=%s\\n" "$user" "$(cat "$f")"',
    '',
  ].join('\n');
}

export interface HostGitConfig {
  name: string;
  email: string;
  repos: Array<{ dir: string; base: string }>;
  creds: Array<{ host: string; token: string }>;
}

/**
 * git in the run's clones (what GIT_SETUP_COMMAND does globally in a container): identity,
 * push defaults, the run's base and the run's credentials, all in each clone's own config.
 */
export async function setupHostGit(place: RunPlace, layout: HostRunLayout, cfg: HostGitConfig): Promise<void> {
  writeHostFile(layout.credHelper, hostCredentialHelper(layout.credDir), true);
  for (const f of fs.existsSync(layout.credDir) ? fs.readdirSync(layout.credDir) : []) {
    fs.rmSync(path.join(layout.credDir, f), { force: true });
  }
  for (const c of cfg.creds) {
    if (!/^[A-Za-z0-9.-]+$/.test(c.host)) continue;
    writeHostFile(path.join(layout.credDir, c.host), c.token);
  }
  for (const r of cfg.repos) {
    const git = async (...args: string[]) => {
      const res = await place.exec(['git', '-C', r.dir, 'config', ...args], undefined, 15_000);
      if (res.exitCode !== 0) throw new Error(`git config in ${r.dir} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    };
    await git('user.name', cfg.name);
    await git('user.email', cfg.email);
    await git('push.default', 'current');
    await git('push.autoSetupRemote', 'true');
    await git('bondapp.base', r.base);
    if (cfg.creds.length) {
      // An empty helper first: the person's own helpers do not answer for this clone.
      await place.exec(['git', '-C', r.dir, 'config', '--unset-all', 'credential.helper'], undefined, 15_000);
      await git('--add', 'credential.helper', '');
      await git('--add', 'credential.helper', `!${shQuote(layout.credHelper)}`);
    }
  }
}

/** What a run without a container needs on this computer, beyond its agent. */
export const HOST_REQUIRED_TOOLS = ['git', 'sh', 'bash', 'node'] as const;

/** The tools of `names` that this computer lacks (on the run's PATH). */
export async function missingHostTools(place: RunPlace, names: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
      missing.push(name);
      continue;
    }
    const res = await place.exec(['sh', '-c', 'command -v "$1" >/dev/null 2>&1', 'probe', name], undefined, 15_000);
    if (res.exitCode !== 0) missing.push(name);
  }
  return missing;
}
