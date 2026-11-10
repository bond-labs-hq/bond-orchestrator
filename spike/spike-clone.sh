#!/bin/bash
# Usage: <token on stdin> | spike-clone <https-url> <dest>
# Clones with the token read from stdin. The token is never written to disk, to the
# environment of the container, to the git config, or to the output.
set -uo pipefail
url="${1:?url}"; dest="${2:?dest}"

IFS= read -r SPIKE_TOKEN || true
if [ -z "${SPIKE_TOKEN:-}" ]; then
  echo "spike-clone: ERROR: no token on stdin" >&2; exit 2
fi
export SPIKE_TOKEN

out="$(GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false \
  git -c credential.helper= \
      -c 'credential.helper=!f() { echo username=x-access-token; echo "password=${SPIKE_TOKEN}"; }; f' \
      clone --quiet "$url" "$dest" 2>&1)"
rc=$?
out="${out//"$SPIKE_TOKEN"/***}"
unset SPIKE_TOKEN
if [ $rc -ne 0 ]; then
  echo "spike-clone: ERROR: clone of $url failed (exit $rc): GitHub rejected the token or it has no access to the repo." >&2
  printf '%s\n' "$out" | sed 's/^/spike-clone: git: /' >&2
  exit 3
fi
chown -R runner:runner "$dest"
echo "spike-clone: cloned $url into $dest"
