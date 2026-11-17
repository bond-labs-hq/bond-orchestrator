---
id: "2026-11-11-bond-app-p5-entrega-por-repo-de-un-run-con-hub-con-estado-por-repo-y-el-hub-al-final"
title: "bond-app P5: entrega por repo de un run con hub, con estado por repo y el hub al final"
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
  - "head: 135f4f3"
---


## Context

La segunda mitad de P5 entrega un run con hub: una rama y un PR por repo tocado, incluido el hub si cambió, con las garantías de P4 en cada uno. Hacía falta decidir cómo reintentar sin duplicar, qué cuenta como cambio y cuándo el ticket está listo.

## Decision

Cada repo del análisis (y el hub si tiene hub_url) tiene su estado en el run (repo_states: pending, pushed, pr_opened, no_changes, failed, con sha y PR). Orden: repos y después el hub. Por repo: verify_commands en su worktree, COMMIT_SCRIPT en el worktree y bundle propio; el hub se entrega tal como está commiteado en su rama del run, sin su árbol de trabajo. El push es el de P4 (root, sha exacto, base real de GitHub, guarda de workflows) tras assertHubPushTarget: solo URLs del run, solo feat/<ticket>, nunca la base de ese repo. Sin la rama o sin commits sobre la base real: no_changes. Los commits de config de bond cuentan como cambios. Un fallo no para a los demás: al final el run pasa a blocked con delivery_failed nombrando los repos; un reintento salta pr_opened y no_changes y, para pushed, solo abre el PR. PR Ready solo con todos los repos con cambios en pr_opened; sin ninguno, failed/no_changes. Un hub creado (sin remoto) no se entrega.

## Rejected alternatives

Parar en el primer repo que falla: obligaría a reintentar para ver los demás. Commitear el árbol de trabajo del hub: metería en el PR el bloque que bond hub sync regenera en AGENTS.md.
