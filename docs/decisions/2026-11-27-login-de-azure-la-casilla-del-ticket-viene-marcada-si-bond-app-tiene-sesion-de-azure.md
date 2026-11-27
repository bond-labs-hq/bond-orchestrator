---
id: "2026-11-27-login-de-azure-la-casilla-del-ticket-viene-marcada-si-bond-app-tiene-sesion-de-azure"
title: "Login de Azure: la casilla del ticket viene marcada si bond-app tiene sesión de Azure"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "si hay sesion de azure guardada en bond-app, deberia marcarla por defecto."
accepted_via: "user"
supersedes: "2026-11-26-login-de-azure-d2-casilla-por-ticket-desactivada-por-defecto"
superseded_by: ""
links:
  - "pr: issue #4"
  - "branch: main"
  - "head: 7d404ee"
---


## Context

La D2 dejaba «Login de Azure» desactivado por defecto en cada ticket. Tras probarlo con una sesión real, la persona prefiere que se marque sola cuando hay sesión guardada.

## Decision

En «Nuevo ticket», la casilla «Login de Azure» viene marcada cuando bond-app tiene una sesión de Azure válida (no caducada); la persona la desmarca en el ticket que no la necesite. Sin sesión, o caducada, no se puede marcar. La API no cambia: un ticket sin el campo no lleva Azure. El aviso de permisos sigue en la casilla y en Ajustes.

## Rejected alternatives

Desactivada por defecto (D2): obliga a marcarla en cada ticket aunque la persona la quiera casi siempre. Inyectarla siempre que haya sesión, sin casilla: quita la opción de lanzar un run sin acceso a Azure.
