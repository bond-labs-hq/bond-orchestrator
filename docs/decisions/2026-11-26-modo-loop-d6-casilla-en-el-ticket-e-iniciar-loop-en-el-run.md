---
id: "2026-11-26-modo-loop-d6-casilla-en-el-ticket-e-iniciar-loop-en-el-run"
title: "Modo LOOP D6: casilla en el ticket e Iniciar loop en el run"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. El loop empieza después de tener el plan y el equipo listos.

## Decision

La casilla Modo loop del ticket (con su máximo de iteraciones) lo habilita; el run arranca como hoy con gru, y la persona pulsa Iniciar loop cuando el plan está en docs/plans del hub. Sin la casilla, el botón no aparece.

## Rejected alternatives

Arranque automático en cuanto gru encuentre un plan: podría arrancar con un plan a medio revisar.
