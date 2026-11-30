---
id: "2026-11-30-actualizar-runs-en-caliente-siempre-mediante-reemplazo-completo-de-contenedor-nunca-in-place"
title: "Actualizar runs en caliente siempre mediante reemplazo completo de contenedor, nunca in-place"
status: "accepted"
date: "2026-11-30"
decided_by: "agent:agy"
accepted_by: "el atajo rapido no me gusta. Pero el resto si, hagamos un plan"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-30-actualizar-runs-en-caliente.md"
  - "branch: main"
  - "head: f2e065a"
---


## Context

Al actualizar bond o reconstruir la imagen del runner, los contenedores vivos en waiting o blocked quedan con la imagen anterior. Se valoró un atajo in-place (npm i -g + bond sync) frente al reemplazo completo del contenedor conservando /workspace y sesiones.

## Decision

Nunca actualizar paquetes in-place dentro de contenedores de run vivos: actualizar siempre reemplazando el contenedor por uno de la imagen actual, preservando /workspace (mediante volumen exclusivo bond-ws-<runId> o tar stream en runs antiguos) y las sesiones de los agentes, con rollback si falla.

## Rejected alternatives

Atajo rápido in-place (POST /runs/:id/upgrade-bond): descartado por el usuario para evitar divergencias respecto a la imagen verificada.
