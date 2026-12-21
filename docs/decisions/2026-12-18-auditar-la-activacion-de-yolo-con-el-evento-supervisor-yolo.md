---
id: "2026-12-18-auditar-la-activacion-de-yolo-con-el-evento-supervisor-yolo"
title: "Auditar la activación de YOLO con el evento supervisor.yolo"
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

El contrato P1 del supervisor exige que cada activación del modo YOLO (PUT /api/v1/supervisor/settings con yolo:true) se audite como evento, pero solo definía el evento 'supervisor.action' (ligado a una acción y a un run). La activación de YOLO no pertenece a ninguna acción ni a un run.

## Decision

La activación de YOLO se audita con un nuevo tipo de evento 'supervisor.yolo' (payload { yolo: true, actor: 'user' }) publicado en el SSE existente /api/v1/events, emitido solo en la transición false→true (un PUT yolo:true con YOLO ya activo no vuelve a emitir). run_id/ticket_id del evento van vacíos porque no hay run asociado. Los eventos de acciones siguen siendo 'supervisor.action' con { action_id, kind, run_id, status, actor }.

## Rejected alternatives

Reutilizar 'supervisor.action' con kind 'settings' y run_id vacío: descartado porque mezcla dos superficies y confunde a quien filtra por kind. No auditar la activación: descartado, el contrato la exige.

## Consequences

bond-app (mod bond-supervisor) puede suscribirse al SSE sin run_id para enterarse de activaciones de YOLO. El unión OrchestratorEvent['type'] en src/types.ts incluye 'supervisor.yolo'.
