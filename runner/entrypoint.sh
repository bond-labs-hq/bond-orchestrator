#!/bin/bash
# Container entrypoint (P3): nothing listens. PID 1 is docker's init (--init) and this
# keeps the container alive as the unprivileged `runner` user; hc's core is started on
# demand by `hc machine add --via 'docker exec -i -u runner ...'` from the host.
set -euo pipefail
cd /workspace
exec setpriv --reuid=runner --regid=runner --init-groups \
  env -i HOME=/home/runner USER=runner PATH=/usr/local/bin:/usr/bin:/bin TERM=xterm-256color \
  sleep infinity
