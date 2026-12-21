---
id: "2026-12-18-delegar-desde-el-supervisor-en-el-run-dockerless-del-ticket"
title: "Delegar desde el supervisor en el run Dockerless del ticket"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:codex/codex"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: f45da70"
---


## Context

Si el supervisor abre directamente una terminal local, hc la vincula al supervisor y Bond solo puede inferir el ticket por su carpeta. Varias ejecuciones pueden compartir carpeta.

## Decision

La acción interactiva delegate recibe run_id, agente, nombre y tarea. Al aprobarla, el orquestador obtiene la carpeta del ticket y exige un Gru activo del run como padre. Etiqueta el delegado con bond.run y bond.agent y conserva al líder en los relanzamientos. Iniciar trabajo nuevo en el equipo requiere aprobación incluso con YOLO y queda fuera de la vigilia.

## Rejected alternatives

Lanzar desde el supervisor con hc run delegaría en él la elección de padre y carpeta. Inferir la pertenencia por el directorio solo resuelve el listado.
