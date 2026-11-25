---
id: "2026-11-25-docker-en-el-run-activado-por-defecto-en-el-alta"
title: "Docker en el run activado por defecto en el alta"
status: "accepted"
date: "2026-11-25"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "docker in docker siempre por defecto activado en un ticket ... quiero que el comportamiento por defecto sea activado, vamos a trabajar la mayoria de las veces con devcontainers (usuario, 2026-11-25)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: 5140028"
---


## Context

La casilla «Docker en el run» del alta salía desmarcada (solo se marcaba sola si el repo traía devcontainer); el usuario trabaja casi siempre con devcontainers.

## Decision

En «Nuevo ticket» la casilla «Docker en el run» sale marcada y el alta manda siempre docker explícito (true salvo que se desmarque). En la API, un ticket sin el campo docker sigue sin Docker, para no cambiar a quien la usa directamente. Un run con Docker sigue yendo privilegiado con su volumen propio (riesgo aceptado, aviso en las opciones).

## Rejected alternatives

Cambiar también el defecto de la API (rompe a quien crea tickets sin el campo y a las pruebas que lo asumen); dejarlo como estaba y depender de la detección de devcontainer.
