---
id: "2026-11-25-un-run-de-hub-abre-una-sola-sesion-el-lider-gru-sin-equipo-automatico"
title: "Un run de hub abre una sola sesión: el líder (gru), sin equipo automático"
status: "accepted"
date: "2026-11-25"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "que sea un hub no quiere decir que arranquemos a todos los agentes a trabajar. Solo deberiamos abrir una sesion con 1 agente (el hub leader - gru) (usuario, 2026-11-25)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: ~/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md"
  - "branch: main"
  - "head: 1388873"
---


## Context

Un ticket de hub arrancaba el líder con la orden de abrir bond team con todos los repos y, si no lo hacía en 3 minutos, bond-app lo abría por él (P7, criterio 9): cuatro agentes de pago trabajando sin que nadie lo pidiera. Además el líder iba con la etiqueta herdr.tab=t1, la de la shell bond-init, y no tenía pestaña propia.

## Decision

Con el motor hc, un run de hub arranca solo el líder, llamado gru (BOND_AGENT=<kind>/gru), en su propia pestaña. Su prompt lleva la historia, los repos del hub y cuáles tienen ya la rama del run; trabaja desde el hub (git switch <rama> en cada repo que toca) y abre agentes por repo con bond team solo si la persona se lo pide. Sin fallback de bond team ni cambio del agente por defecto de los repos; tras un reinicio, un gru vivo basta para reutilizar el run. El motor herdr (legado) no cambia.

## Rejected alternatives

Mantener el equipo automático (gasta tokens en agentes que nadie pidió); abrir el equipo sin repartir tareas (los agentes arrancan igualmente).
