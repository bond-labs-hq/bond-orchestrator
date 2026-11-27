---
id: "2026-11-27-sin-restricciones-de-bond-app-a-git-push-dentro-del-run"
title: "Sin restricciones de bond-app a git push dentro del run"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "quiero que quites las restricciones de bond-app a git push"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: 342db20"
---


## Context

Desde 2026-11-25 bond-app instalaba en cada run un hook pre-push global (core.hooksPath) que solo dejaba subir la rama del run, en fast-forward, sin borrar ramas ni tocar .github/workflows. Además desactivaba los hooks propios de los repos.

## Decision

bond-app ya no pone ningún hook ni restricción al push de los agentes dentro del run: empujan como lo haría la persona con sus credenciales. Al preparar git en un run existente se quita el hook antiguo y core.hooksPath, así que los hooks de los repos vuelven a funcionar. La entrega que hace bond-app (su propio push y la PR) mantiene sus comprobaciones.

## Rejected alternatives

Mantener el hook: la persona lo pide quitar. Relajarlo (permitir otras ramas pero no las principales): no es lo pedido.
