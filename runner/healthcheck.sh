#!/bin/bash
# Healthy when hc and herdr (P5) run and the workspace exists. Prints {"running":true} on success.
set -uo pipefail
if hc --version >/dev/null 2>&1 && herdr --version >/dev/null 2>&1 && [ -d /workspace ]; then
  echo '{"running":true}'; exit 0
fi
echo 'hc or herdr not available' >&2; exit 1
