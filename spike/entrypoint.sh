#!/bin/bash
# Container entrypoint: per-run SSH host keys, sshd for `herdr --remote`, then herdr
# server in the foreground as the unprivileged `runner` user.
set -euo pipefail

: "${SPIKE_SSH_PORT:?SPIKE_SSH_PORT is required}"
: "${SPIKE_AUTHORIZED_KEY:?SPIKE_AUTHORIZED_KEY (public key) is required}"
SPIKE_SSH_LISTEN="${SPIKE_SSH_LISTEN:-0.0.0.0}"

ssh-keygen -q -A
install -d -m 0700 -o runner -g runner /home/runner/.ssh
printf '%s\n' "$SPIKE_AUTHORIZED_KEY" > /home/runner/.ssh/authorized_keys
chown runner:runner /home/runner/.ssh/authorized_keys
chmod 0600 /home/runner/.ssh/authorized_keys

cat > /etc/ssh/sshd_config.d/spike.conf <<CONF
Port ${SPIKE_SSH_PORT}
ListenAddress ${SPIKE_SSH_LISTEN}
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers runner
UsePAM no
PrintMotd no
CONF
mkdir -p /run/sshd
/usr/sbin/sshd -e

cd /workspace
exec setpriv --reuid=runner --regid=runner --init-groups \
  env -i HOME=/home/runner USER=runner PATH=/usr/local/bin:/usr/bin:/bin TERM=xterm-256color \
  herdr server
