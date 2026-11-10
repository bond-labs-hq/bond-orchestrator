# bond-app P0 spike: runner image with herdr (headless server), bond and pi.
# No credentials are baked in: the GitHub token arrives per run on stdin (spike-clone)
# and the SSH authorized key and agent provider config arrive per run too.

FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d

ARG HERDR_VERSION=v0.9.3
ARG HERDR_SHA256=18a8dc65f1c2fa485884344356dea1cfd911c6f06cf46fa78e193f4087f4dba7
ARG BOND_VERSION=1.14.0
ARG PI_VERSION=1.5.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-server ca-certificates procps curl \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/ssh/ssh_host_*

# herdr: pinned release binary, verified by checksum (no `|| true`).
RUN curl -fsSL -o /usr/local/bin/herdr \
      "https://github.com/herdrdev/herdr/releases/download/${HERDR_VERSION}/herdr-linux-x86_64" \
 && echo "${HERDR_SHA256}  /usr/local/bin/herdr" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/herdr && herdr --version

# bond and pi from the public npm registry, exact versions.
RUN npm install -g --registry=https://registry.npmjs.org/ \
      @jmanuelcorral/bond@${BOND_VERSION} \
      @earendil-works/pi-coding-agent@${PI_VERSION} \
 && npm cache clean --force \
 && bond --version && pi --version

# Unprivileged user for herdr and the agent. Its uid differs from the host user's
# so nothing the host mounts with uid 1000 is readable by it.
RUN useradd --create-home --uid 10001 --shell /bin/bash runner \
 && usermod -p "*" runner \
 && mkdir -p /workspace /home/runner/.pi/agent \
 && chown -R runner:runner /workspace /home/runner

COPY entrypoint.sh spike-clone.sh healthcheck.sh /usr/local/lib/spike/
RUN chmod 0755 /usr/local/lib/spike/*.sh \
 && ln -s /usr/local/lib/spike/spike-clone.sh /usr/local/bin/spike-clone \
 && ln -s /usr/local/lib/spike/healthcheck.sh /usr/local/bin/spike-health

HEALTHCHECK --interval=1s --timeout=2s --start-period=10s --retries=3 CMD ["/usr/local/bin/spike-health"]
ENTRYPOINT ["/usr/local/lib/spike/entrypoint.sh"]
