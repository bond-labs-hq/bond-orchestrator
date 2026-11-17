---
id: "2026-11-11-p6-la-marca-vive-en-app-brand-y-app-install-la-copia-a-mods-bond-titlebar-brand"
title: "P6: la marca vive en app/brand y app:install la copia a mods/bond-titlebar/brand"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan:bond-hub/docs/plans/2026-11-10-bond-app.md#P6"
  - "branch: plan/bond-app-p6"
  - "head: 0e7997d"
---


## Context

Los mods cargan imágenes con image() relativas al home de herdr-app; los mods no comparten carpetas. El logo lo usan la barra de título, la vista previa del layout (en línea) y el icono del lanzador.

## Decision

Fuente única en app/brand (isotipo y wordmark claro y oscuro, bond-app.svg, TOKENS.md). app:install copia solo los .svg a mods/bond-titlebar/brand/ (BRAND_DIR de brand.js). La vista previa bond.svg lleva los mismos paths en línea; un test comprueba que coinciden. brand.js va copiado idéntico en cada mod, como api.js.

## Rejected alternatives

SVGs dentro del mod bond-titlebar (la marca quedaría escondida en un mod); copias en cada mod (deriva).
