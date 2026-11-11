---
id: "2026-11-10-bond-app-forma-de-servir-el-tablero-inyeccion-del-token-csp-con-nonce-endpoint-de-rebuild"
title: "bond-app: forma de servir el tablero (inyección del token, CSP con nonce, endpoint de rebuild)"
status: "rejected"
date: "2026-11-10"
decided_by: "agent:pi/kevin"
accepted_by: "«no quiero un segundo frontend, quiero que esto sea el frontend [...] BOND-APP es lo que hemos montado con ese frontend de herdr modificado (con layout personalizado y utilizando docker por detras)» (usuario, 2026-11-11)"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "decision: docs/decisions — D17 del hub (el orquestador sirve el tablero en su mismo origen)"
  - "test: tests/ui/board.test.ts"
  - "branch: plan/bond-app-p2"
  - "head: ccc234e"
---


## Context

D17 fija que el orquestador sirve el tablero en su mismo origen y que el token solo llega a su propia página, pero deja sin concretar cómo se entrega el token a la página ni cómo se reconstruye la imagen (criterio 7), que necesita algo más que la API congelada de P1.

## Decision

El tablero se sirve en GET /, /board.js y /board.css sin token (solo tras la comprobación de Host loopback de D13); la página inyecta el token de la API en un script inline con nonce CSP por petición —con reemplazo por función y `<` escapado como `\u003c` para que un token personalizado no pueda escapar del script ni alterar la sustitución—, y las respuestas llevan CORP same-origin, X-Frame-Options DENY y ninguna cabecera CORS, de modo que otro origen no puede leer la página ni el token. No existe ninguna configuración de origen permitido para el tablero: en la revisión de P2 (ronda 1, H1) se eliminó `boardOrigin` (y su variable de entorno) porque su bloque CORS, que se aplicaba antes de las rutas del tablero, dejaba leer la página y su token a cualquier app que escuchara en ese puerto (p. ej. el 5173 de Vite); bajo D17 el tablero es solo same-origin y ningún origen recibe cabeceras `Access-Control-*`. El cliente es TypeScript con sintaxis borrable servido tras stripTypeScriptTypes (node:module), sin build. La reconstrucción de imagen (criterio 7) añade un único endpoint nuevo, POST /api/v1/system/rebuild, tras la barrera de token, que ejecuta docker build sobre el contexto del runner (builder clásico `DOCKER_BUILDKIT=0`, `--pull`, opciones de versión opcionales validadas como `^[A-Za-z0-9._-]+$` pasadas como `--build-arg`, timeout, 409 si ya hay un rebuild en curso y stderr de docker fuera de la respuesta HTTP) y no recibe ni toca credenciales; la API y el SSE de P1 quedan intactos.

## Rejected alternatives

Pedir el token al usuario en la página o exponerlo vía una ruta de config: descartado por D17 (el token solo a la página propia). App aparte con Vite/React: ya descartada en D17. Reconstruir la imagen desde el navegador con un docker CLI en el cliente: imposible y más expuesto.

## Consequences

P3 y futuras fases pueden añadir endpoints, pero la entrega del token al tablero debe seguir siendo por inyección en la página y sin conceder CORS a ningún origen: no debe reintroducirse ninguna setting de origen permitido tipo `boardOrigin`. El endpoint de rebuild comparte origen y autenticación que la API (Bearer, loopback). El enlace del tablero con el contenedor usa el mecanismo P0 verificado (`ssh_config` aislado con `IdentityFile` del run + shim `ssh -F` + `HOME`/`XDG`/`TMPDIR` aislados), porque `herdr --remote` rechaza targets que empiezan por `-` y no admite opciones de ssh en la línea.
