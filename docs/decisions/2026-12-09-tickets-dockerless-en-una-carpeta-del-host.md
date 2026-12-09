---
id: "2026-12-09-tickets-dockerless-en-una-carpeta-del-host"
title: "Tickets Dockerless en una carpeta del host"
status: "proposed"
date: "2026-12-09"
decided_by: "agent:codex/gru"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "run: feat/ticket-dd1e8182"
  - "branch: feat/ticket-dd1e8182"
  - "head: 56c4447"
---


## Context

El menú de Bond necesita crear tickets cuyos runs se ejecuten en el propio host.

## Decision

Un ticket con host_path usa una carpeta absoluta existente en el host del orquestador. El lanzamiento explícito abre el agente instalado localmente en una terminal hc local con la configuración del host.

## Rejected alternatives

Clonar al lanzar en el host añadiría gestión de copias, ramas y credenciales del usuario.

## Consequences

Las operaciones Git se hacen en el checkout existente. El orquestador identifica la terminal por el run, y al cancelar o borrar elimina la terminal sin intervenir en esa carpeta.
