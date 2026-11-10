#!/usr/bin/env bash
# bond-app P0 spike: checks acceptance criteria 1 to 6 end to end.
# Run from the bond-app root:  spike/run-spike.sh
#
# Needs: docker, ssh, ssh-keygen, script (util-linux), python3, herdr on the host,
# a GitHub token (default: `gh auth token`) and a pi provider config with an API key.
# Nothing secret is passed on a command line, in the container env, or in a mount:
# the GitHub token and the agent config travel on stdin of `docker exec`.
#
# Environment knobs (all optional):
#   SPIKE_NETWORK      bridge (default) or host. `host` is a fallback for machines where
#                      Docker cannot create veth pairs; sshd then binds to 127.0.0.1 only.
#   SPIKE_REPO         repo to clone (default https://github.com/jmanuelcorral/bond-app.git)
#   SPIKE_TOKEN_CMD    command that prints the GitHub token (default: gh auth token).
#                      It is run as shell code (eval): set it only to a command you trust.
#   SPIKE_PI_MODELS    pi models.json to take the provider from (default ~/.pi/agent/models.json)
#   SPIKE_PI_PROVIDER  provider name in that file (default llamaswap)
#   SPIKE_PI_MODEL     model passed to pi --model (default llamaswap/flash-halogen)
#   SPIKE_AGENT_TIMEOUT_MS  agent timeout (default 240000)
#   SPIKE_IMAGE        image tag (default bond-app-spike:p0); SPIKE_BUILD=1 forces a build
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
SPIKE_NETWORK="${SPIKE_NETWORK:-bridge}"
SPIKE_REPO="${SPIKE_REPO:-https://github.com/jmanuelcorral/bond-app.git}"
SPIKE_TOKEN_CMD="${SPIKE_TOKEN_CMD:-gh auth token}"
SPIKE_PI_MODELS="${SPIKE_PI_MODELS:-$HOME/.pi/agent/models.json}"
SPIKE_PI_PROVIDER="${SPIKE_PI_PROVIDER:-llamaswap}"
SPIKE_PI_MODEL="${SPIKE_PI_MODEL:-llamaswap/flash-halogen}"
SPIKE_AGENT_TIMEOUT_MS="${SPIKE_AGENT_TIMEOUT_MS:-240000}"
SPIKE_IMAGE="${SPIKE_IMAGE:-bond-app-spike:p0}"

run_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
name="bond-spike-$run_id"
run_dir=""
declare -A result
fails=0

log()  { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
pass() { result[$1]="PASS"; log "C$1 PASS: $2"; }
fail() { result[$1]="FAIL"; fails=$((fails+1)); log "C$1 FAIL: $2"; }
ms_now() { date +%s%3N; }
token() { eval "$SPIKE_TOKEN_CMD"; }
# Count occurrences of the real token in stdin without the token touching argv or disk.
count_token() { grep -a -c -F -f <(token) || true; }
# Print the token count in the output of "$@" and fail if "$@" itself fails, so that a
# source that could not be read never counts as "0 hits".
count_from() {
  local n
  n="$("$@" | count_token; exit "${PIPESTATUS[0]}")" || return 1
  printf '%s' "$n"
}
rexec() { docker exec -u runner -e HOME=/home/runner -w /workspace "$name" "$@"; }

cleanup() {
  [ -n "${name:-}" ] && docker rm -f -v "$name" >/dev/null 2>&1
  [ -n "${run_dir:-}" ] && rm -rf "$run_dir"
}
trap cleanup EXIT INT TERM

for bin in docker ssh ssh-keygen script python3 herdr; do
  command -v "$bin" >/dev/null || { log "missing prerequisite: $bin"; exit 2; }
done
[ -n "$(token 2>/dev/null)" ] || { log "no GitHub token from: $SPIKE_TOKEN_CMD"; exit 2; }
[ -r "$SPIKE_PI_MODELS" ] || { log "pi models file not readable: $SPIKE_PI_MODELS"; exit 2; }

if [ "${SPIKE_BUILD:-0}" = 1 ] || ! docker image inspect "$SPIKE_IMAGE" >/dev/null 2>&1; then
  log "building $SPIKE_IMAGE"
  DOCKER_BUILDKIT=0 docker build -q --network host -t "$SPIKE_IMAGE" "$here" || exit 2
fi
log "image $SPIKE_IMAGE $(docker image inspect "$SPIKE_IMAGE" --format '{{.Id}}')"

# Per-run scratch on tmpfs ($XDG_RUNTIME_DIR), removed on exit.
base="${XDG_RUNTIME_DIR:-/tmp}"
run_dir="$(mktemp -d "$base/bond-spike.XXXXXX")"
chmod 0700 "$run_dir"
ssh-keygen -q -t ed25519 -N '' -C "bond-spike-$run_id" -f "$run_dir/id"
port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"

case "$SPIKE_NETWORK" in
  bridge) net_args=(--network bridge -p "127.0.0.1:$port:2222"); ssh_env=(-e SPIKE_SSH_PORT=2222 -e SPIKE_SSH_LISTEN=0.0.0.0) ;;
  host)   net_args=(--network host); ssh_env=(-e SPIKE_SSH_PORT="$port" -e SPIKE_SSH_LISTEN=127.0.0.1) ;;
  *) log "SPIKE_NETWORK must be bridge or host"; exit 2 ;;
