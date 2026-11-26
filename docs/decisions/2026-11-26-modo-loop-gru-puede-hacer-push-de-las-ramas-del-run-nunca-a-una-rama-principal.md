---
id: "2026-11-26-modo-loop-gru-puede-hacer-push-de-las-ramas-del-run-nunca-a-una-rama-principal"
title: "Modo LOOP: gru puede hacer push de las ramas del run, nunca a una rama principal"
status: "accepted"
date: "2026-11-26"
decided_by: "agent:claude"
accepted_by: "el loop lead si va a poder hacer push, si no no podra lanzar casos de prueba sobre entornos. lo importante es que nunca haga push a una rama principal tipo main o develop"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "issue: jmanuelcorral/bond-app#2"
  - "issue: jmanuelcorral/bond#91"
  - "branch: main"
  - "head: 2d801f1"
---


## Context

La P2 del loop (jmanuelcorral/bond#91) prohibía todo push a gru. La persona necesita que el loop pueda lanzar pruebas sobre entornos, que se disparan al subir la rama.

## Decision

En un loop, gru (loop-lead) puede hacer push de las ramas de trabajo del run (la rama del run en cada repo) para probarlas en los entornos de su CI, solo con commits revisados y anotándolo en el registro del loop. Nunca a una rama principal (main, master, develop, la base de cada repo en hub.toml, ramas de release), nunca forzado y nunca borrando ramas remotas. Los miembros del equipo no hacen push. Abrir y actualizar la PR sigue siendo de la entrega de bond-app. El hook pre-push que bond-app instala en el run ya solo deja pasar la rama del run, sin forzar.

## Rejected alternatives

Prohibir todo push a gru: el loop no podría validar criterios que dependen de un entorno desplegado.
