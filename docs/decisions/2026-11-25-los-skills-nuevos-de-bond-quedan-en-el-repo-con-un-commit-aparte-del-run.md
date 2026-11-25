---
id: "2026-11-25-los-skills-nuevos-de-bond-quedan-en-el-repo-con-un-commit-aparte-del-run"
title: "Los skills nuevos de bond quedan en el repo con un commit aparte del run"
status: "accepted"
date: "2026-11-25"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "Una vez usemos las nuevas skills de bond, esas quedan en el repo, por lo que hay que actualizar el repo no? ... son compatibles con bond y bond-app por lo que no veo un problema (usuario, 2026-11-25)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: 5140028"
---


## Context

Al arrancar un run, bond tui sincronizaba el catálogo con el bond de la imagen (más nuevo que el del repo) después de arrancar el agente; los ficheros reescritos se mezclaban con el trabajo del ticket en la entrega.

## Decision

Antes de arrancar el agente, en un repo que ya usa bond y con el árbol limpio, bond-app ejecuta bond sync y commitea lo que reescribe como «chore: bond sync (bond X.Y.Z)» con la identidad de la persona; la PR lo lleva como commit aparte y el agente empieza con el árbol limpio.

## Rejected alternatives

Devolver esos ficheros a la versión de la rama al entregar (el repo no se actualiza y el agente trabajaría con unos skills distintos de los que quedan); mezclarlos en el commit de la entrega.
