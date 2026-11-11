---
id: "2026-11-11-bond-app-p5-agente-por-repo-del-equipo-como-default-agent-de-su-bond-toml-solo-agentes-de-la-imagen"
title: "bond-app P5: agente por repo del equipo como default_agent de su bond.toml, solo agentes de la imagen"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "usuario, 2026-11-11: «cuando hacemos plan-team le puedo decir que agentes quiero»; el orquestador lo concretó como default_agent en el bond.toml de cada repo y rechazo de agentes que la imagen no trae"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P5"
  - "branch: plan/bond-app-p5"
  - "head: 135f4f3"
---


## Context

bond team en un hub elige el agente de cada repo por rama:agente, --agent o el default_agent de su .bond/bond.toml. La revisión de la primera mitad pasaba --agent para todos; el usuario quiere elegir agente por repo sin cambiar bond.

## Decision

El ticket da agente por repo (repos[].agent en una lista, repo_agents en un hub existente; si no, el del ticket). El run escribe ese agente como default_agent en el .bond/bond.toml de cada repo solo en disco, lanza bond team sin --agent y restaura el fichero en cuanto el equipo está abierto: no llega a ningún commit. Un ticket con hub solo admite agentes que la imagen trae (BOND_APP_IMAGE_AGENTS, hoy pi); otro se rechaza al crearlo. El --model del ticket se pasa a los agentes solo si todos son pi.

## Rejected alternatives

Cambiar bond para agente por repo en bond team: no hace falta. Commitear el default_agent en el repo: cambiaría la config del usuario en el PR.
