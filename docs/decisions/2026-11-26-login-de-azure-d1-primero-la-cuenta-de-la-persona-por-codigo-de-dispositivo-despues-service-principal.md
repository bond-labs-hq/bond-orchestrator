---
id: "2026-11-26-login-de-azure-d1-primero-la-cuenta-de-la-persona-por-codigo-de-dispositivo-despues-service-principal"
title: "Login de Azure D1: primero la cuenta de la persona por código de dispositivo, después service principal"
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

La P1 hace 'az login --use-device-code' en un contenedor de login efímero (como el login de agy). El service principal (certificado o secreto, nunca en argumentos) llega en la P3.

## Rejected alternatives

Solo service principal: obliga a crear una identidad en Azure antes de poder usarlo. Solo la cuenta de la persona: deja sin opción de permisos acotados.