esac
log "run $run_id network=$SPIKE_NETWORK ssh=127.0.0.1:$port"

# Host-side leftovers that herdr --remote could create outside the run dir.
host_leftovers() { ls -1d /tmp/herdr-remote-* "${TMPDIR:-/tmp}"/herdr-remote-* 2>/dev/null | sort -u; }
leftovers_before="$(host_leftovers)"

# ---- C1: herdr server starts and answers a healthcheck in < 2 s ------------------------
t0="$(ms_now)"
docker run -d --name "$name" --label bond-spike=1 "${net_args[@]}" "${ssh_env[@]}" \
  -e "SPIKE_AUTHORIZED_KEY=$(cat "$run_dir/id.pub")" "$SPIKE_IMAGE" >/dev/null || { fail 1 "docker run failed"; exit 1; }
healthy=0
for _ in $(seq 1 100); do
  if docker exec "$name" spike-health >/dev/null 2>&1; then healthy=1; break; fi
  sleep 0.05
done
t_ready=$(( $(ms_now) - t0 ))
h0="$(ms_now)"; health_json="$(docker exec "$name" spike-health 2>&1)"; hrc=$?; t_health=$(( $(ms_now) - h0 ))
docker_health=""
for _ in $(seq 1 30); do
  docker_health="$(docker inspect "$name" --format '{{.State.Health.Status}}')"
  [ "$docker_health" = healthy ] && break; sleep 0.5
done
versions="$(rexec bash -c 'echo "herdr=$(herdr --version) bond=$(bond --version) pi=$(pi --version)"')"
log "versions: $versions"
log "health: $health_json"
if [ $healthy = 1 ] && [ $hrc = 0 ] && [ $t_ready -lt 2000 ] && [ $t_health -lt 2000 ] && [ "$docker_health" = healthy ]; then
  pass 1 "herdr server up ${t_ready} ms after docker run; healthcheck answered in ${t_health} ms; docker health=$docker_health"
else
  fail 1 "healthy=$healthy rc=$hrc ready=${t_ready}ms health=${t_health}ms docker_health=$docker_health"
fi

# ---- clone with the real token (stdin only) ---------------------------------------------
c0="$(ms_now)"
if token | docker exec -i "$name" spike-clone "$SPIKE_REPO" /workspace/repo; then
  log "clone ok in $(( $(ms_now) - c0 )) ms"; cloned=1
else
  log "clone with the real token failed"; cloned=0
fi

# ---- C6: an invalid token fails the clone clearly and is not printed ---------------------
fake="ghp_$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
bad_out="$(printf '%s\n' "$fake" | docker exec -i "$name" spike-clone "$SPIKE_REPO" /workspace/bad 2>&1)"; bad_rc=$?
printf '%s\n' "$bad_out" | sed 's/^/    | /'
if [ $bad_rc -ne 0 ] && grep -q 'spike-clone: ERROR' <<<"$bad_out" && ! grep -q -F "$fake" <<<"$bad_out" \
   && ! docker exec "$name" test -e /workspace/bad/.git; then
  pass 6 "clone failed (exit $bad_rc) with a clear error and the fake token is absent from the output"
else
  fail 6 "exit=$bad_rc; clear error or redaction missing"
fi
unset fake bad_out

