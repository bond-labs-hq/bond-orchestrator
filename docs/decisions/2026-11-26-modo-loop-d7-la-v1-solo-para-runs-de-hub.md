---
id: "2026-11-26-modo-loop-d7-la-v1-solo-para-runs-de-hub"
title: "Modo LOOP D7: la v1 solo para runs de hub"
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

Diseño del modo LOOP por ticket (issue jmanuelcorral/bond-app#2): tras un plan aprobado y el equipo listo, los agentes trabajan solos y gru, líder del hub, contesta, supervisa, decide y evalúa. Todas las PRs del usuario son de hubs y gru existe como líder del hub.

## Decision

La v1 del modo loop solo se ofrece en tickets en modo hub; en un ticket de un solo repo la casilla no aparece.

## Rejected alternatives

También runs de un solo repo: exige un líder y un equipo que hoy no existen en ese modo.
