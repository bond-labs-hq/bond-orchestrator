---
id: "2026-11-27-analisis-del-hub-la-persona-puede-seguir-sin-los-huecos-que-son-opinion-del-agente-seguir-sin-ellos"
title: "Análisis del hub: la persona puede seguir sin los huecos que son opinión del agente («Seguir sin ellos»)"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "la de iniciar loop y la de seguir sin ellos"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: a0c1ede"
---


## Context

El análisis del hub bloqueó NAV-5109 porque el agente nombró un repo que él mismo decía que era solo contexto de lectura; no había forma de seguir sin volver a analizar.

## Decision

Un run bloqueado por hub incompleto ofrece «Seguir sin ellos» (POST /runs/:id/hub/proceed) solo cuando todos sus huecos son opinión del agente de análisis (missing_repo, agent_not_ready); arranca el equipo con los repos del hub. Las comprobaciones fijas (repo sin montar, base que falta, URL no soportada) se siguen arreglando antes. El análisis se muestra en el panel como una línea de avisos con su diálogo.

## Rejected alternatives

No bloquear cuando el agente dice ready:true con repos que faltan: cambia el contrato de fallar cerrado sin que la persona lo vea. Solo «Desbloquear» con un mensaje: vuelve a gastar un análisis y depende del LLM.
