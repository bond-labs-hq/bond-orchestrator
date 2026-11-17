---
id: "2026-11-11-p6-colores-de-la-web-ajustados-a-aa-en-la-app-acento-claro-0369a1-dim-mas-claro-en-oscuro"
title: "P6: colores de la web ajustados a AA en la app (acento claro #0369a1, dim más claro en oscuro)"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan:bond-hub/docs/plans/2026-11-10-bond-app.md#P6"
  - "branch: plan/bond-app-p6"
  - "head: 0e7997d"
---


## Context

Criterio 5 de P6: texto principal y secundario a 4,5:1 en los dos modos. En la app el acento colorea texto pequeño (enlaces de PR) y dim es texto secundario de las tarjetas. La marca clara de la web (#0284c7) da 4,1:1 sobre blanco y --vp-c-text-3 (#64748b) da 3,9:1 sobre #0b0f17.

## Decision

Acento claro = --bond-c-brand-hover #0369a1 (5,9:1); #0284c7 queda para ring, bond_cyan y bond_running, que no son texto. dim = #8391a7 en oscuro y #5b6b80 en claro. blocked/working ajustados igual. Los colores de estado solo se usan como relleno y se les exige 3:1. Todo comprobado por tests/ui/brand.test.ts; las diferencias están en TOKENS.md.

## Rejected alternatives

Copiar los valores de la web tal cual (falla AA); usar los colores de estado como texto (obligaría a oscurecerlos mucho en claro).
