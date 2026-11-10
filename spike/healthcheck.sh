#!/bin/bash
# Healthy only when the herdr server answers on its API socket and reports running.
set -uo pipefail
if [ "$(id -u)" = 0 ]; then
  out="$(setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner \
    herdr status server --json 2>/dev/null)"
else
  out="$(herdr status server --json 2>/dev/null)"
fi
case "$out" in *'"running":true'*) echo "$out"; exit 0 ;; *) echo "${out:-no answer}" >&2; exit 1 ;; esac
