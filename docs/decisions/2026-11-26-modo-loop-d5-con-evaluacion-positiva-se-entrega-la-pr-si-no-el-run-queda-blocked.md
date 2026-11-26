---
id: "2026-11-26-modo-loop-d5-con-evaluacion-positiva-se-entrega-la-pr-si-no-el-run-queda-blocked"
title: "Modo LOOP D5: con evaluación positiva se entrega la PR; si no, el run queda blocked"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. Al terminar el bucle gru evalúa todo el trabajo en docs/loops/<run>.md.

## Decision

Evaluación positiva: entrega normal del run (verificación, push y PR). Evaluación negativa, máximo alcanzado, atasco o gru pidiendo a una persona: el run pasa a blocked con el motivo.

## Rejected alternatives

Parar siempre para que revise la persona antes de la PR: el bucle no terminaría nunca solo.
