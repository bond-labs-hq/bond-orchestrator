---
id: "2026-11-26-modo-loop-d1-bond-app-controla-el-bucle-y-gru-pone-el-criterio"
title: "Modo LOOP D1: bond-app controla el bucle y gru pone el criterio"
status: "accepted"
date: "2026-11-26"
decided_by: "agent:claude"
accepted_by: "acepto D1–D7 como recomiendas"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "issue: jmanuelcorral/bond-app#2"
  - "branch: main"
  - "head: 32079f6"
---


## Context

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. Hay que decidir quién lleva el control del bucle.

## Decision

bond-app (src/core/loop.ts) cuenta iteraciones, vigila con hc events, aplica límites (máximo, atasco, timeout), emite eventos loop.* y expone pausar/reanudar/parar; gru decide el contenido: repartir, contestar, registrar decisiones y evaluar.

## Rejected alternatives

Solo gru con un prompt: nadie haría cumplir el máximo y su contexto crecería sin control.
