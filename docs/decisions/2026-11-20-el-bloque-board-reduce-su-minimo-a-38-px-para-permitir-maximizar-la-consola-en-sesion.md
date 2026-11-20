---
id: "2026-11-20-el-bloque-board-reduce-su-minimo-a-38-px-para-permitir-maximizar-la-consola-en-sesion"
title: "el bloque board reduce su minimo a 38 px para permitir maximizar la consola en sesion"
status: "proposed"
date: "2026-11-20"
decided_by: "agent:agy/kevin"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-20-bond-app-consola-y-agentes.md"
  - "phase: P1"
  - "branch: plan/bond-app-consola-y-agentes-p1"
  - "head: e5dbb7e"
---


## Context

En commit 409f46d9 el minimo de board se subio de 38 a 240 px para evitar colapsos. Sin embargo, herdr-app aplica el minimo de forma estricta, impidiendo que layout.resize a 38 px en modo sesion reduzca el bloque por debajo de 240 px y dejando ~200 px de zona muerta sobre la consola.

## Decision

Ajustar min a 38 px en el bloque board de app/layouts/bond.json (altura de la barra de sesion) y asegurar en BondBoard.init() la restauracion a weight: 3 en modo kanban. En sesion la terminal ocupa >=90% del alto util sin zona muerta y al volver al kanban se restaura el tablero completo.

## Rejected alternatives

Ocultar board con layout.hide (elimina la barra de sesion y el boton Volver al kanban); aplanar bond.json a hijos de root (rompe la posicion de los paneles laterales agents y settings); dual weights con min 240 px (bloqueado por la restriccion min del layout engine).
