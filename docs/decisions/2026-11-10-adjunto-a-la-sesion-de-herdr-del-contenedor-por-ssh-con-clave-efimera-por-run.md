---
id: "2026-11-10-adjunto-a-la-sesion-de-herdr-del-contenedor-por-ssh-con-clave-efimera-por-run"
title: "Adjunto a la sesión de herdr del contenedor por SSH con clave efímera por run"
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

La hipótesis de bondv2 (herdr server con --bind y websocket) no existe en herdr 0.9.3: el servidor solo escucha en un socket Unix, y el adjunto remoto oficial es `herdr --remote <destino-ssh>`.

## Decision

La imagen runner lleva sshd (solo usuario runner, solo clave pública, sin root ni contraseña, host keys generadas en cada arranque). Por run se genera una clave ed25519 en $XDG_RUNTIME_DIR; el puerto se publica solo en 127.0.0.1. El host se adjunta con `herdr --remote` usando un HOME, XDG_*, TMPDIR y una ssh_config propios del run, que se borran al terminar.

## Rejected alternatives

Montar el socket Unix de herdr en el host: acopla uid y rutas del host y no sirve para red. Proxy websocket propio: código nuevo sin soporte de herdr.

## Consequences

P1 debe gestionar un puerto y una clave por run. Sin TMPDIR propio, `herdr --remote` deja /tmp/herdr-remote-*.sock en el host si el cliente muere por señal.
