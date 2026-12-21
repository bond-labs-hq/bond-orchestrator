---
id: "2026-12-18-supervisor-p0-sesion-hc-supervisor-en-el-host-skill-agents-md-en-datadir-supervisor-y-modelo-solo-para-pi"
title: "Supervisor P0: sesión hc 'supervisor' en el host, skill AGENTS.md en <dataDir>/supervisor y modelo solo para pi"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p0"
  - "head: 5c8f425"
---


## Context

La fase P0 del plan 2026-12-15-ejecucion-supervisor necesita una sesión de agente persistente en el host con identidad reanudable («siempre el mismo» entre reinicios), una superficie de control de solo lectura documentada para el agente, y los cinco endpoints del contrato de API fijado entre bond-orchestrator y bond-app.

## Decision

La sesión del supervisor es un terminal hc con nombre estable 'supervisor' en la sesión hc por defecto del usuario (sin máquina de run, machine=null), con cwd <dataDir>/supervisor. El orquestador empaquetado escribe ahí su AGENTS.md (src/core/supervisor-skill.ts) con la API local y la ruta del token (el token nunca viaja en el fichero ni en argv). La identidad se reanuda buscando el terminal vivo por nombre (hc ls), sin estado en memoria obligatorio; startedAt y error se persisten en app_settings (supervisor_started_at / supervisor_error). El modelo configurado solo se aplica a pi (--model), siguiendo el patrón de agentCommandFor; el resto de agentes lo ignoran por ahora. El status agregado (GET /supervisor/status) es solo lectura sobre datos ya decididos por el core (runRepo, ticketRepo, stuckByRun): no toca hc ni docker.

## Rejected alternatives

Terminal en una sesión hc propia del supervisor (como los runs «sin contenedor» con addHostMachine): descartado porque Bond (bond-app) muestra la sesión por defecto del usuario y el botón junto a «Agentes» debe anclar el terminal sin infraestructura extra de máquinas. Pasar --model a todos los agentes: descartado en P0 por no estar verificado en agy/copilot/claude/codex; se sigue el precedente del repo (solo pi). Servidor MCP o CLI para la superficie de control: el plan ya fijó skill+API (curl) para empezar.

## Consequences

bond-app puede encontrar la sesión del supervisor por nombre de terminal ('supervisor') en la sesión hc por defecto. Si más adelante se quiere modelo por agente, hay que verificar los flags de cada CLI. Las acciones del supervisor (P1+) irán más allá de este diseño de solo lectura.