# ---- C3: an agent (pi) authenticates and completes a minimal task in the clone ----------
# Provider config (API key) is copied on stdin into the runner's home, never via env.
# Each setup step is checked, so a failure here is reported as itself and not blamed on
# the agent.
prov_ok=1
python3 -c '
import json,sys
d=json.load(open(sys.argv[1])); p=sys.argv[2]
print(json.dumps({"providers":{p:d["providers"][p]}}))' "$SPIKE_PI_MODELS" "$SPIKE_PI_PROVIDER" \
  | docker exec -i -u runner "$name" sh -c 'umask 077; cat > /home/runner/.pi/agent/models.json' || prov_ok=0
prompt='Create a file named SPIKE_TASK.md in the current directory whose only content is the line: spike ok. Use your write tool. Do not modify any other file.'
if [ "$cloned" != 1 ]; then
  fail 3 "no clone to work on"
elif [ "$prov_ok" != 1 ]; then
  fail 3 "setup: could not copy the $SPIKE_PI_PROVIDER provider config into the container"
elif ! rexec herdr workspace create --cwd /workspace/repo --label spike --no-focus >/dev/null; then
  fail 3 "setup: herdr workspace create failed"
elif ! { a0="$(ms_now)"; rexec herdr pane run w1:p1 "pi -p --no-session --model $SPIKE_PI_MODEL \"$prompt\"; echo SPIKE_AGENT_EXIT=\$?" >/dev/null; }; then
  fail 3 "setup: herdr pane run failed"
elif ! rexec herdr pane wait-output w1:p1 --regex 'SPIKE_AGENT_EXIT=[0-9]+' --timeout "$SPIKE_AGENT_TIMEOUT_MS" >/dev/null; then
  fail 3 "agent did not finish within ${SPIKE_AGENT_TIMEOUT_MS} ms (or herdr pane wait-output failed)"
else
  t_agent=$(( $(ms_now) - a0 ))
  pane="$(rexec herdr pane read w1:p1 --source recent-unwrapped 2>/dev/null)"
  printf '%s\n' "$pane" | tail -6 | sed 's/^/    | /'
  content="$(rexec cat /workspace/repo/SPIKE_TASK.md 2>/dev/null)"
  changes="$(rexec git -C /workspace/repo status --porcelain)"
  if grep -q 'SPIKE_AGENT_EXIT=0' <<<"$pane" && [ "$(printf '%s' "$content" | tr -d '[:space:]')" = "spikeok" ] \
     && [ "$changes" = "?? SPIKE_TASK.md" ]; then
    pass 3 "pi ($SPIKE_PI_MODEL, API key from provider config) wrote SPIKE_TASK.md in ${t_agent} ms; git status: $changes"
  else
    fail 3 "agent exit/content/changes unexpected after ${t_agent} ms: content='$content' changes='$changes'"
  fi
fi

# ---- C2: the host attaches to the container's herdr session over the local network ------
ssh_known="$run_dir/known_hosts"
cat > "$run_dir/ssh_config" <<EOF
Host spike
  HostName 127.0.0.1
  Port $port
  User runner
  IdentityFile $run_dir/id
  IdentitiesOnly yes
  UserKnownHostsFile $ssh_known
  StrictHostKeyChecking accept-new
  BatchMode yes
EOF
mkdir -p "$run_dir/bin" "$run_dir/home/.config/herdr" "$run_dir/tmp"
printf '#!/bin/sh\nexec /usr/bin/ssh -F %s "$@"\n' "$run_dir/ssh_config" > "$run_dir/bin/ssh"
chmod +x "$run_dir/bin/ssh"
printf '[remote]\nmanage_ssh_config = false\n' > "$run_dir/home/.config/herdr/config.toml"
host_env=(-u HERDR_ENV -u HERDR_SOCKET_PATH -u HERDR_SESSION -u HERDR_PANE_ID -u HERDR_WORKSPACE_ID -u HERDR_TAB_ID
          HOME="$run_dir/home" XDG_CONFIG_HOME="$run_dir/home/.config" XDG_STATE_HOME="$run_dir/home/.local/state"
          XDG_DATA_HOME="$run_dir/home/.local/share" XDG_CACHE_HOME="$run_dir/home/.cache"
          TMPDIR="$run_dir/tmp" PATH="$run_dir/bin:$PATH")
