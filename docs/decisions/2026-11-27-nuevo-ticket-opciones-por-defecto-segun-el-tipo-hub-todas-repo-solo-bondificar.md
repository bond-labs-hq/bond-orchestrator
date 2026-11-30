---
id: "2026-11-27-nuevo-ticket-opciones-por-defecto-segun-el-tipo-hub-todas-repo-solo-bondificar"
title: "Nuevo ticket: opciones por defecto según el tipo (hub: todas; repo: solo Bondificar)"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "a partir de ahora si el proyecto es un hub, todas las opciones (login, docker, navegador, loop) van a ir por defecto activas. Si es un repo, solo Bondificar."
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "decision: 2026-11-25-docker-en-el-run-activado-por-defecto-en-el-alta"
  - "decision: 2026-11-27-login-de-azure-la-casilla-del-ticket-viene-marcada-si-bond-app-tiene-sesion-de-azure"
  - "branch: main"
  - "head: 502e4a6"
---


## Context

Las opciones del alta tenían valores por defecto sueltos: Docker marcado siempre (2026-11-25), Login de Azure marcado si había sesión (2026-11-27) y Navegador del host y Modo loop desmarcados.

## Decision

Si el ticket es de un hub, vienen marcadas Login de Azure (si bond-app tiene una sesión válida), Docker en el run, Navegador del host y Modo loop. Si es de un repo, solo Bondificar. El formulario las aplica cada vez que cambia el tipo (repo ↔ hub), salvo las que la persona haya tocado; un devcontainer ya no marca Docker en un repo.

## Rejected alternatives

Mantener los valores sueltos de cada opción: en un hub hay que marcar cuatro casillas cada vez y en un repo Docker iba privilegiado sin pedirlo.
