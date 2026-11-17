---
id: "2026-11-11-p6-ajustes-en-panel-lateral-plegable-y-barra-de-estado-bond-status"
title: "P6: Ajustes en panel lateral plegable y barra de estado bond-status"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan:bond-hub/docs/plans/2026-11-10-bond-app.md#P6"
  - "branch: plan/bond-app-p6"
  - "head: 0e7997d"
---


## Context

Criterio 4 de P6: ajustes plegables o en diálogo, más sitio para el tablero y la sesión, y una barra de estado con API, GitHub, versiones y runs activos. herdr-app tiene layout.toggle {id} y recuerda en su estado si un nodo está oculto.

## Decision

El nodo settings (bond-settings) es una columna a la derecha con hidden:true al instalar. Se muestra y oculta con layout.toggle desde los botones Agentes/Ajustes de la barra de título, la ✕ del panel o los elementos API y GitHub de la barra de estado. Nuevo mod bond-status (solo lee GET /health, /settings/github y /runs cada 5 s) con las versiones mínimas, que salen del panel de ajustes. El tablero y la sesión pasan a peso 3 y 3.

## Rejected alternatives

Ajustes como diálogo modal (los diálogos de credencial se abrirían sobre otro diálogo y se perdería el panel siempre a mano); dejar la columna fija de 300 px (resta sitio al trabajo).
