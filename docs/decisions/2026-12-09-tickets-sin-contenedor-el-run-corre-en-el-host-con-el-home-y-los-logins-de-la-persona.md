---
id: "2026-12-09-tickets-sin-contenedor-el-run-corre-en-el-host-con-el-home-y-los-logins-de-la-persona"
title: "Tickets sin contenedor: el run corre en el host con el HOME y los logins de la persona"
status: "accepted"
date: "2026-12-09"
decided_by: "user"
accepted_by: "la 1, que corra en el host sin contenedor; Alcance: Repo y hubs; Código: Clon propio por run; Credenciales: Tu HOME y tus logins (usuario, 2026-12-09)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub docs/plans/2026-12-09-bond-ticket-sin-contenedor.md"
  - "branch: feat/host-tickets"
  - "head: d104a76"
---


## Context

Todo run de Bond vive en un contenedor (aislamiento: red, volumen y usuario runner propios; credenciales inyectadas por stdin). La persona quiere poder dar de alta un ticket igual que uno normal pero que corra en su equipo, sin contenedor (plan bond-hub 2026-12-09-bond-ticket-sin-contenedor).

## Decision

Nuevo campo de ticket host: true («Sin contenedor (en este equipo)»). El run usa una carpeta propia ~/.bond-app/runs/<run>/ (0700) con un clon propio, una máquina de hc por run con --via local y sesión de core propia (bond-<run>), y los agentes corren con el HOME real y los logins de la persona: Bond no inyecta credenciales de agentes, Azure ni headroom ni toca la config global de git (las credenciales de git del run van en la config local del clon, con un helper que lee un fichero 0600 de la carpeta del run). Docker en el run, Navegador del host, Comprimir contexto y Login de Azure no aplican y la API rechaza combinarlos con host. Repo único primero (F1), hubs en F2. Solo Linux y macOS; Windows lo rechaza. Sin aislamiento: un agente sin contenedor tiene los permisos de la persona; se avisa en la casilla.

## Rejected alternatives

Worktree de un clon local de la persona (ata el run a ese clon); HOME propio por run con credenciales inyectadas (se pierden las herramientas y configuraciones de la persona); usar la máquina local por defecto de hc en lugar de una sesión propia por run (los terminales del run se mezclarían con los de la persona y no se podría parar el run entero).

## Consequences

Excepción explícita a la regla de aislamiento del AGENTS.md, solo para tickets host. reconcile no vigila contenedores para estos runs; la carpeta del run hace de volumen y se borra en el teardown.

Para que pi no pregunte por la confianza de la carpeta del run (el contenedor lo trae en la imagen), la carpeta de runs (`~/.bond-app/runs`) se añade una vez a `~/.pi/agent/trust.json` de la persona cuando pi está configurado allí.

Convive con `2026-12-09-tickets-dockerless-en-una-carpeta-del-host` (publicada en 0.7.0): aquel ticket trabaja en una carpeta que ya existe (`host_path`, desde el menú «⋯»); este clona por run desde el alta normal (`host`). Son excluyentes en un mismo ticket y comparten las reglas sin contenedor (sin modelo por defecto de Bond, sin memoria del contenedor).
