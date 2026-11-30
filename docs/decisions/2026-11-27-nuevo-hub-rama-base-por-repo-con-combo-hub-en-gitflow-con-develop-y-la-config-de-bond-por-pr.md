---
id: "2026-11-27-nuevo-hub-rama-base-por-repo-con-combo-hub-en-gitflow-con-develop-y-la-config-de-bond-por-pr"
title: "Nuevo hub: rama base por repo con combo, hub en gitflow con develop y la config de bond por PR"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "si, al crear el hub lo hacemos via PullRequest? a la rama por defecto? y que genere una PR en el resto de submodulos? como lo ves?"
accepted_via: "user"
supersedes: "2026-11-27-nuevo-hub-desde-la-ui-los-repos-se-fijan-en-su-rama-remota-sin-subir-la-config-de-bond"
superseded_by: ""
links:
  - "branch: main"
  - "head: 502e4a6"
---


## Context

Los equipos con gitflow trabajan en develop, no en main. bond hub add declara --base en hub.toml pero commitea la config de bond en la rama por defecto del repo, y el hub fijaba los repos en esa rama.

## Decision

En «Nuevo hub» cada repo lleva un combo con sus ramas reales (API de GitHub/Azure); su base es la rama de la que salen los runs y a la que van sus PR en modo vertical. El hub elige main o develop (gitflow): su primer commit va a main y, con develop, el hub crea develop desde ahí y sube las dos; hub.toml declara esa base. Con develop en el hub, cada repo que la tenga la trae preseleccionada. Tras todos los bond hub add, bond-app pone cada repo en origin/<base>, lleva allí el commit de config de bond (cherry-pick), lo sube a bond/config y abre una PR hacia esa base; el hub fija cada repo en su base remota. Nunca se sube nada directamente a las bases de los repos; el hub (vacío) sí se sube directo.

## Rejected alternatives

Push directo de la config a la base de cada repo: escribe en main/develop de repos ajenos sin revisión. PR también para el hub: el repo está vacío y no hay rama destino. Dejar la base en un campo de texto con main por defecto: rompe con gitflow.
