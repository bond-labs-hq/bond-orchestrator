---
id: "2026-11-19-runner-setup-sh-mecanismos-verificados-de-instalacion-config-y-credenciales-por-agente-d-c"
title: "runner/setup.sh: mecanismos verificados de instalación, config y credenciales por agente (D-C)"
status: "proposed"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-19-bond-app-runner-image-agentes.md#p1"
  - "branch: plan/bond-app-runner-image-agentes-p1"
  - "head: 1217afc"
---


## Context

El plan «imagen del runner con agentes» (2026-11-19) dejaba como hipótesis a verificar en P1 (D-C) los paquetes exactos y los mecanismos de login/config de agy y copilot, y el paquete de azure-cli en bookworm-slim. runner/setup.sh (nuevo en P1) debe hornear agentes, config y —opcionalmente— credenciales con estos mecanismos, y el Dockerfile/builder (P2) los consumirá.

## Decision

Mecanismos fijados para runner/setup.sh tras verificación (2026-11-19): pi/claude/codex/copilot por npm con pins en runner/versions.env (@earendil-works/pi-coding-agent, @anthropic-ai/claude-code, @openai/codex, @github/copilot); agy con el instalador oficial de Google (curl https://antigravity.google/cli/install.sh | bash --dir /usr/local/bin; sin pin de versión: sha512 verificado contra su manifiesto, la versión real queda en el manifiesto). gh por el repo apt oficial de GitHub; azure-cli + extensión azure-devops por el repo apt de packages.microsoft.com (soporta bookworm). Config horneable por agente: pi ~/.pi/agent/models.json, claude ~/.claude/settings.json, codex ~/.codex/config.toml, copilot ~/.copilot/config.json, agy ~/.gemini/antigravity-cli/settings.json. Credenciales horneables (opción): GH_TOKEN vía «gh auth login --with-token» por stdin, CODEX_TOKEN → ~/.codex/auth.json, CLAUDE_TOKEN → ~/.claude/.credentials.json; copilot y agy NO admiten fichero de credenciales documentado (copilot: env o fallback de gh; agy: keyring/OAuth o GEMINI_API_KEY) → siguen con la inyección por stdin de bond-app (excepción D-C). Manifiesto de imagen: /opt/runner-agents, una línea por agente «agent=<n> version=<v> config_sha256=<h|none> credentials=<yes|no>» con cabecera de comentario; lo generado por setup.sh es la fuente que leerá P2.

## Consequences

P2 debe pasar AGENTS/CONFIG_DIR como build-args y leer /opt/runner-agents para el estado del sistema; las plantillas config.example/ y credentials.example.env fijan el formato de entrada; una imagen construida con --credentials es secreto local (D-A). Si Google cambia el instalador de agy o el repo apt de azure-cli, solo cambia setup.sh.
