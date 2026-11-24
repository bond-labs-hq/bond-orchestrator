---
id: "2026-11-24-timeout-minutes-0-significa-sin-timeout-y-es-el-default"
title: "timeout_minutes = 0 significa sin timeout y es el default"
status: "accepted"
date: "2026-11-24"
decided_by: "agent:pi/kevin"
accepted_by: "decidido con el usuario: timeout_minutes = 0 significa SIN timeout, y es el default; un run sin timeout no se mata en NINGUN estado, tampoco en queued: se queda en el estado que quede; lo único que puede terminarlo es el presupuesto o una acción explícita"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: team/timeout-opcional"
  - "head: fed1267"
---


## Context

Los tickets tenían timeout_minutes obligatorio y positivo (default 20 min), y los runs encolados sin timeout explícito se mataban con un fallback de 120 s de cola. El usuario revisa el diseño de la UI en paralelo y quería que esperar no costara tiempo de ejecución.

## Decision

timeout_minutes = 0 significa SIN timeout y pasa a ser el default (create, validación y schema DEFAULT 0). Un run sin timeout no lo termina el watchdog en NINGÚN estado, tampoco en queued (se quita el fallback de 120_000 ms): se queda en el estado que quede; solo el presupuesto o una acción explícita pueden terminarlo. La validación acepta 0 y rechaza negativos, NaN e infinito.

## Rejected alternatives

Mantener el fallback de 120 s en queued (rechazado: mataba runs sin que nadie lo pidiera); dejar timeout obligatorio con valor alto (rechazado: no cubre el caso "sin límite").

## Consequences

La UI (input del diálogo de alta en app/) se adaptará después; el watchdog ignora el timeout cuando es 0 tanto en cola como en ejecución.
