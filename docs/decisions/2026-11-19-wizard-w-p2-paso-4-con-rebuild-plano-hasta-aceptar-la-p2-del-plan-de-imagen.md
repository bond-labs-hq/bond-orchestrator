---
id: "2026-11-19-wizard-w-p2-paso-4-con-rebuild-plano-hasta-aceptar-la-p2-del-plan-de-imagen"
title: "Wizard W-P2: paso 4 con rebuild plano hasta aceptar la P2 del plan de imagen"
status: "accepted"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: "«POST /system/rebuild does not accept an agents list yet (that is the image plan's P2, not accepted); render a plain rebuild with an on-screen note, as the plan's dependency says.» (usuario, sesión W-P2, 2026-11-19)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-19-bond-app-wizard-configuracion.md#w-p2"
  - "pr: rama plan/bond-app-wizard-configuracion-p2 en repos/bond-app"
  - "branch: plan/bond-app-wizard-configuracion-p2"
  - "head: 40281a9"
---


## Context

El paso 4 del asistente de configuración debía reconstruir la imagen con los agentes elegidos, pero eso depende de la P2 del plan del plan de imagen (`ARG AGENTS` en runner/), que aún no está aceptada. El usuario indicó cómo degradarlo mientras tanto.

## Decision

El paso 4 del wizard muestra el estado de la imagen y ofrece un rebuild plano (POST /api/v1/system/rebuild sin lista de agentes), con una nota en pantalla de que el orquestador aún no acepta la selección (P2 del plan de la imagen). Cuando esa P2 se acepte, el paso enviará agents_selected.

## Consequences

Ninguna migración: cuando /system/rebuild acepte `agents`, solo cambia el body de wizRebuild en app/mods/bond-settings/main.js y se quita la nota.
