---
id: "2026-11-11-bond-app-p5-montaje-del-hub-en-el-contenedor-con-un-clon-por-repo-por-stdin-y-analisis-antes-del-equipo"
title: "bond-app P5: montaje del hub en el contenedor con un clon por repo por stdin y analisis antes del equipo"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P5"
  - "branch: plan/bond-app-p5"
  - "head: 732e31e"
---


## Context

P5 pide que un ticket apunte a un hub existente o liste sus repos, y que el run analice si al hub le falta algo antes de lanzar a los agentes. El token de GitHub no puede llegar al usuario runner ni a variables de entorno (D8); bond hub sync clonaría submódulos con su propia autenticación.

## Decision

Ticket: repo_url (un repo, flujo de P4 sin hub), repos (lista; con dos o más el run crea el hub con bond hub init y bond hub add de cada clon como symlink con su url) o hub_url+hub_base (hub existente); los tickets viejos se leen como lista de uno. Montaje: root clona el hub y cada repo de hub.toml con runner-clone (token por stdin, un clon cada vez, solo URLs https://github.com); un submódulo se monta moviendo su clon a su ruta, al commit que fija el hub, y un enlace con un .bond/hub.local.toml propio del contenedor; después, como runner, bond hub sync --yes. Análisis (estado analyzing, evento hub.analysis): bond hub check --json (el check 'agentes' es aviso: mira todos los agentes del bond.toml y la imagen solo trae pi), repos sin url, fuera de GitHub o inaccesibles, bases que faltan, agentes del equipo que faltan, y un agente de hub (pi -p con herramientas de solo lectura) que devuelve una línea JSON con los repos que faltan; si el agente no responde, es un aviso y cuentan solo las comprobaciones fijas. Con huecos, blocked/hub_incomplete sin lanzar agentes; «Aprobar arreglos» aplica set_url (si el token puede leer github.com/<dueño del hub>/<repo>) y bond hub add en la rama del run del hub, commitea y vuelve a analizar. La entrega de runs con hub se rechaza hasta la segunda parte de P5.

## Rejected alternatives

bond hub sync con un credential helper en el entorno de runner: el agente podría leer el token. Bloquear si el agente de hub falla: un fallo del proveedor pararía todos los runs. Exigir que bond hub check pase entero: falla siempre por los agentes que la imagen no trae.
