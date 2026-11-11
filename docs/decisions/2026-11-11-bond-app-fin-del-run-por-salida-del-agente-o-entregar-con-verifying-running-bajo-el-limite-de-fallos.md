---
id: "2026-11-11-bond-app-fin-del-run-por-salida-del-agente-o-entregar-con-verifying-running-bajo-el-limite-de-fallos"
title: "bond-app: fin del run por salida del agente o «Entregar», con verifying -> running bajo el límite de fallos"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "Revisión de decisiones del usuario (2026-11-11): «2.- Ok 3.- acepto 4.- Acepto 5.- acepto 6.- acepto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P4"
  - "branch: plan/bond-app-p4"
  - "head: 79b100d"
---


## Context

P4 criterios 3, 4 y 6 (deuda M-3 de P3): el run seguía running hasta timeout cuando el agente terminaba, y no había forma de que un fallo de verificación volviera al agente.

## Decision

La pasada periódica mira la terminal de hc de cada run running: si terminó con código 0 empieza la entrega; con otro código el run falla con agent_exited. La entrega también se lanza a mano (POST /runs/:id/deliver, botón «Entregar…» de la tarjeta). Un fallo de los verify_commands del ticket bajo el límite (BOND_APP_MAX_VERIFY_FAILURES, 3 por defecto) devuelve el run a running (nueva transición verifying -> running) y manda al agente el comando y su salida; al llegar al límite pasa a blocked (verification_failed). Un nudge (POST /runs/:id/nudge, «Desbloquear…») llega al agente escribiéndolo en su terminal, o abriendo otra con el mensaje como prompt si salió, y devuelve un blocked a running con el contador a 0. Sin cambios respecto a la base, el run falla con no_changes; si falla el push o el PR, pasa a blocked con delivery_failed.

## Rejected alternatives

Terminar el run cuando hc informa done/idle: descartado, un agente interactivo queda en espera entre turnos sin haber acabado. Ir a failed tras cada fallo de verificación: descartado, el plan pide N intentos antes de blocked.

## Consequences

Un agente interactivo solo entrega al salir o con «Entregar». El watchdog sigue aplicando el timeout a runs blocked.