api_ok=0
env "${host_env[@]}" ssh spike 'herdr workspace list' | grep -q '"label":"spike"' && api_ok=1
# Scripted attach: the client is ended by `timeout` (SIGTERM) after 10 s, since there is no
# user at the keyboard. TMPDIR points into the run dir so the client's bridge socket
# (herdr-remote-<pid>-<host>-default.sock) is removed with it.
( cd "$run_dir" && env "${host_env[@]}" timeout 10 script -qfec "stty cols 120 rows 30; herdr --remote spike" \
      "$run_dir/attach.typescript" </dev/null >/dev/null 2>&1; echo $? > "$run_dir/attach.rc" ) &
attach_pid=$!
bridge=0
for _ in $(seq 1 40); do
  docker exec "$name" pgrep -u runner -f 'herdr remote-client-bridge' >/dev/null 2>&1 && { bridge=1; break; }
  sleep 0.25
done
wait "$attach_pid" 2>/dev/null
attach_rc="$(cat "$run_dir/attach.rc" 2>/dev/null)"
rendered=0
grep -a -q 'SPIKE_AGENT_EXIT=0' "$run_dir/attach.typescript" 2>/dev/null && rendered=1
if [ $api_ok = 1 ] && [ $bridge = 1 ] && [ $rendered = 1 ]; then
  pass 2 "herdr --remote ssh://runner@127.0.0.1:$port attached: remote-client-bridge ran in the container, the host TUI rendered the agent pane, client exit=$attach_rc (124 = ended by timeout)"
else
  fail 2 "api_over_ssh=$api_ok bridge=$bridge rendered=$rendered detach_rc=$attach_rc"
fi

# ---- C4: the GitHub token is not in docker inspect, logs, image or container filesystem --
# Every source must be read successfully: a source that fails is "ERR", never "0".
logs_all()    { docker logs "$name" 2>&1; }
# cat may fail on processes that exit mid-read; `true` keeps that from failing the scan,
# while a failure of docker exec itself (container gone) still does.
proc_environ() { docker exec "$name" sh -c 'cat /proc/[0-9]*/environ 2>/dev/null; true'; }
n_inspect="$(count_from docker inspect "$name")"                   || n_inspect=ERR
n_logs="$(count_from logs_all)"                                    || n_logs=ERR
n_cfs="$(count_from docker export "$name")"                        || n_cfs=ERR
n_img="$(count_from docker save "$SPIKE_IMAGE")"                   || n_img=ERR
n_gitcfg="$(count_from rexec cat /workspace/repo/.git/config)"     || n_gitcfg=ERR
n_env="$(count_from proc_environ)"                                 || n_env=ERR
mounts="$(docker inspect "$name" --format '{{len .Mounts}}')"
log "token hits: inspect=$n_inspect logs=$n_logs container_fs=$n_cfs image=$n_img git_config=$n_gitcfg proc_environ=$n_env; mounts=$mounts"
if [ "$n_inspect$n_logs$n_cfs$n_img$n_gitcfg$n_env" = "000000" ] && [ "$mounts" = 0 ]; then
  pass 4 "token absent from docker inspect, docker logs, container filesystem (docker export), image (docker save), .git/config and process environments; no mounts"
else
  fail 4 "token found, or a source could not be read (ERR), or mounts present (counts above)"
fi

# ---- C5: the container is removed and no run file remains on the host --------------------
docker rm -f -v "$name" >/dev/null 2>&1
rm -rf "$run_dir"
left_ctr="$(docker ps -a --filter "name=^${name}$" -q)"
new_leftovers="$(comm -13 <(printf '%s\n' "$leftovers_before") <(host_leftovers) | grep -v '^$')"
if [ -z "$left_ctr" ] && [ ! -e "$run_dir" ] && [ -z "$new_leftovers" ]; then
  pass 5 "container $name removed (no anonymous volumes, mounts=$mounts), run dir removed, no new herdr-remote files in /tmp"
else
  fail 5 "container left='$left_ctr' run_dir exists=$([ -e "$run_dir" ] && echo yes || echo no) new host files: ${new_leftovers:-none}"
fi
run_dir=""

echo
for c in 1 2 3 4 5 6; do printf 'C%s %s\n' "$c" "${result[$c]:-NOT_RUN}"; done
[ $fails -eq 0 ] && { echo "SPIKE: all criteria 1-6 passed"; exit 0; }
echo "SPIKE: $fails criteria failed"; exit 1
