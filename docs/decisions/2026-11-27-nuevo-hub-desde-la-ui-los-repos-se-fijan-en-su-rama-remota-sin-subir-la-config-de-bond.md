---
id: "2026-11-27-nuevo-hub-desde-la-ui-los-repos-se-fijan-en-su-rama-remota-sin-subir-la-config-de-bond"
title: "Nuevo hub desde la UI: los repos se fijan en su rama remota, sin subir la config de bond"
status: "superseded"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: "2026-11-27-nuevo-hub-rama-base-por-repo-con-combo-hub-en-gitflow-con-develop-y-la-config-de-bond-por-pr"
links:
  - "branch: main"
  - "head: 502e4a6"
---


## Context

bond hub add hace bond init en un repo sin bond y commitea su config en la rama base local; para que el hub apunte a ese commit habría que hacer push a la rama base (main) de cada repo miembro. El hub lo crea bond-app sin terminal, en un contenedor efímero.

## Decision

Al crear un hub desde «Nuevo hub», bond-app fija cada submódulo en la punta de su rama remota (git reset al upstream) y solo hace push de la rama base del repo del hub. Nunca empuja a los repos miembro; los runs preparan esos repos como ya hacen. El repo del hub tiene que estar vacío (bond-app lo crea vacío o se pega uno sin commits).

## Rejected alternatives

Subir el commit de config de bond a la rama base de cada repo: toca la main de repos ajenos sin revisión. Dejar el puntero en el commit local: los clones no lo encuentran.
