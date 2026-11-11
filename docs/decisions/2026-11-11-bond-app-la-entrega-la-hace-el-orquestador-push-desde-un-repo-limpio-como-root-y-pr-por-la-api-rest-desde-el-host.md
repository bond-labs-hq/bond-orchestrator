---
id: "2026-11-11-bond-app-la-entrega-la-hace-el-orquestador-push-desde-un-repo-limpio-como-root-y-pr-por-la-api-rest-desde-el-host"
title: "bond-app: la entrega la hace el orquestador: push desde un repo limpio como root y PR por la API REST desde el host"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "Revisión de decisiones del usuario (2026-11-11): «2.- Ok 3.- acepto 4.- Acepto 5.- acepto 6.- acepto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P4"
  - "branch: plan/bond-app-p4"
  - "head: 79b100d"
---


## Context

P4 criterio 2: con D20 el token de gh puede escribir en todos los repos de la cuenta, así que el límite a la rama y al repo del ticket lo tiene que poner el orquestador. El agente corre como runner y controla el clon (hooks, .git/config).

## Decision

El agente nunca tiene el token ni empuja. Al entregar, el orquestador hace commit como runner (hooks desactivados), el runner deja un bundle de refs/heads/<target> en /tmp, y un docker exec como root recibe el token por stdin (D8), copia el bundle a un directorio privado, lo trae a un repo bare nuevo (sin hooks, GIT_CONFIG_NOSYSTEM, HOME propio) y empuja solo refs/heads/<target> a la URL del ticket, sin force. assertPushTarget rechaza cualquier otro repo o rama antes de ejecutar nada, y un ticket no puede tener target_branch igual a base_branch. El PR se abre desde el host con la API REST de GitHub (token solo en la cabecera Authorization); si ya existe uno abierto para la rama, se reutiliza. Evento run.pr_opened; pr_url y pr_number en el run.

## Rejected alternatives

Que el agente empuje con un credential helper en el contenedor: descartado, el agente leería el token. Empujar como root directamente desde /workspace/repo con safe.directory: descartado, ejecutaría hooks o config del repo controlados por el agente con el token en el entorno. gh pr create dentro del contenedor: descartado, pondría el token en el contenedor y no hay gh en la imagen.

## Consequences

No hace falta reconstruir la imagen (los scripts van en línea). Un push que no es fast-forward falla y el run queda blocked con delivery_failed. El token explícito de un lanzamiento solo vive en memoria; tras reiniciar el orquestador la entrega usa el guardado.
