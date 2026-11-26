---
id: "2026-11-26-modo-loop-d3-las-preguntas-a-gru-van-por-el-canal-bond-app-ask"
title: "Modo LOOP D3: las preguntas a gru van por el canal bond-app ask"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. hc solo marca blocked con diálogos de permiso o confianza; una pregunta en texto libre aparece como idle.

## Decision

Los agentes preguntan con 'bond-app ask "<pregunta>"' dentro del contenedor (FIFO, como bond-app pr); bond-app la pasa a gru y devuelve su respuesta al agente, y las dos quedan en los eventos del run. La heurística de esperando (idle sin terminar) queda como respaldo.

## Rejected alternatives

Solo la heurística: no distingue una pregunta de un agente que ha terminado.
