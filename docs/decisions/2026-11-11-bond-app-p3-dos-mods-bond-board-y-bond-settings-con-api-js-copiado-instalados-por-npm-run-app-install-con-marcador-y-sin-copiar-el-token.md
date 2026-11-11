---
id: "2026-11-11-bond-app-p3-dos-mods-bond-board-y-bond-settings-con-api-js-copiado-instalados-por-npm-run-app-install-con-marcador-y-sin-copiar-el-token"
title: "bond-app P3: dos mods bond-board y bond-settings con api.js copiado, instalados por npm run app:install con marcador y sin copiar el token"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "Revisión de decisiones del usuario (2026-11-11): «2.- Ok 3.- acepto 4.- Acepto 5.- acepto 6.- acepto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md (P3)"
  - "branch: plan/bond-app-p3"
  - "head: b54dd1c"
---


## Context

herdr-app no deja que un mod importe ficheros de fuera de su carpeta (herdr-app check: resolves outside the application directory), y P3 pide instalar el layout y los mods en ~/.config/herdr-app con un comando, leyendo el token del fichero de D13.

## Decision

El frontend vive en app/: layout bond (tablero arriba, la pestaña activa abajo, ajustes y agentes a la derecha) y dos mods, bond-board (tablero, diálogos de lanzar y cancelar, abrir sesión con terminal.peek, sondeo cada 3 s) y bond-settings (credenciales, Rebuild, versiones). Cada mod lleva una copia idéntica de api.js y config.js, y un test falla si divergen; la lógica del tablero está en model.js sin dependencias de herdr para probarla en Node. scripts/app-install.ts (npm run app:install) comprueba herdr-app >= 0.1.12 y hc >= 0.1.17, copia layout y mods, escribe en config.js la URL loopback de la API y la RUTA del token (nunca el token), deja un marcador .bond-app con el sha256 del layout instalado y se niega a sobrescribir un mod sin marcador o un bond.json editado (salvo --force para el layout). No cambia de layout en la ventana abierta.

## Rejected alternatives

Un solo mod con todas las vistas: descartada, mezcla tablero y ajustes en un bloque y el plan pide mods bond-*. Generar los mods con un build que inyecte el código común: descartada, añade un paso de build y herdr-app check ya no valdría sobre la carpeta del repo. Copiar el token al instalar: descartada, duplicaría el secreto de D13 fuera de su fichero 0600.
