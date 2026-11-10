---
id: "2026-11-10-bond-app-forma-de-servir-el-tablero-inyeccion-del-token-csp-con-nonce-endpoint-de-rebuild"
title: "bond-app: forma de servir el tablero (inyección del token, CSP con nonce, endpoint de rebuild)"
status: "proposed"
date: "2026-11-10"
decided_by: "agent:pi/kevin"
accepted_by: ""
accepted_via: ""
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

El tablero se sirve en GET /, /board.js y /board.css sin token (solo tras la comprobación de Host loopback de D13); la página inyecta el token de la API en un script inline con nonce CSP por petición, y las respuestas llevan CORP same-origin, X-Frame-Options DENY y ninguna cabecera CORS, de modo que otro origen no puede leer la página ni el token. El cliente es TypeScript con sintaxis borrable servido tras stripTypeScriptTypes (node:module), sin build. La reconstrucción de imagen (criterio 7) añade un único endpoint nuevo, POST /api/v1/system/rebuild, tras la barrera de token, que ejecuta docker build sobre el contexto del runner y no recibe ni toca credenciales; la API y el SSE de P1 quedan intactos.

## Rejected alternatives

Pedir el token al usuario en la página o exponerlo vía una ruta de config: descartado por D17 (el token solo a la página propia). App aparte con Vite/React: ya descartada en D17. Reconstruir la imagen desde el navegador con un docker CLI en el cliente: imposible y más expuesto.

## Consequences

P3 y futuras fases pueden añadir endpoints, pero la entrega del token al tablero debe seguir siendo por inyección en la página. El endpoint de rebuild comparte origen y autenticación que la API (Bearer, loopback).
