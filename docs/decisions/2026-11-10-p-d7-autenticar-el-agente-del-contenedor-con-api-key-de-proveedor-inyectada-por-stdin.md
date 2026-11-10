---
id: "2026-11-10-p-d7-autenticar-el-agente-del-contenedor-con-api-key-de-proveedor-inyectada-por-stdin"
title: "P-D7: autenticar el agente del contenedor con API key de proveedor inyectada por stdin"
status: "rejected"
date: "2026-11-10"
decided_by: "agent:claude/kevin"
accepted_by: "usuario, 2026-11-10, en conversación: «Rechazar API key, aceptar resto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P0"
  - "branch: plan/bond-app-p0"
  - "head: 1b8a765"
---


## Context

P0 exige que un agente se autentique dentro del hub-contenedor (P-D7 pendiente). En la máquina no hay ANTHROPIC_API_KEY; sí hay un login de suscripción de Claude (OAuth en ~/.claude/.credentials.json) y un proveedor de pi (llamaswap, autohospedado, coste 0) con API key en ~/.pi/agent/models.json.

## Decision

Los agentes del contenedor se autentican con API key de proveedor, no con login de suscripción. La configuración del proveedor (solo el proveedor usado) se copia por stdin de `docker exec -i -u runner` a ~/.pi/agent/models.json (umask 077) del usuario runner del contenedor: nunca en la imagen, en variables de entorno ni en montajes. El spike lo verifica con pi 1.5.1 y llamaswap/flash-halogen.

## Rejected alternatives

Login de suscripción de Claude: descartado porque exige copiar los tokens OAuth del host al contenedor, justo lo que P-D7 quería evitar. API key en variable de entorno: visible en docker inspect. Claude con API key de Anthropic: no hay key en la máquina y pedirla no era necesario para el go/no-go.

## Consequences

P1 debe aceptar una configuración de proveedor por run (o una API key) y transportarla igual. Probar Claude con API key real queda pendiente de que el usuario facilite una key.
