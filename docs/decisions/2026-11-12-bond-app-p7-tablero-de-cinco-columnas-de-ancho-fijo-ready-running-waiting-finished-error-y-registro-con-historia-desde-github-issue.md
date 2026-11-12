---
id: "2026-11-12-bond-app-p7-tablero-de-cinco-columnas-de-ancho-fijo-ready-running-waiting-finished-error-y-registro-con-historia-desde-github-issue"
title: "bond-app P7: tablero de cinco columnas de ancho fijo (Ready, Running, Waiting, Finished, Error) y registro con historia desde GitHub issue"
status: "accepted"
date: "2026-11-12"
decided_by: "agent:agy/kevin"
accepted_by: "«las columnas las quiero de ancho fijo, creo que solo deberían haber 5, Ready, Running, Waiting, Finished y Error. Las que están ready, es que las acabamos de crear, y en ellas hacemos el proceso de registro, miramos si hay hub, miramos si hay enlazada historia de usuario (ya sea en github o JIRA)...» (usuario, 2026-11-12)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-10-bond-app.md#P7"
  - "branch: plan/bond-app-p7"
  - "head: 7d57acf"
---


## Context

El tablero de P6 mostraba seis columnas con plegado estrecho para las vacías y la historia del ticket se limitaba al prompt inicial. El usuario solicitó simplificar a cinco columnas fijas (Ready, Running, Waiting, Finished, Error) que representen el ciclo de vida del ticket tal y como lo vive el usuario, con soporte de historias enlazadas a issues de GitHub ahora y JIRA en una fase posterior.

## Decision

El tablero implementa cinco columnas de ancho fijo en orden Ready, Running, Waiting, Finished, Error. Cada estado mapea unívocamente a una columna: Ready (ready, queued, analyzing), Running (running, verifying), Waiting (blocked, hub incompleto, verificación fallida, URL de issue inaccesible o agente esperando respuesta), Finished (finished, pr_ready), Error (failed). En Ready se registra el ticket leyendo la historia de la URL de issue de GitHub mediante la sesión de gh del host (nunca en el contenedor). Si la issue es inaccesible o inválida, o si el agente de análisis de hub falla, el run va a Waiting con el motivo. Al seleccionar una tarjeta en Running o Waiting se muestra su terminal en el panel inferior de consola sin ventana flotante.

## Rejected alternatives

Mantener seis columnas con plegado dinámico: descartada por el usuario. Integrar JIRA inmediatamente: aplazado a una fase posterior.
