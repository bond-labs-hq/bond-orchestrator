---
id: "2026-11-19-sonda-de-la-imagen-runner-para-el-estado-de-configuracion"
title: "Sonda de la imagen runner para el estado de configuración"
status: "proposed"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "plan: /home/jose/gitrepos/bond-hub/docs/plans/2026-11-19-bond-app-wizard-configuracion.md#w-p1"
  - "branch: plan/bond-app-wizard-configuracion-p1"
  - "head: 40bc3bf"
---


## Context

GET /api/v1/setup necesita decir si la imagen runner existe y qué agentes hornea (manifiesto /opt/runner-agents del plan de imagen), sin requerir Docker en los tests unitarios y sin levantar servicios del run.

## Decision

La sonda vive en DockerClient.inspectRunnerImage: presencia con `docker image inspect`; los agentes se leen con un `docker run --rm --network none --entrypoint cat <imagen> /opt/runner-agents` transitorio (sin puertos, sin volúmenes, sin el entrypoint del run). Si el manifiesto no existe (imagen vieja), presente sin agents. Cualquier fallo de docker lee imagen ausente (nunca 500). El resultado no se cachea: se sonda en cada GET /setup, que es de uso esporádico. Los tests unitarios inyectan la sonda mediante un DockerClient falso, como con el resto de docker.

## Rejected alternatives

docker create + docker cp + docker rm: evita ejecutar el contenedor pero enreda el volcado del fichero (tar) por stdout. Cachear el resultado con TTL: descartado por la baja frecuencia de la llamada y la complejidad de invalidar tras rebuild.
