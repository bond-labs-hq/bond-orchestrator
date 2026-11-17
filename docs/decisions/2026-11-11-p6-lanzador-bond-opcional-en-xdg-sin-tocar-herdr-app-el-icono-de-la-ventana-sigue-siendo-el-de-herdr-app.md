---
id: "2026-11-11-p6-lanzador-bond-opcional-en-xdg-sin-tocar-herdr-app-el-icono-de-la-ventana-sigue-siendo-el-de-herdr-app"
title: "P6: lanzador «bond» opcional en XDG sin tocar herdr-app; el icono de la ventana sigue siendo el de herdr-app"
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

El usuario pidió que app:install ofrezca un lanzador bond con el icono de bond, opcional, sin modificar los ficheros de herdr-app, y que se documente lo que no se pueda cambiar. La ventana abierta se asocia por su clase o app_id (herdr-app) con herdr-app.desktop (Icon=herdr-app).

## Decision

--launcher escribe en $XDG_DATA_HOME (si no, ~/.local/share) applications/bond-app.desktop (Name=bond, Icon con ruta absoluta, X-Bond-App=true, sin StartupWMClass), icons/hicolor/scalable/apps/bond-app.svg y bond-app/bond-launch. El script abre herdr-app si no hay ventana, espera a status y hace layout.switch --name bond. Lleva HERDR_APP_HOME si se instaló en otro home. Se niega a pisar ficheros sin su marca; --remove-launcher quita solo los suyos. README y TOKENS.md documentan que el icono de la ventana y de la barra de tareas sigue siendo el de herdr-app.

## Rejected alternatives

StartupWMClass=herdr-app en el lanzador (el escritorio elegiría al azar entre dos .desktop para la misma ventana); editar o duplicar herdr-app.desktop (prohibido por el usuario).
