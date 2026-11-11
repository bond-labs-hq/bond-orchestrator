#!/bin/bash
# Usage: <token on stdin> | runner-clone <https-url> <dest>
# Clones with the token read from stdin. The token is never written to disk, to the
# container's environment (docker inspect), to the git config, or to the output. It does
# live in the environment of this script's git process (and its credential helper) for
# the duration of the clone: the helper reads it from there.
set -uo pipefail
[ "${1:-}" = "--" ] && shift
url="${1:?url}"; dest="${2:?dest}"
# Remove the destination on failure only if this script created it.
dest_existed=0; [ -e "$dest" ] && dest_existed=1

IFS= read -r RUNNER_TOKEN || true
if [ -z "${RUNNER_TOKEN:-}" ]; then
  echo "runner-clone: ERROR: no token on stdin" >&2; exit 2
fi
export RUNNER_TOKEN

out="$(GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false \
  git -c credential.helper= \
      -c 'credential.helper=!f() { echo username=x-access-token; echo "password=${RUNNER_TOKEN}"; }; f' \
      clone --quiet "$url" "$dest" 2>&1)"
rc=$?
out="${out//"$RUNNER_TOKEN"/***}"
unset RUNNER_TOKEN
if [ $rc -ne 0 ]; then
  echo "runner-clone: ERROR: clone of $url failed (exit $rc): GitHub rejected the token or it has no access to the repo." >&2
  printf '%s\n' "$out" | sed 's/^/runner-clone: git: /' >&2
  [ "$dest_existed" = 0 ] && rm -rf -- "$dest"
  exit 3
fi
chown -R runner:runner "$dest"
echo "runner-clone: cloned $url into $dest"
