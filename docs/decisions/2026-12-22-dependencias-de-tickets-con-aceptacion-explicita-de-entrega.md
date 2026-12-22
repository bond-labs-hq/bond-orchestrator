---
id: "2026-12-22-dependencias-de-tickets-con-aceptacion-explicita-de-entrega"
title: "Dependencias de tickets con aceptación explícita de entrega"
status: "proposed"
date: "2026-12-22"
decided_by: "user"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: feat/ticket-map"
  - "head: 6a328c1"
---


## Context

Un proceso que termina con éxito puede marcar el ticket como finished aunque su trabajo siga pendiente de revisión.

## Decision

Persistir las dependencias en SQLite. Exigir confirmación de entrega del ticket terminado para habilitar nuevos arranques de sus dependientes. Evitar ciclos y mezclas entre hubs explícitos distintos.

## Rejected alternatives

Usar el fin de la terminal como aprobación desbloquearía trabajo antes de tiempo.
