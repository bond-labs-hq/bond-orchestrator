---
id: "2026-11-11-p6-tema-de-bond-en-dos-ficheros-bond-light-bond-dark-con-colores-propios-bond-en-el-tema"
title: "P6: tema de bond en dos ficheros (bond-light, bond-dark) con colores propios bond_* en el tema"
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

El plan pedía themes/bond.json claro y oscuro. Probado con herdr-app 0.1.15 en un HERDR_APP_HOME temporal: un fichero de tema con {light, dark} se ignora sin aviso; theme() sí devuelve claves propias del bloque colors (p. ej. bond_running) y acepta #rrggbbaa.

## Decision

Dos temas, app/themes/bond-light.json y bond-dark.json, unidos en la raíz del layout con theme {light, dark} (sigue la apariencia del sistema). Los colores de estado y de marca van en el tema como bond_ready, bond_running, bond_verifying, bond_pr_ready, bond_blocked, bond_failed, bond_teal, bond_cyan, bond_indigo; los mods los leen con stateColor (brand.js) y caen a los nombres de herdr si se elige otro tema. Ningún mod lleva colores literales: el tema es la tabla editable y app/brand/TOKENS.md la documenta (un test comprueba que coinciden).

## Rejected alternatives

Un solo themes/bond.json (herdr-app no lo admite con dos modos); bond.json oscuro solo para el layout y bond-light.json global (asimétrico); colores de estado como constantes en los mods (no siguen claro/oscuro ni se retocan en un sitio).

## Consequences

Los dos temas aparecen en el selector de todos los layouts. Si la persona elige otro tema, la app sigue funcionando con los fallbacks.
