---
id: "2026-11-13-bond-app-adopta-el-motor-hc-para-ejecutar-tickets-en-hub-contenedores-con-paneles-nativos-en-herdr-app"
title: "bond-app adopta el motor hc para ejecutar tickets en hub-contenedores con paneles nativos en herdr-app"
status: "accepted"
date: "2026-11-13"
decided_by: "agent:agy/bob"
accepted_by: "Plan P9 (2026-11-10-bond-app.md, rev fd5ff4a): the bond-app agent switches runs to the hc engine, labels each agent terminal and hub leader into run space, Waiting/Running and agents panel from hc status with no docker exec to query, herdr TUI mode stays selectable per ticket, D23 container shell intact"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: plan/bond-app-p9"
  - "head: d80601f"
---


## Context

En P5 y P7, la ejecución de tickets de hub en un contenedor runner arrancaba la TUI anidada de Herdr dentro del terminal de hc del run, requiriendo multiplexación interna (ctrl+b) y consultas continuas por docker exec para evaluar el estado de los agentes (Waiting/Running) y alimentar el panel de agentes. Esto impedía aprovechar las capacidades nativas de división de paneles, redimensionado, scroll y copiado del frontend herdr-app.

## Decision

1. bond-app adopta 'hc' como motor de terminales predeterminado para tickets y runs de hub (ticket.team_engine: 'hc'), manteniendo 'herdr' como modo seleccionable por ticket (D19, D23 intacta).
2. El hub leader y los agentes de cada repositorio arrancan como terminales nativas de hc etiquetadas con 'herdr.space=s1' y 'herdr.tab=t1', permitiendo que herdr-app las organice directamente como paneles nativos.
3. El estado de los agentes (Waiting/Running) y las filas del panel de agentes se derivan directamente de la API de hc (hc get / hc ls) sin emitir llamadas docker exec para consultarlo.
4. El envío de respuestas o nudge a agentes bloqueados se entrega directamente a la terminal hc correspondiente mediante hcClient.sendText.

## Rejected alternatives

1. Mantener Herdr TUI anidado como único motor: descartado porque duplicaba atajos de multiplexor, dificultaba scroll/copia nativa en herdr-app y sobrecargaba el contenedor con llamadas docker exec cada pocos segundos.
2. Eliminar completamente el modo Herdr TUI: descartado porque el contrato P9 exige que el modo TUI de herdr permanezca seleccionable por ticket para diagnósticos y regresión.
