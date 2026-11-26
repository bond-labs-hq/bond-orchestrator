---
id: "2026-11-26-login-de-azure-d4-suscripcion-por-defecto-en-ajustes-cambiable-por-ticket"
title: "Login de Azure D4: suscripción por defecto en Ajustes, cambiable por ticket"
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

Login de Azure inyectable en los runs (issue jmanuelcorral/bond-app#4): hoy solo se inyecta el PAT de Azure DevOps, que no da acceso a Azure Resource Manager.

## Decision

Tras el login se elige una suscripción por defecto; el ticket puede indicar otra, y el run hace 'az account set' con ella.

## Rejected alternatives

Solo la de por defecto: obliga a cambiar Ajustes para trabajar en otra suscripción.
