---
id: "2026-11-27-descargas-del-navegador-del-host-una-carpeta-por-run-montada-en-solo-lectura"
title: "Descargas del navegador del host: una carpeta por run, montada en solo lectura"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: 502e4a6"
---


## Context

El Chrome del host descarga en la carpeta de descargas del sistema; el agente del contenedor no la ve. Montar una carpeta común en todos los runs con navegador rompería la regla de no compartir volúmenes entre runs.

## Decision

bond-app indica a Chrome por CDP (Browser.setDownloadBehavior, allowAndName) que descargue en <datos>/host-browser/downloads/.incoming y, al terminar cada descarga, la mueve a downloads/<run> del run que usaba el navegador (el único conectado, o el último activo en el último minuto; si no se sabe, a downloads/sin-run, que no se monta). Cada run con «Navegador del host» monta solo su carpeta en ~/descargas en solo lectura (:ro). Las carpetas se conservan al acabar el run.

## Rejected alternatives

Una carpeta común montada en todos los runs: un run vería lo de otro (volumen compartido). Copiar por docker cp: más lento y sin ventaja; el montaje :ro impide además que el contenedor escriba en el disco del equipo.
