---
id: "2026-11-26-modo-loop-d2-una-iteracion-es-una-vuelta-de-revision-de-gru"
title: "Modo LOOP D2: una iteración es una vuelta de revisión de gru"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. El máximo configurable necesita una unidad.

## Decision

Una iteración = gru reparte o continúa fases, los agentes trabajan hasta quedar parados, gru revisa (collect, verificaciones, decisiones) y decide continuar, corregir o pasar de fase. loop.max_iterations cuenta estas vueltas.

## Rejected alternatives

Cada turno de cualquier agente: depende del número de agentes y no refleja avance.
