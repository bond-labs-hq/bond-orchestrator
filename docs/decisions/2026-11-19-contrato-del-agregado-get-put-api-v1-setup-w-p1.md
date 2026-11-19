---
id: "2026-11-19-contrato-del-agregado-get-put-api-v1-setup-w-p1"
title: "Contrato del agregado GET/PUT /api/v1/setup (W-P1)"
status: "proposed"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: /home/jose/gitrepos/bond-hub/docs/plans/2026-11-19-bond-app-wizard-configuracion.md#w-p1"
  - "branch: plan/bond-app-wizard-configuracion-p1"
  - "head: 40bc3bf"
---


## Context

El plan del wizard (2026-11-19) pide un estado de configuración agregado en el orquestador para que la UI sepa qué falta antes de abrir el asistente. Faltaba fijar qué agentes lista el agregado, contra qué valida PUT y cuándo es complete.

## Decision

El agregado de /api/v1/setup lista los cinco agentes que runner/setup.sh puede hornear (SETUP_AGENTS = pi, claude, codex, copilot, agy), no los siete de SUPPORTED_AGENTS; PUT valida agents_selected contra ese mismo conjunto (desconocido → 400). complete = gh con credencial + al menos un agente con credencial + imagen runner presente; setup_done es una marca independiente escrita solo por PUT explícito. La selección vive en una tabla clave/valor nueva (app_settings) dentro de la base del orquestador; las credenciales no cambian de tabla ni viajan por este endpoint.

## Rejected alternatives

Validar agents_selected contra SUPPORTED_AGENTS (los siete): rechazado porque opencode/crush no pueden hornearse aún en la imagen (D-B del plan de imagen) y el agregado mostraría agentes imposibles de completar. Derivar complete también de que todos los agentes elegidos tengan credencial: rechazado porque el propio plan exige en el paso del wizard solo «al menos un agente con credencial».
