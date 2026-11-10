---
id: "2026-11-10-p-d8-el-token-de-github-llega-al-contenedor-por-stdin-de-docker-exec"
title: "P-D8: el token de GitHub llega al contenedor por stdin de docker exec"
status: "accepted"
date: "2026-11-10"
decided_by: "agent:claude/kevin"
accepted_by: "usuario, 2026-11-10, en conversación: «Rechazar API key, aceptar resto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P0"
  - "branch: plan/bond-app-p0"
  - "head: 1b8a765"
---


## Context

P-D8 dudaba entre variable de entorno (visible en docker inspect) y fichero secreto montado de solo lectura. Un montaje deja el token legible dentro del contenedor durante todo el run, también para el agente.

## Decision

El token se pasa por la entrada estándar de `docker exec -i <ctr> spike-clone <url> <dest>`. El script lo lee en una variable de shell, lo da a git con un credential helper en `-c` (no persistido en .git/config), redacta la salida y lo descarta. En el host sale de `gh auth token` por tubería, sin fichero. El agente arranca después del clon y como otro usuario.

## Rejected alternatives

Variable de entorno: aparece en docker inspect y en /proc/1/environ. Fichero montado de solo lectura: no aparece en inspect, pero sigue en el contenedor y en el host durante el run.

## Consequences

Push y PR en P3 necesitarán volver a pasar el token por stdin en cada operación (o un helper que lo pida al orquestador). El criterio 4 se verificó con 0 coincidencias en inspect, logs, docker export, docker save, .git/config y /proc/*/environ.
