---
id: "2026-12-18-mecanica-de-la-vigilia-p2-topes-y-backoff-sobre-filas-persistidas-ventana-12h-digest-server-side-y-espera-del-agente-con-tope"
title: "Mecánica de la vigilia P2: topes y backoff sobre filas persistidas (ventana 12h), digest server-side y espera del agente con tope"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p2"
  - "head: fbe630f"
---


## Context

La vigilia nocturna necesita topes, backoff y digest que sobrevivan reinicios del orquestador, y un modo de saber cuándo el agente supervisor terminó de atender el brief de un despertar. El contrato P2 fija la ventana de noche de 12h, el tope max_actions_per_night y el backoff de 3 fallos, pero deja la mecánica abierta.

## Decision

Mecánica de la vigilia (supervisor-vigil.ts): (1) El tope de noche y el backoff se cuentan sobre filas persistidas de supervisor_actions con created_by='vigilia' en una ventana móvil de 12h (sobreviven reinicios); un run con 3 fallos consecutivos (racha de fallos en las filas más recientes de la ventana) se salta el resto de la noche y aparece en skipped_runs; tanto el tope de noche como el backoff responden 429. (2) Las guardas de POST /vigilia/actions no exigen un despertar en curso (la ventana de 12h y los topes hacen el mismo trabajo); el despertar solo da contexto. (3) Un despertar espera a que el terminal hc del supervisor quede «a la espera» (isTerminalWaiting) con tope de 10 min; el digest lo construye el orquestador (no el agente), lo persiste en app_settings y lo envía al chat del supervisor por hc sendText. (4) El timer del ciclo automático se re-sincroniza en cada PUT de ajustes y se limpia al apagar el supervisor o el orquestador.

## Rejected alternatives

Tope/backoff en memoria (se perderían al reiniciar: rechazado, el contrato exige persistencia); exigir un despertar activo para aceptar acciones (haría las guardas no testeables por HTTP y frágil ante despertares perdidos); que el agente escriba su propio digest (fuente de verdad no auditable).
