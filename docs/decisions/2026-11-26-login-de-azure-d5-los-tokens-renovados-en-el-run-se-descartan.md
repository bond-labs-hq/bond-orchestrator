---
id: "2026-11-26-login-de-azure-d5-los-tokens-renovados-en-el-run-se-descartan"
title: "Login de Azure D5: los tokens renovados en el run se descartan"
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

Login de Azure inyectable en los runs (issue jmanuelcorral/bond-app#4): hoy solo se inyecta el PAT de Azure DevOps, que no da acceso a Azure Resource Manager. az renueva tokens dentro del contenedor durante el run.

## Decision

Al acabar el run, su ~/.azure se va con el contenedor; el almacén solo cambia con un nuevo login en Ajustes.

## Rejected alternatives

Devolver la caché renovada al almacén: un run podría sustituir la credencial de todos los runs.
