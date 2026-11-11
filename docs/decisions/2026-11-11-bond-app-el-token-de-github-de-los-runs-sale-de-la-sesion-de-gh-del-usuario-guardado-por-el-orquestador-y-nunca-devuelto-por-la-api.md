---
id: "2026-11-11-bond-app-el-token-de-github-de-los-runs-sale-de-la-sesion-de-gh-del-usuario-guardado-por-el-orquestador-y-nunca-devuelto-por-la-api"
title: "bond-app: el token de GitHub de los runs sale de la sesión de gh del usuario, guardado por el orquestador y nunca devuelto por la API"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "«podemos \"traspasarle el gh_auth\" o hacer el login mas interactivo?»; preguntado si sustituía al PAT fino de D5, eligió «Usar tu sesión de gh», «Ahora, dentro de P3» (usuario, 2026-11-11)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md (P3, criterio 5)"
  - "decision: bond-hub/docs/decisions/2026-11-11-bond-app-el-token-de-github-de-los-runs-sale-de-la-sesion-de-gh-del-usuario.md (D20)"
  - "branch: plan/bond-app-p3"
  - "head: 36f40ff"
---


## Context

Lanzar un run pedía pegar un token de GitHub cada vez (P2/P3). En el hub, D20 sustituye al PAT fino por repo de D5 por la sesión de gh del usuario; en la memoria de bond-app no había copia de D5 que sustituir.

## Decision

bond-settings tiene una sección GitHub: «Usar mi sesión de gh» ejecuta en el host 'gh auth token --hostname github.com' y lo manda al orquestador con el login de 'gh auth status --json' (el mod no lo guarda, muestra ni registra); «Iniciar sesión» abre una pestaña de herdr-app con 'gh auth login --web'; «Quitar» lo borra. El orquestador lo guarda en la tabla github_credential de su base SQLite 0600, igual que las credenciales de agentes, y la API (GET/PUT/DELETE /api/v1/settings/github) solo dice si hay credencial y su login. Al lanzar, un github_token explícito en la petición manda; si no, se usa el guardado; sin ninguno, el arranque se rechaza antes de crear nada (400, code github_credential_missing, el run sigue en ready) y el diálogo de lanzar dice que se conecte GitHub en Ajustes. El token sigue llegando al contenedor solo por stdin (D8). El diálogo de lanzar ya no tiene campo de token.

## Rejected alternatives

PAT fino por repo guardado una vez (D5): descartado por el usuario por el paso manual. Ofrecer ambas opciones en la UI: descartado. Un fichero 0600 aparte para el token: descartado, las credenciales de agentes ya viven en la base 0600 y así hay un solo sitio que proteger.

## Consequences

El agente de cada run tiene acceso a todos los repos de la cuenta del usuario; el criterio 2 de P4 pasa a comprobar que el run solo empuja la rama del ticket a los repos del ticket. Si el token de gh caduca o se revoca, se renueva igual desde Ajustes.
