---
id: "2026-12-09-tickets-dockerless-en-una-carpeta-del-host"
title: "Tickets Dockerless en una carpeta del host"
status: "accepted"
date: "2026-12-09"
decided_by: "agent:codex/gru"
accepted_by: "quiero las dos opciones. Que pueda crear un ticket de algo que ya tengo en disco, o generarlo de algo que está publicado como ticket."
accepted_via: "user"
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

La persona quiere las dos formas (2026-12-09): este ticket para algo que ya tiene en disco, y `2026-12-09-tickets-sin-contenedor-…` (`host`, un clon por run desde el alta normal) para un repo publicado. La alternativa rechazada aquí (clonar) es esa otra forma, no un descarte general.
