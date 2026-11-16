---
id: "2026-11-16-bond-app-se-publica-como-jmanuelcorral-bond-app-en-npm-y-se-distribuye-integrado-dentro-de-bond-con-modos-app-y-tui"
title: "bond-app se publica como @jmanuelcorral/bond-app en npm y se distribuye integrado dentro de bond con modos app y tui"
status: "accepted"
date: "2026-11-16"
decided_by: "agent:agy/kevin"
accepted_by: "aprobado"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: chore/bond-1-15"
  - "head: ff1fe04"
---


## Context

Hasta ahora bond-app era un paquete privado local y bond requería instalarlo a mano indicando la ruta local en disco durante bond setup. Además, la experiencia en terminal se denominaba dev en lugar de tui.

## Decision

Publicar bond-app en npm bajo el ámbito @jmanuelcorral/bond-app e incluirlo como dependencia directa de @jmanuelcorral/bond exportando el binario bond-app. En bond se establecen los modos app y tui (con tui reemplazando a dev como nombre intuitivo) y bond setup permite elegir entre ambos de forma inmediata sin rutas locales.
