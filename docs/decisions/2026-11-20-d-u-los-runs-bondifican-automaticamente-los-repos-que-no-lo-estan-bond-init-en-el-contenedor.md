---
id: "2026-11-20-d-u-los-runs-bondifican-automaticamente-los-repos-que-no-lo-estan-bond-init-en-el-contenedor"
title: "D-U: los runs bondifican automáticamente los repos que no lo están (bond init en el contenedor)"
status: "accepted"
date: "2026-11-20"
decided_by: "agent:pi"
accepted_by: "\"no, me interesa que si abro un repo desde bond, se bondifique. Asi que hemos de bondificarlo antes de abrirlo. Esa es la magia.\""
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: ccf2e5c"
---


## Context

Los repos sin .bond/bond.toml caían al lanzador pelado (pi a pelo, sin statusbar ni nada de bond), lo que parecía un fallo de carga de PI. El usuario quiere que abrir un repo desde bond lo bondifique: «hemos de bondificarlo antes de abrirlo. Esa es la magia».

## Decision

Cuando el repo clonado de un run no tiene .bond/bond.toml, el orquestador ejecuta en el contenedor «bond init --yes --agents <agente del ticket>» antes de lanzar al agente y commitea el resultado como commit propio («chore: bond init») en la rama de feature; así el probe de bond tui pasa y la bondificación viaja en el PR. Si bond init falla, el run continúa igual que hoy (sondeo falla → lanzador pelado).

## Rejected alternatives

Bondificar sin commitear (a descartar: AGENTS.md queda modificado y sucio en el árbol, y el repo no conserva la bondificación tras el run); exigir bond init manual y seguir cayendo a pelado (rechazado explícitamente por el usuario).

### Enmienda (2026-11-20, tras probar en vivo)

El commit «chore: bond init» es mínimo, como en bond-hub: se stagean solo `.bond/bond.toml` y `AGENTS.md` (este solo si `bond init` lo ha creado o modificado). El resto de lo que escribe `bond init` son ficheros de runtime del puesto de trabajo (`.agents/`, `.pi/` y similares): se quedan en el disco del contenedor para que el agente los use, pero se añaden a `.git/info/exclude` para que ni ese commit ni los `git add -A` del agente arrastren nunca esos ficheros al PR. El repo sigue quedando bondificado tras el run (bond.toml + AGENTS.md viajan en el PR).
