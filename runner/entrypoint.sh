#!/bin/bash
# Container entrypoint (P3): nothing listens. PID 1 is docker's init (--init) and this
# keeps the container alive as the unprivileged `runner` user; hc's core is started on
# demand by `hc machine add --via 'docker exec -i -u runner ...'` from the host.
#
# Plan bond-app-ajustes-imagen P4: with BOND_DIND=1 (only tickets with «Docker en el run»,
# whose container runs --privileged with its own /var/lib/docker volume) dockerd starts here
# as root first; runner reaches it through the docker group (setup.sh, group «docker»).
set -euo pipefail
cd /workspace
if [ "${BOND_DIND:-0}" = "1" ]; then
  # cgroup v2 DinD (docker:dind pattern): move initial processes (PID 1, entrypoint) out of
  # the root cgroup into /init before starting dockerd so the root cgroup stays a `domain`
  # (not `domain threaded`) and child containers like kind/systemd can create /init.scope.
  if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
    mkdir -p /sys/fs/cgroup/init
    echo $$ > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
    for pid in $(cat /sys/fs/cgroup/cgroup.procs); do
      echo "$pid" > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
    done
    for ctrl in $(cat /sys/fs/cgroup/cgroup.controllers); do
      echo "+$ctrl" > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || :
    done
  fi
  if command -v dockerd >/dev/null 2>&1; then
    dockerd >/var/log/dockerd.log 2>&1 &
    for _ in $(seq 1 60); do
      [ -S /var/run/docker.sock ] && break
      sleep 0.5
    done
    [ -S /var/run/docker.sock ] || echo "entrypoint: dockerd no arrancó (mira /var/log/dockerd.log)" >&2
  else
    echo "entrypoint: BOND_DIND=1 pero la imagen no lleva docker (grupo «docker» de Ajustes → Imagen)" >&2
  fi
fi
exec setpriv --reuid=runner --regid=runner --init-groups \
  env -i HOME=/home/runner USER=runner PATH=/usr/local/bin:/usr/bin:/bin TERM=xterm-256color \
  sleep infinity
