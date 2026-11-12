# bond-app runner image (P3, D19; P5): bond, pi, herdr-core (hc) and herdr. No sshd and no
# published ports: the host reaches the container only through `docker exec` (hc machine
# --via). P5: herdr is back so each run can host a bond team (one agent per hub repo, in
# herdr panes); its TUI runs inside the run's hc terminal.
# No credentials are baked in: the GitHub token and the agent config arrive per run on
# stdin of `docker exec` (D8, D7).

FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

# herdr-core: pinned release, verified by checksum. A rebuild that changes HC_VERSION must
# also pass the matching HC_SHA256 (releases.herdr.dev/core/<version>/manifest.json).
ARG HC_VERSION=0.1.17
ARG HC_SHA256=82ec44043f6894bfdb716b979b87cda43fd7fa46b0104e7b7bd93e64d1a9b877
# herdr: pinned release binary, verified by checksum (as in P0). A rebuild that changes
# HERDR_VERSION must also pass the matching HERDR_SHA256.
ARG HERDR_VERSION=v0.9.3
ARG HERDR_SHA256=18a8dc65f1c2fa485884344356dea1cfd911c6f06cf46fa78e193f4087f4dba7
ARG BOND_VERSION=1.14.0
ARG PI_VERSION=1.5.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps curl \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o /tmp/hc.tar.gz \
      "https://releases.herdr.dev/core/${HC_VERSION}/herdr-core-linux-x86_64.tar.gz" \
 && echo "${HC_SHA256}  /tmp/hc.tar.gz" | sha256sum -c - \
 && mkdir -p /tmp/hc && tar -xzf /tmp/hc.tar.gz -C /tmp/hc \
 && install -m 0755 /tmp/hc/herdr-core /usr/local/bin/herdr-core \
 && ln -s herdr-core /usr/local/bin/hc \
 && rm -rf /tmp/hc /tmp/hc.tar.gz \
 && hc --version

RUN curl -fsSL -o /usr/local/bin/herdr \
      "https://github.com/herdrdev/herdr/releases/download/${HERDR_VERSION}/herdr-linux-x86_64" \
 && echo "${HERDR_SHA256}  /usr/local/bin/herdr" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/herdr && herdr --version

# bond and pi from the public npm registry, exact versions. `bond team` needs herdr (P5).
RUN npm install -g --registry=https://registry.npmjs.org/ \
      @jmanuelcorral/bond@${BOND_VERSION} \
      @earendil-works/pi-coding-agent@${PI_VERSION} \
 && npm cache clean --force \
 && bond --version && pi --version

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

COPY entrypoint.sh runner-clone.sh healthcheck.sh /usr/local/lib/runner/
RUN chmod 0755 /usr/local/lib/runner/*.sh \
 && ln -s /usr/local/lib/runner/runner-clone.sh /usr/local/bin/runner-clone \
 && ln -s /usr/local/lib/runner/healthcheck.sh /usr/local/bin/runner-health

ENV BOND_TEAM_NO_TABLE=1

HEALTHCHECK --interval=2s --timeout=2s --start-period=5s --retries=3 CMD ["/usr/local/bin/runner-health"]
ENTRYPOINT ["/usr/local/lib/runner/entrypoint.sh"]
