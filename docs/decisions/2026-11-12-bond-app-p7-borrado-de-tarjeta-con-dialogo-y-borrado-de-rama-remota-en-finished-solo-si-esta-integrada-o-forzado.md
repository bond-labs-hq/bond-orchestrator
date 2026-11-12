---
id: "2026-11-12-bond-app-p7-borrado-de-tarjeta-con-dialogo-y-borrado-de-rama-remota-en-finished-solo-si-esta-integrada-o-forzado"
title: "bond-app P7: borrado de tarjeta con diálogo y borrado de rama remota en Finished solo si está integrada o forzado"
status: "accepted"
date: "2026-11-12"
decided_by: "agent:agy/kevin"
accepted_by: "«Y si está en finished, podré borrar la tarjeta (contenedor, worktree, e incluso rama local y remota ya que ya se ha tenido que integrar nuestro trabajo en main). Siempre voy a poder tener un botón delete en cada paso.» (usuario, 2026-11-12)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-11-10-bond-app.md#P7"
  - "branch: plan/bond-app-p7"
  - "head: 7d57acf"
---


## Context

Anteriormente, al terminar o cancelar un run, el contenedor y la máquina se borraban pero el ticket quedaba en el tablero sin opción explícita de borrado completo ni gestión de ramas git remotas.

## Decision

Cada tarjeta ofrece un botón de borrado en cualquier columna. Un diálogo enumera los recursos que se borrarán: contenedor Docker, red, máquina de hc, worktrees y rama local. En el estado Finished, además se borra la rama remota feat/<ticket> de cada repositorio únicamente si está integrada en su rama base en GitHub; si no está integrada, el diálogo muestra un aviso destacado y exige confirmación explícita con 'borrar igualmente' para proceder a borrar la rama remota.

## Rejected alternatives

Borrar la rama remota incondicionalmente: descartada por riesgo de pérdida de trabajo no integrado. No borrar la rama remota nunca: descartada para evitar ramas huérfanas tras completar la tarea.
