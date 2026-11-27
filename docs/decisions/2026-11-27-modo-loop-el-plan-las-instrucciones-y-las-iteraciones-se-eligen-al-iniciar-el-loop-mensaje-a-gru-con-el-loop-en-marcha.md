---
id: "2026-11-27-modo-loop-el-plan-las-instrucciones-y-las-iteraciones-se-eligen-al-iniciar-el-loop-mensaje-a-gru-con-el-loop-en-marcha"
title: "Modo loop: el plan, las instrucciones y las iteraciones se eligen al iniciar el loop; «Mensaje a gru» con el loop en marcha"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "si, 1,2 y 4 me parece bien. Asi tenemos control, no me parece necesario hacerlo en el alta del ticket"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "pr: issue #2"
  - "branch: main"
  - "head: a0c1ede"
---


## Context

El loop arrancaba con un mensaje fijo a gru, sin decir qué plan seguir ni qué esperaba la persona. En NAV-5109 el plan no estaba en docs/plans/ y el más reciente del hub era de otro ticket.

## Decision

«Iniciar loop» abre un cuadro con el plan (por defecto «Historia del ticket», o un fichero de docs/plans/ del hub), las iteraciones (o sin límite) y unas instrucciones libres de hasta 2000 caracteres. bond-app las escribe al principio del registro del loop (docs/loops/<run>.md), las guarda en el run (loop_config) y las manda a gru; loop-lead las relee en cada vuelta. Con el loop en marcha, «Mensaje a gru» añade una instrucción al registro y se la manda. No hay instrucciones en el alta del ticket.

## Rejected alternatives

Instrucciones en el alta del ticket: descartado por la persona (al crear el ticket aún no hay plan). Elegir por defecto el plan más reciente del hub: descartado, en NAV-5109 habría elegido el de otro ticket.
