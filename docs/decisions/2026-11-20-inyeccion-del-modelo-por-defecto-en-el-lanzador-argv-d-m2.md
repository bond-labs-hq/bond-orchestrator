---
id: "2026-11-20-inyeccion-del-modelo-por-defecto-en-el-lanzador-argv-d-m2"
title: "inyeccion del modelo por defecto en el lanzador argv D-M2"
status: "accepted"
date: "2026-11-20"
decided_by: "agent:agy/kevin"
accepted_by: "usuario 2026-11-20"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: plan/bond-app-modelo-defecto-y-borrado-p1"
  - "head: 447f91b"
---


## Context

Cambiar el modelo por defecto no debe requerir reconstruir la imagen del runner.

## Decision

La inyeccion del default_model es en el lanzador (argv --model) solo si el ticket no especifica modelo; si el ticket trae modelo manda el del ticket; sin default se mantiene el comportamiento actual.
