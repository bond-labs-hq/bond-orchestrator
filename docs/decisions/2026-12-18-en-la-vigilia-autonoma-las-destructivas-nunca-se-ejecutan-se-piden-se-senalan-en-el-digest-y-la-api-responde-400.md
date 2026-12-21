---
id: "2026-12-18-en-la-vigilia-autonoma-las-destructivas-nunca-se-ejecutan-se-piden-se-senalan-en-el-digest-y-la-api-responde-400"
title: "En la vigilia autónoma las destructivas nunca se ejecutan: se piden, se señalan en el digest y la API responde 400"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "Regla dura: en autónomo NUNCA destructivas, ni siquiera con YOLO activo; se señalan en el digest. (contrato P2 del plan, tarea de la rama plan/ejecucion-supervisor-p2)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-15-ejecucion-supervisor.md"
  - "branch: plan/ejecucion-supervisor-p2"
  - "head: fbe630f"
---


## Context

La fase P2 del plan 2026-12-15-ejecucion-supervisor da al supervisor una superficie de acción autónoma durante los despertares de la vigilia nocturna (POST /api/v1/supervisor/vigilia/actions). Había que decidir cómo materializa la regla dura de que las operaciones destructivas nunca se ejecutan en autónomo, ni siquiera con YOLO activo, pero sí deben aparecer «señaladas» en el digest de la mañana.

## Decision

El endpoint de acciones de la vigilia solo acepta nudge/relaunch/resume. Una petición con kind destructivo (cancel, delete, merge, deliver, budget, stop-loop) responde 400 y la petición queda registrada como flag persistido (app_settings: supervisor_vigil_flags) con run_id, kind, reason e Instant; el digest de la vigilia las incluye en flagged_destructive («destructivas SEÑALADAS, nunca ejecutadas»). Ninguna destructiva se ejecuta en modo autónomo ni con YOLO; las decide siempre una persona en la UI.

## Rejected alternatives

Dejar que el agente anote sus «necesito destrucciones X» por otro canal (evento aparte o campo del brief): rechazado por ampliar la superficie del contrato sin necesidad; el 400 registrado como flag convierte el intento en la señal del digest sin endpoints nuevos.

## Consequences

El skill del supervisor documenta que pedir una destructiva durante un despertar la señala en el digest; bond-app puede mostrar flagged_destructive en el panel. Los flags viejos salen por la ventana de 12h y la lista se recorta a 100.
