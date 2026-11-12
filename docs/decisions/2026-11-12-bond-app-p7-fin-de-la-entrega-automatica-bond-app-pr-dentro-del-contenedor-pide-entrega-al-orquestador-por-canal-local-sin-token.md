---
id: "2026-11-12-bond-app-p7-fin-de-la-entrega-automatica-bond-app-pr-dentro-del-contenedor-pide-entrega-al-orquestador-por-canal-local-sin-token"
title: "bond-app P7: fin de la entrega automática; bond-app pr dentro del contenedor pide entrega al orquestador por canal local sin token"
status: "accepted"
date: "2026-11-12"
decided_by: "agent:agy/kevin"
accepted_by: "«Una vez está en estado finished, yo pediré que haya PR, que se despliegue, etc (esa parte siempre va a ser mía)... el agente no debe recibir el token gh: ejecuta bond-app pr dentro del contenedor, que pide al orquestador por canal local...» (usuario, 2026-11-12)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-10-bond-app.md#P7"
  - "branch: plan/bond-app-p7"
  - "head: 7d57acf"
---


## Context

En P4 y P5 el run entregaba automáticamente (commit, push y apertura de PR) en cuanto el agente terminaba con código de salida 0. El usuario decidió que la entrega nunca debe ser automática: en Finished, el usuario pide el PR al agente, y este ejecuta bond-app pr dentro del contenedor, el cual solicita la entrega al orquestador a través de un canal local.

## Decision

Se elimina la entrega automática al salir el agente. El run pasa a Finished manteniendo el contenedor y sesión vivos. Para entregar, el agente ejecuta 'bond-app pr' en el contenedor sin parámetros de repo ni rama. Este comando contacta con el orquestador a través de un canal local (socket Unix por run). El orquestador ejecuta la entrega con las garantías de P4/P5 (root sobre el commit exacto, push protegido, workflows guard, sólo feat/<ticket>, apertura de PR desde el host con el token de GitHub). El token de GitHub jamás entra al contenedor ni es visible para el agente.

## Rejected alternatives

Entrega automática al salir el agente: descartada por el usuario. Pasar el token de GitHub al contenedor: descartada terminantemente para evitar fugas de credenciales (D20).
