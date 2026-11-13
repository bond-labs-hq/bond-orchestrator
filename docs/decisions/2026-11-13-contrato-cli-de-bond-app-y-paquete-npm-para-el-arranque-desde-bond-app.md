---
id: "2026-11-13-contrato-cli-de-bond-app-y-paquete-npm-para-el-arranque-desde-bond-app"
title: "Contrato CLI de bond-app y paquete npm para el arranque desde bond app"
status: "accepted"
date: "2026-11-13"
decided_by: "agent:agy/stuart"
accepted_by: "usuario: «de momento en primer plano, ya añadiremos algo para ejecutarlo como servicio»; «Paquete npm bond-app»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: /home/jose/gitrepos/bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P8"
  - "branch: plan/bond-app-p8"
  - "head: 41747ad"
---


## Context

P8 del plan bond-app-v2 y D21. bond debe poder arrancar bond-app con 'bond app' o sin subcomando por defecto. bond-app se distribuye como paquete npm con el binario 'bond-app' en PATH.

## Decision

Definir el contrato CLI del binario 'bond-app' con subcomandos start (en primer plano con directorio por defecto ~/.bond-app y parada limpia con SIGINT/SIGTERM), install (layout, mods y temas en herdr-app), open (abrir herdr-app y cambiar al layout bond), status (estado del orquestador e integracion) y --version. Salida 0 en exito/running, 1 en error/stopped (con --json reporta running boolean con salida 0). Paquete npm 'bond-app' con campos bin y files para distribucion local con npm pack e instalacion global con npm install -g.

## Rejected alternatives

Ejecutar bond-app en segundo plano como demonio/servicio (descartado por el usuario: 'de momento en primer plano, ya añadiremos algo para ejecutarlo como servicio'). Iniciar el orquestador internamente dentro de bond sin binario independiente (descartado: rompe la separacion de repos y la distribucion modular).
