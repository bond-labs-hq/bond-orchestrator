---
id: "2026-11-11-bond-app-p3-la-imagen-lleva-hc-fijado-y-no-herdr-la-sesion-del-run-es-una-maquina-de-hc-bond-run-con-el-agente-en-su-terminal"
title: "bond-app P3: la imagen lleva hc fijado y no herdr; la sesión del run es una máquina de hc bond-<run> con el agente en su terminal"
status: "rejected"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "«1.- pero quiero bond-team en cada maquina, como voy a construir un hub y varios agentes dentro de eso?» (usuario, 2026-11-11)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md (P3)"
  - "branch: plan/bond-app-p3"
  - "head: b54dd1c"
---


## Context

D19 pide que cada contenedor lleve hc y que el orquestador lo registre como máquina por docker exec. El plan dejaba abierto si bond necesita el herdr de terminal dentro: bond launch/team lo usan, pero en P3 el agente del run no arranca con bond sino directamente en una terminal de hc.

## Decision

La imagen runner/Dockerfile instala herdr-core 0.1.17 desde releases.herdr.dev con su sha256 fijado y deja fuera herdr, sshd y los puertos publicados (docker run --init, sin -p). Al arrancar un run, el orquestador guarda primero el nombre bond-<runId> (en minúsculas) en hc_machine, hace hc machine add --via 'docker exec -i -u runner -w /home/runner <ctr> sh -c' --install (sin --temp, porque herdr-app oculta las máquinas temporales) y arranca el agente con hc run --on <máquina> --bg --no-parent --no-notify --name agent; el run expone hc_machine y hc_terminal en lugar de ssh_port y private_key_path (columnas borradas por migración). El comando es el agente del ticket con su prompt como primer mensaje, o BOND_APP_AGENT_COMMAND (array JSON) para pruebas. El teardown hace hc machine rm antes de borrar contenedor y red; si falla, borra igualmente contenedor y red y deja el run cleanup_pending. «Rebuild» acepta hc y hc_sha256 solo juntos (cierra la deuda N1 de P2).

## Rejected alternatives

Dejar herdr en la imagen por si bond team lo necesita: descartada, P3 no arranca bond team y añade un binario y un checksum sin uso. Instalar hc solo con --install desde el host: descartada, la versión dependería del host y no quedaría fijada en la imagen. Máquinas con --temp: descartada, herdr-app no las muestra.

## Consequences

Para usar bond launch/team dentro del contenedor habría que volver a meter herdr (o que bond use hc). Los tests que llaman a hc usan una sesión propia (HC_SESSION y XDG en /tmp/bhc-*, por el límite de 107 bytes del socket).
