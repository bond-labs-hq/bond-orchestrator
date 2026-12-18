---
id: "2026-12-18-la-vigilia-acepta-params-en-sus-acciones-como-el-contrato-p1-porque-relaunch-y-resume-necesitan-params-name"
title: "la-vigilia-acepta-params-en-sus-acciones-como-el-contrato-p1-porque-relaunch-y-resume-necesitan-params-name"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "Revisión de P2 (t44 gru): «aceptar params en el endpoint ({ name, at, message, model } según el kind, opcionales pero pasados a la ejecución) Y documentarlos en el brief/skill del despertar para que el agente los envío; añadir test de relaunch/resume exitoso vía /vigilia/actions»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p2"
  - "head: b0dfdee"
---


## Context

La revisión de P2 detectó que vigilAct descartaba los params: el endpoint solo aceptaba { kind, run_id, reason } y llamaba a executeAndDecide sin params, pero relaunch/resume los requieren (params.name). Toda acción relaunch/resume durante vigilia fallaba siempre, y 3 fallos consecutivos disparaban el backoff falsamente, saltando el run el resto de la noche.

## Decision

POST /api/v1/supervisor/vigilia/actions acepta además de { kind, run_id, reason } el campo opcional params ({ message } en nudge; { name, agent?, model? } en relaunch; { name, at? } en resume), validado como objeto y persistido en supervisor_actions.params igual que en el contrato P1 de POST /api/v1/supervisor/actions. La ejecución (executeAndDecide) los consume tal cual: sin params.name, relaunch y resume fallan de forma controlada (status failed), y tres fallos consecutivos del mismo run disparaban el backoff saltando el run. El brief del despertar y el AGENTS.md del skill documentan los params para que el agente los envíe.

## Rejected alternatives

Dejar que la vigilia dedujera el agente a relanzar server-side (p. ej. del terminal muerto): descartado porque duplica mecánica que ya vive en el contrato P1 y en relaunchOptions; la corrección mínima y coherente es pasar los params como en propose().
