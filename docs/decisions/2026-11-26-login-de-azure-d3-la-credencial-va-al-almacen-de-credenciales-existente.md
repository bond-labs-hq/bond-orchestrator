---
id: "2026-11-26-login-de-azure-d3-la-credencial-va-al-almacen-de-credenciales-existente"
title: "Login de Azure D3: la credencial va al almacén de credenciales existente"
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

La caché de MSAL (msal_token_cache.json y azureProfile.json) se guarda en agent_credentials con las mismas reglas que el PAT y el token de agy (0600, por stdin al run).

## Rejected alternatives

Un fichero aparte en el directorio de datos: otro sitio con secretos que proteger y limpiar.
