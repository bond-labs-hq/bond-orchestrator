---
id: "2026-12-18-el-tope-de-5-acciones-run-24h-se-cuenta-sobre-filas-persistidas-de-supervisor-actions"
title: "El tope de 5 acciones/run/24h se cuenta sobre filas persistidas de supervisor_actions"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p1"
  - "head: a1284d5"
---


## Context

El contrato P1 fija un máximo de 5 acciones (cualquier kind) por run en 24h con «contador persistido». Había que elegir entre un contador incremental en app_settings o derivarlo de la tabla de acciones.

## Decision

El tope se implementa contando en supervisor_actions las filas del run con created_at >= ahora-24h (COUNT sobre la tabla, ventana móvil), sin contador separado. Cuenta toda acción propuesta dentro de la ventana, ejecutada, fallida o rechazada por igual; sobrevive reinicios porque vive en la DB. GET /api/v1/supervisor/actions sin ?status devuelve el histórico completo ('all'); 'pending' filtra la cola. Con YOLO activo la propuesta ejecutada responde 201 (no 200/202) con status 'executed'|'failed'.

## Rejected alternatives

Contador incremental en app_settings: descartado, podría divergir de la tabla y no da histórico por ventana. Responder 200 para ejecución directa yolo: descartado, el contrato fija 201 para ambos casos.

## Consequences

Un rechazo consume su hueco del tope (a propósito: el tope limita la tasa de propuestas, no las ejecutadas). El histórico completo de GET /actions sirve a la vez de cola (filtro pending) y de auditoría consultable.
