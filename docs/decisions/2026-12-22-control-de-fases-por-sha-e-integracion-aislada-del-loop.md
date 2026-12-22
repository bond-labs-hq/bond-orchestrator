---
id: "2026-12-22-control-de-fases-por-sha-e-integracion-aislada-del-loop"
title: "Control de fases por SHA e integración aislada del loop"
status: "proposed"
date: "2026-12-22"
decided_by: "agent:codex"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: 2026-12-22-loop-supervisado"
  - "branch: feat/ticket-map"
  - "head: 6a328c1"
---


## Context

Una ronda de conversación no demuestra que la revisión corresponda al cambio que se integra. El modo Dockerless debe preservar la carpeta original.

## Decision

Persistir el equipo efectivo y las fases en el run. Validar terminal, rol, commit y árboles limpios. Verificar el merge en un worktree separado antes de avanzar la rama del ticket. Dejar la aceptación en manos de la persona y la publicación desactivada por defecto.

## Rejected alternatives

Contar vueltas permite que Gru cierre la fase sin revisión. Integrar antes de verificar exigiría revertir cambios en una rama compartida si falla una prueba.
