---
id: "2026-11-20-el-endpoint-team-status-y-el-panel-de-agentes-siempre-incluyen-la-fila-del-orquestador-del-run"
title: "El endpoint team-status y el panel de Agentes siempre incluyen la fila del orquestador del run"
status: "accepted"
date: "2026-11-20"
decided_by: "agent:agy/kevin"
accepted_by: "El usuario pide seguir contigo con la fase P2 del mismo plan (revisión e04c864): P2 — el panel de Agentes siempre muestra el orquestador del run"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: 2026-11-20-bond-app-consola-y-agentes.md"
  - "phase: P2"
  - "branch: plan/bond-app-consola-y-agentes-p1"
  - "head: e15c754"
---


## Context

En runs en modo solo (single ticket) y en runs en cola o heredados sin estado hc, GET /runs/:id/team-status devolvía un array vacío, lo que provocaba que el panel de Agentes mostrara erróneamente 'Sin equipo de agentes activo' y la cabecera dijera 'Sin run activo' a pesar de haber un run seleccionado.

## Decision

GET /runs/:id/team-status siempre devuelve al menos la fila del agente orquestador (repo: 'orquestador', con estado 'arrancando', 'bloqueado'/'en espera', 'trabajando', 'live' o 'sin estado'). En el mod bond-agents se renderiza la etiqueta de rol 'Orquestador' y la cabecera muestra el conteo de activos ('1 activo') sin indicar 'Sin run activo' mientras haya run seleccionado. El modelo añade fallback sintético si la petición está en vuelo.

## Rejected alternatives

Crear un endpoint separado para el orquestador: descartado para mantener el contrato unificado en team-status y no obligar al frontend a hacer peticiones dobles.
