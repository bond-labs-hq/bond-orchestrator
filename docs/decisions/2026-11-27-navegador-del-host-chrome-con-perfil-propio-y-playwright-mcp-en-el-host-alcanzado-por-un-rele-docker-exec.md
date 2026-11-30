---
id: "2026-11-27-navegador-del-host-chrome-con-perfil-propio-y-playwright-mcp-en-el-host-alcanzado-por-un-rele-docker-exec"
title: "Navegador del host: Chrome con perfil propio y Playwright MCP en el host, alcanzado por un relé docker exec"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: 502e4a6"
---


## Context

Los agentes del contenedor necesitan un navegador con las sesiones de la persona (SSO, cookies). Un MCP en el host escuchando en la puerta de enlace de Docker choca con el cortafuegos (ufw lo bloquea) y abre un puerto hacia todos los contenedores.

## Decision

Opción por ticket («Navegador del host», apagada por defecto). En el host, bond-app arranca un Chrome con su propio perfil (<data dir>/host-browser/profile, nunca el de diario; DevTools solo en 127.0.0.1) y Playwright MCP fijado (@playwright/mcp@0.0.86) conectado por CDP, también en 127.0.0.1. Cada run con la opción tiene un relé docker exec -i: dentro escucha en 127.0.0.1:9334 y multiplexa las conexiones por stdin/stdout hasta el MCP del host. Sin puertos, sin red hacia el host y sin token: solo los runs que lo piden tienen relé. pi, Claude Code y Codex lo reciben en su config de usuario del $HOME del runner (0600), nunca en los repos.

## Rejected alternatives

MCP en el host por HTTP con token por run: necesita abrir el cortafuegos del host (sudo) y expone un puerto a todos los contenedores. Copiar las cookies al contenedor: no sirve con SSO ligado al dispositivo y deja las cookies legibles en el run.
