---
id: "2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red"
title: "El canal bond-app pr va por docker exec + FIFO en el contenedor, sin red"
status: "proposed"
date: "2026-11-25"
decided_by: "agent:agy/kevin"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: 2026-11-25-bond-app-instalador"
  - "phase: P1"
  - "branch: plan/instalador-p1"
  - "head: 98b0885"
---


## Context

En Linux con cortafuegos activo (como ufw en CachyOS), un contenedor en una red bridge de run no alcanza al anfitrión ni por la IP de la pasarela de su red ni por host.docker.internal (que resuelve a 172.17.0.1 de docker0). Abrir el cortafuegos exige sudo, lo que el instalador y el orquestador evitan.

## Decision

Sustituir el canal HTTP de bond-app pr por un docker exec de larga duración (como root) por run vivo que crea y lee /var/run/bond-app/pr.fifo (mkfifo 0600, propietario runner). El script bond-app pr escribe el token por run (leído de /var/run/bond-app/pr.env, 0600, inyectado por stdin) y un id de petición en el FIFO y espera hasta 600 s el fichero /var/run/bond-app/pr-<id>.json. El orquestador valida el token en tiempo constante, ejecuta deliverRun(runId) y escribe el resultado por stdin de docker exec (0600, runner).

## Rejected alternatives

Socket Unix montado desde os.tmpdir() (falla con Docker Desktop en macOS/Windows); HTTP local hacia host.docker.internal o pasarela bridge (bloqueado por ufw en Linux sin sudo).
