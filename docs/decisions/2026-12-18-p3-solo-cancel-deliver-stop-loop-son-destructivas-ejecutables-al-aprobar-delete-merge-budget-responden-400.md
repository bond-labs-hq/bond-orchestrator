---
id: "2026-12-18-p3-solo-cancel-deliver-stop-loop-son-destructivas-ejecutables-al-aprobar-delete-merge-budget-responden-400"
title: "P3: solo cancel/deliver/stop-loop son destructivas ejecutables al aprobar; delete/merge/budget responden 400"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p3"
  - "head: 6fd7a3a"
---


## Context

La fase P3 del plan 2026-12-15-ejecucion-supervisor abre las operaciones destructivas del supervisor: el POST /api/v1/supervisor/actions pasa a aceptarlas, pero solo como propuesta pendiente que la persona aprueba (esa aprobación es la confirmación humana). El contrato fija que solo se implementa la ejecución al aprobar para los kinds cuya primitiva determinista ya exista en el orquestador, y que ante duda se responda 400 al proponer.

## Decision

En P3, POST /api/v1/supervisor/actions acepta como propuesta pendiente (nunca se ejecuta sola, ni con YOLO) las destructivas cuyo primitivo determinista existe y es run-scoped: cancel → Orchestrator.cancelRun, deliver → Orchestrator.deliverRun, stop-loop → Orchestrator.stopLoop (nuevo SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS en types.ts). delete, merge y budget no tienen primitiva run-scoped reutilizable (deleteTicket es ticket-scoped y la semántica run/ramaambigua; no hay mergeRun; no hay cambio de presupuesto/timeout) → 400 claro al proponer, sin encolar. En la vigilia (/vigilia/actions) todas las destructivas siguen 400 y se señalan en el digest (regla dura intacta). Al aprobar una destructiva: 409 si ya estaba decidida (igual que P1), auditoría supervisor.action con actor 'user'. Las acciones expuestas por la API llevan ahora destructive: boolean derivado del kind.

## Rejected alternatives

Aceptar las seis destructivas y fallar en la ejecución: rechazado porque el contrato pide 400 al proponer cuando no hay primitiva (no encolar basura). Ejecutar delete vía deleteTicket(run→ticket): rechazado por ambiguo (blast radius de borrar todos los runs del ticket y ramas) y «si dudas, 400». Ejecutar merge vía gh CLI: no existe primitiva en el orquestador.
