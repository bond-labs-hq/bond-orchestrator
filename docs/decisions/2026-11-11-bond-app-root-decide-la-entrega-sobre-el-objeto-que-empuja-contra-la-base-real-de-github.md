---
id: "2026-11-11-bond-app-root-decide-la-entrega-sobre-el-objeto-que-empuja-contra-la-base-real-de-github"
title: "bond-app: root decide la entrega sobre el objeto que empuja, contra la base real de GitHub"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "Revisión de decisiones del usuario (2026-11-11): «2.- Ok 3.- acepto 4.- Acepto 5.- acepto 6.- acepto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P4"
  - "commit: 8ffdf53"
  - "branch: plan/bond-app-p4"
  - "head: 8ffdf53"
---


## Context

Revisión 1 de P4 (HIGH-1): la guarda de .github/workflows y la cuenta de commits se calculaban como runner en el clon que controla el agente, y el bundle de /tmp se podía cambiar entre el commit y el push. Un agente podía mover refs/remotes/origin/main o cambiar el bundle y empujar un workflow que GitHub ejecuta con los secretos del repo; se reprodujo contra el repo de prueba.

## Decision

Del clon solo sale el sha de la cabeza de feat/<ticket>. El script de push, como root y en un repo bare nuevo, comprueba que el bundle trae exactamente ese sha (si no, no empuja), trae la base real desde GitHub con el token (refs/heads/<base> como _bond_base) y ahí calcula los commits que añade la rama (0: failed/no_changes) y los ficheros de .github/workflows que cambia, por diff de tres puntos y de dos puntos; si cambia alguno, no empuja y el run queda blocked con el motivo. El token se enmascara de forma literal (awk index()) y la salida se enmascara antes de recortarla.

## Rejected alternatives

Seguir midiendo en el clon con hooks desactivados: descartado, el agente controla las refs y /tmp. Comprobar solo ls-tree de la cabeza: descartado, daría falso positivo con los workflows que ya tiene la base.

## Consequences

Cada entrega hace un fetch de la base desde GitHub antes del push. Un cambio legítimo de workflows lo tiene que empujar una persona. Un workflow ya existente en la base que se dispare con push sigue ejecutando el código de la rama: es inherente a abrir PRs desde el mismo repo.
