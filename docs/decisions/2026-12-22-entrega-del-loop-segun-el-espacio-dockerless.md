---
id: "2026-12-22-entrega-del-loop-segun-el-espacio-dockerless"
title: "Entrega del loop según el espacio Dockerless"
status: "proposed"
date: "2026-12-22"
decided_by: "agent:codex"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: feat/ticket-map"
  - "head: 6a328c1"
---


## Context

El clon gestionado tiene rama y canal de entrega propios. Una carpeta existente puede incluir trabajo de la persona y carecer de repositorio remoto.

## Decision

Usar el motor de loop y un canal privado por ejecución en ambos casos. Mantener la entrega del clon gestionado y dejar la carpeta existente en espera de revisión y entrega manual tras una evaluación positiva. Los planes y el registro viven en la carpeta de trabajo, las guías y el entorno de shell en el directorio privado del run.

## Rejected alternatives

La entrega automática sobre una carpeta existente asumiría una rama y un destino de publicación. Instalar en el checkout las guías del contenedor podría sobrescribir personalizaciones.
