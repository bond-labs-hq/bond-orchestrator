---
id: "2026-11-30-ahorro-de-contexto-rtk-y-el-mcp-de-headroom-para-todos-los-agentes-el-proxy-de-headroom-solo-para-pi-con-modelo-propio"
title: "Ahorro de contexto: rtk y el MCP de headroom para todos los agentes; el proxy de headroom solo para pi con modelo propio"
status: "accepted"
date: "2026-11-30"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "si, y quiero que añadas rtk tambien, que es complementario"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "decision: 2026-11-27-nuevo-ticket-opciones-por-defecto-segun-el-tipo-hub-todas-repo-solo-bondificar"
  - "branch: main"
  - "head: ad63589"
---


## Context

Pasar el tráfico de un login de suscripción (Claude Pro/Max, ChatGPT/Codex, Copilot) por un proxy de terceros va contra los términos de Anthropic (no intermediar tokens de suscripción) y arriesga la cuenta; headroom, además, usa por defecto el token OAuth de Claude para consultar el consumo. rtk filtra la salida de los comandos con un hook y no toca ni el tráfico ni las credenciales.

## Decision

Grupo opcional «Ahorro de contexto» en la imagen: rtk (edición OSS, Apache-2.0, sin su proxy BUSL) con su hook en pi, Claude Code y Codex, y headroom (sin [ml]) con su MCP local para esos agentes. Todo sin telemetría; headroom con HEADROOM_NO_SUBSCRIPTION_TRACKING=1 y HEADROOM_OFFLINE=1. El proxy de headroom solo lo usan los proveedores propios de pi (API OpenAI y clave de API propia), con la opción del ticket «Comprimir contexto»; nunca un agente con login de suscripción.

## Rejected alternatives

headroom wrap para Claude/Codex con suscripción: riesgo de baneo sin aviso. Solo instalar sin integrar: no ahorra nada si los agentes no lo usan. El proxy de rtk: licencia BUSL y también intermedia la credencial.
