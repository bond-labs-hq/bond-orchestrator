---
id: "2026-11-10-bond-app-la-pasada-periodica-termina-runs-con-el-contenedor-muerto-n-1"
title: "bond-app: la pasada periódica termina runs con el contenedor muerto (N-1)"
status: "accepted"
date: "2026-11-10"
decided_by: "agent:pi/kevin"
accepted_by: "Usuario, 2026-11-10, encargo de P2: \"the periodic sweep in src/core/orchestrator.ts must terminate as failed with reason container_error any active run (running, verifying, blocked) not in startingRuns or inFlightTerminations whose container is not Up on two consecutive sweeps, through the existing terminateRun path\""
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-10-bond-app.md (P2, acción N-1)"
  - "test: tests/unit/periodic-sweep-container-death.test.ts"
  - "branch: plan/bond-app-p2"
  - "head: ccc234e"
---


## Context

Deuda N-1 de P1: con el orquestador en marcha, un contenedor que muere (p. ej. OOM) no se detectaba y el run seguía `running` hasta su timeout. P2 arrancaba con esta corrección, sin cambiar la API de P1.

## Decision

La pasada periódica de `reconcile` (boot: false) cuenta "strikes": un run activo (`running`, `verifying`, `blocked`) que no está en `startingRuns` ni `inFlightTerminations` y cuyo contenedor no está `Up` en dos pasadas consecutivas se termina como `failed` con motivo `container_error` a través del camino compartido `terminateRun` (teardown, actualización condicional y evento incluidos). Un `Up` entre medias reinicia los strikes.

## Consequences

- Un contenedor OOM-kill o muerto fuera del control del orquestador libera su plaza del semáforo en ~2 intervalos de reconcile en vez de esperar al timeout del run.
- El mecanismo no toca runs arrancados en el medio segundo anterior a la pasada ni terminaciones en vuelo, así que no compite con el arranque.
- `bond-app recover` (arranque en frío) sigue marcando `interrupted` como antes: los strikes solo aplican a la pasada periódica.
