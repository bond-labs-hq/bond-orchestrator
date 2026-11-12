---
id: "2026-11-12-bond-app-nuevo-diseno-visual-opendesign-con-paleta-bond-y-tipografia-jetbrains-mono"
title: "bond-app nuevo diseño visual opendesign con paleta bond y tipografia JetBrains Mono"
status: "accepted"
date: "2026-11-12"
decided_by: "agent:agy/kevin"
accepted_by: "He estado trabajando con opendesign en el diseño del kanban y el panel de agentes. Tipografías, colores modo oscuro y modo claro. A la parte de la consola de momento no le des importancia. ¿Puedes rehacerlo con este diseño?"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: plan/bond-app-p7"
  - "head: 5cf132c"
---


## Decision

Adoptar la paleta custom --bond-500..--bond-950 del diseño web opendesign (kanban.html) para modo claro y oscuro, con tipografía JetBrains Mono en toda la interfaz (layout bond.json y todos los mods bond-*), actualizando los temas bond-dark.json, bond-light.json, la tabla de TOKENS.md, los elementos de bond-board, bond-agents con el look distintivo del líder del hub y componentes circundantes (titlebar, status bar, settings), preservando el contraste WCAG AA.

## Rejected alternatives

Mantener la paleta P6 inspirada en VitePress con Geist en la interfaz; descartada por petición expresa del usuario para alinear con el diseño de opendesign.

## Consequences

La interfaz adopta la estética Obsidian Developer Dark y Clean Slate Light con JetBrains Mono monoespaciado en toda la aplicación, manteniendo íntegras todas las funcionalidades desarrolladas (5 columnas, modo kanban/sesión, panel de agentes vinculado a selección, shell del contenedor D23 y modales).
