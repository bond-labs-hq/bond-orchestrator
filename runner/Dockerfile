# bond-app runner image (P3, D19; P5 herdr; P2/P4 del plan de agentes: AGENTS + setup.sh
# + bond). herdr-core (hc) and herdr are pinned here; the agent CLIs (pi, copilot, ...) and
# bond itself are installed by runner/setup.sh with the pins from runner/versions.env. No sshd and no
# published ports: the host reaches the container only through `docker exec` (hc machine
# --via). herdr is in so each run can host a bond team (one agent per hub repo, in herdr
# panes); its TUI runs inside the run's hc terminal.
# No credentials are baked in by default: the GitHub token and the agent config arrive per
# run on stdin of `docker exec` (D8, D7). Baking config (--config) or credentials
# (--credentials) happens only through the staged build directories below; an image built
# with credentials is a local secret (D-A), never pushed.

FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

# herdr-core: pinned release, verified by checksum. A rebuild that changes HC_VERSION must
# also pass the matching HC_SHA256 (releases.herdr.dev/core/<version>/manifest.json).
# Same version as src/runner/hc-client.ts HC_VERSION and Bond's CORE_VERSION (tests/unit/hc-pin.test.ts).
ARG HC_VERSION=0.1.22
ARG HC_SHA256=3054ec3992ce80c5715d721caa9dcefa6056721d15dc113f4750afce763ba5df
# The same release for arm64 (an image built on a Mac with Apple Silicon); same manifest.
ARG HC_SHA256_ARM64=98757985245d45f8d73dd85e68b139b7f167c28488bb89edd9834c3f5a5cf4cf
# herdr: pinned release binary, verified by checksum (as in P0). A rebuild that changes
# HERDR_VERSION must also pass the matching HERDR_SHA256.
ARG HERDR_VERSION=v0.9.3
ARG HERDR_SHA256=18a8dc65f1c2fa485884344356dea1cfd911c6f06cf46fa78e193f4087f4dba7
ARG HERDR_SHA256_ARM64=4de7aa3e25678812e92960de64f7c2aaa1bca1f0f80a3c5e559837e231e1f5c0
# P4 (image plan): bond comes from setup.sh --with-bond, with npm (@bond-labs-hq/bond) at
# the BOND_VERSION pin in versions.env (1.16.4+: `bond tui` exists; runner/SPIKE-BOND.md).
# Non-empty here overrides the pin file, like PI_VERSION below.
ARG BOND_VERSION=
# P2 (image plan): the agent list baked into the image, comma separated (setup.sh's set).
# The default keeps the "current" image parity: pi only.
ARG AGENTS=pi
# System CLIs: gh is in by default; azure-cli + azure-devops are heavy and only Azure
# DevOps tickets need them, so the rebuild skips them unless SKIP_AZ=0 is asked for.
ARG SKIP_AZ=1
ARG SKIP_GH=0
# Optional override of the pi pin in versions.env (empty = use the pin file).
ARG PI_VERSION=
# Plan bond-app-ajustes-imagen P2: developer tool groups (setup.sh --tools) and extra
# Debian packages (--apt-extra), comma separated. Default: the catalog's default groups.
ARG TOOLS=esenciales,busqueda,shell
ARG APT_EXTRA=
# The recipe's fingerprint (src/runner/image-builder.ts runnerRecipeHash), computed by the
# orchestrator and kept as a label: Ajustes marks the image stale when this recipe changes.
ARG RECIPE=
LABEL dev.bond-app.recipe="${RECIPE}"

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps curl \
 && rm -rf /var/lib/apt/lists/*

# The image's own architecture (x86_64, or aarch64 on Apple Silicon): its binary and checksum.
RUN arch="$(uname -m)" \
 && case "$arch" in x86_64) sum="${HC_SHA256}" ;; aarch64) sum="${HC_SHA256_ARM64}" ;; *) echo "unsupported architecture $arch" >&2; exit 1 ;; esac \
 && curl -fsSL -o /tmp/hc.tar.gz \
      "https://releases.herdr.dev/core/${HC_VERSION}/herdr-core-linux-${arch}.tar.gz" \
 && echo "${sum}  /tmp/hc.tar.gz" | sha256sum -c - \
 && mkdir -p /tmp/hc && tar -xzf /tmp/hc.tar.gz -C /tmp/hc \
 && install -m 0755 /tmp/hc/herdr-core /usr/local/bin/herdr-core \
 && ln -s herdr-core /usr/local/bin/hc \
 && rm -rf /tmp/hc /tmp/hc.tar.gz \
 && hc --version

RUN arch="$(uname -m)" \
 && case "$arch" in x86_64) sum="${HERDR_SHA256}" ;; aarch64) sum="${HERDR_SHA256_ARM64}" ;; *) echo "unsupported architecture $arch" >&2; exit 1 ;; esac \
 && curl -fsSL -o /usr/local/bin/herdr \
      "https://github.com/herdrdev/herdr/releases/download/${HERDR_VERSION}/herdr-linux-${arch}" \
 && echo "${sum}  /usr/local/bin/herdr" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/herdr && herdr --version

# The agent CLIs, supi and bond no longer come from here: setup.sh installs them with
# versions.env pins (P2/P4).

# Unprivileged user for hc and the agent. Its uid differs from the host user's
# so nothing the host mounts with uid 1000 is readable by it.
RUN useradd --create-home --uid 10001 --shell /bin/bash runner \
 && usermod -p "*" runner \
 && mkdir -p /workspace /home/runner/.pi/agent \
 && chown -R runner:runner /workspace /home/runner

# P5 (spike): no prompts in a run nobody is watching yet. herdr's first-run assistant is
# off, and pi trusts the run's workspace and the worktrees `bond team` opens, so the team's
# agents start working instead of waiting on the trust dialog. Not credentials.
COPY --chown=runner:runner herdr-config.toml /home/runner/.config/herdr/config.toml
COPY --chown=runner:runner pi-trust.json /home/runner/.pi/agent/trust.json
RUN ln -sf /home/runner/.pi/agent/trust.json /home/runner/.pi/agent/trusted.json

# P2 (image plan): setup.sh lives in the image too (criterion: the image carries the
# script and the /opt/runner-agents manifest). The build stages optional config and
# credentials next to the Dockerfile (image-builder.ts); ".none" means "nothing staged".
# D-BB/D-CC: BOND_APP=1 before setup.sh, so `bond setup` (as runner) installs the hc
# variant of bond-delegate/bond-team; declared after it, the build saw no variable and
# baked the classic Herdr skills. It is a flag, not a secret (D7).
ENV BOND_TEAM_NO_TABLE=1 \
    BOND_APP=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY setup.sh versions.env credentials.example.env /opt/runner/
COPY config.example /opt/runner/config.example
COPY build-config /tmp/build-config
COPY build-creds /tmp/build-creds
RUN chmod 0755 /opt/runner/setup.sh \
 && if [ -n "${PI_VERSION}" ]; then sed -i "s/^PI_VERSION=.*/PI_VERSION=${PI_VERSION}/" /opt/runner/versions.env; fi \
 && if [ -n "${BOND_VERSION}" ]; then sed -i "s/^BOND_VERSION=.*/BOND_VERSION=${BOND_VERSION}/" /opt/runner/versions.env; fi \
 && set -- --agents "${AGENTS}" --with-bond \
 && if [ "${SKIP_AZ}" = "1" ]; then set -- "$@" --skip-az; fi \
 && if [ "${SKIP_GH}" = "1" ]; then set -- "$@" --skip-gh; fi \
 && if [ -n "${TOOLS}" ]; then set -- "$@" --tools "${TOOLS}"; fi \
 && if [ -n "${APT_EXTRA}" ]; then set -- "$@" --apt-extra "${APT_EXTRA}"; fi \
 && { [ -f /tmp/build-config/.none ] || set -- "$@" --config /tmp/build-config; } \
 && { [ -f /tmp/build-creds/.none ] || set -- "$@" --credentials /tmp/build-creds/env; } \
 && /opt/runner/setup.sh "$@" \
 && rm -rf /tmp/build-config /tmp/build-creds

COPY entrypoint.sh runner-clone.sh healthcheck.sh /usr/local/lib/runner/
RUN chmod 0755 /usr/local/lib/runner/*.sh \
 && ln -s /usr/local/lib/runner/runner-clone.sh /usr/local/bin/runner-clone \
 && ln -s /usr/local/lib/runner/healthcheck.sh /usr/local/bin/runner-health

HEALTHCHECK --interval=2s --timeout=2s --start-period=5s --retries=3 CMD ["/usr/local/bin/runner-health"]
ENTRYPOINT ["/usr/local/lib/runner/entrypoint.sh"]
