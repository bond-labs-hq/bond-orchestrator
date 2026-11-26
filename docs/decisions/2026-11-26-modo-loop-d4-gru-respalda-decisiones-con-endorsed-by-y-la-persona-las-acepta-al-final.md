---
id: "2026-11-26-modo-loop-d4-gru-respalda-decisiones-con-endorsed-by-y-la-persona-las-acepta-al-final"
title: "Modo LOOP D4: gru respalda decisiones con endorsed_by y la persona las acepta al final"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. bond impide aceptar la decisión propia y --confirmed-by debe citar a una persona (accepted_via user).

## Decision

Agentes y gru registran sus decisiones como proposed; gru las marca respaldadas con un campo nuevo endorsed_by (bond decisions endorse, jmanuelcorral/bond#91) sin tocar status ni accepted_*; la persona las acepta al final con /accept.

## Rejected alternatives

accepted_via: leader para que gru acepte directamente: daría por aceptadas decisiones que ninguna persona ha visto.
