---
id: "2026-11-12-bond-app-el-usuario-puede-abrir-una-shell-en-el-contenedor-de-un-run-en-cualquier-momento"
title: "bond-app: el usuario puede abrir una shell en el contenedor de un run en cualquier momento"
status: "accepted"
date: "2026-11-12"
decided_by: "agent:claude/reviewer-1"
accepted_by: "«me parece bien, pero que sepas que voy a querer conectarme al docker exec en cualquier momento (por si falla algo o por si he de comprobar cualquier cosa), regístralo también» (usuario, 2026-11-12)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "docs/plans/2026-11-10-bond-app.md"
  - "branch: main"
  - "head: d0be1b2"
---


## Context

Al proponer «bond team sobre hc» (cada agente como terminal de hc nativa en herdr-app), el usuario pidió poder entrar siempre en el contenedor, por si algo falla o para comprobar cosas.

## Decision

Cada run vivo, en cualquier columna y con cualquier motor de equipo (TUI de herdr hoy, hc después), ofrece en su tarjeta y en su espacio una acción «Shell del contenedor» que abre en herdr-app una shell en el contenedor como runner (una terminal de hc en la máquina del run, que es docker exec), y la tarjeta enseña el comando equivalente (docker exec -it -u runner <contenedor> bash) para usarlo desde fuera. Ningún cambio futuro puede quitar este acceso. Cerrar esa shell no afecta al run.

## Rejected alternatives

Solo el comando docker exec en la documentación: insuficiente, el usuario lo quiere a mano en la app.

## Consequences

Criterio fijo en P7 (si cabe) y en la fase «bond team sobre hc». La shell entra como runner, sin el token de GitHub (D20 sigue igual).
