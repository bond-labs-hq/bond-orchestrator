---
id: "2026-11-26-login-de-azure-d2-casilla-por-ticket-desactivada-por-defecto"
title: "Login de Azure D2: casilla por ticket, desactivada por defecto"
status: "accepted"
date: "2026-11-26"
decided_by: "agent:claude"
accepted_by: "acepto D1-D5 (Azure, como se recomendaba en jmanuelcorral/bond-app#4)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "issue: jmanuelcorral/bond-app#4"
  - "branch: main"
  - "head: 32079f6"
---


## Context

Login de Azure inyectable en los runs (issue jmanuelcorral/bond-app#4): hoy solo se inyecta el PAT de Azure DevOps, que no da acceso a Azure Resource Manager. Con la cuenta de la persona el agente tiene sus permisos en Azure, producción incluida.

## Decision

«Login de Azure» es una opción de cada ticket (junto a «Docker en el run»), desactivada por defecto; sin ella el run no recibe ~/.azure.

## Rejected alternatives

Inyectarla siempre que haya sesión: daría permisos de Azure a runs que no los necesitan.
