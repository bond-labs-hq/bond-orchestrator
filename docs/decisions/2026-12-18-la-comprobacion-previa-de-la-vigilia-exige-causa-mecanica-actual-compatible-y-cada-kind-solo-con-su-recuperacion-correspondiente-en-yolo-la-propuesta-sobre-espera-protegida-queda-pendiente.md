---
id: "2026-12-18-la-comprobacion-previa-de-la-vigilia-exige-causa-mecanica-actual-compatible-y-cada-kind-solo-con-su-recuperacion-correspondiente-en-yolo-la-propuesta-sobre-espera-protegida-queda-pendiente"
title: "La comprobación previa de la vigilia exige causa mecánica actual compatible y cada kind solo con su recuperación correspondiente; en YOLO la propuesta sobre espera protegida queda pendiente"
status: "accepted"
date: "2026-12-18"
decided_by: "agent:pi/kevin"
accepted_by: "user"
accepted_via: "conversación pi 2026-12-21: «todo, la 1, la 2, la 3»"
supersedes: ""
superseded_by: ""
links:
  - "plan: docs/plans/2026-12-18-supervisor-de-la-factoria.md (hub bond-hub, fase P3)"
  - "decision: 2026-12-18-reservar-la-vigilia-para-incidencias-mecanicas-comprobadas (hub bond-hub, aceptada por la persona)"
  - "branch: plan/supervisor-de-la-factoria-p3"
  - "head: ceda16a"
---


## Context

El plan 2026-12-18-supervisor-de-la-factoria P3 exige comprobar en servidor justo antes de ejecutar por /supervisor/vigilia/actions y rechazar acciones sin causa mecánica actual compatible, pero no fija qué parejas de causa y kind son compatibles ni qué pasa con una petición directa (YOLO) sobre una espera protegida. El contrato solo define el campo attention.

## Decision

En la vigilia, vigilAct recalcula la clasificación con el estado actual y rechaza con 400 (sin crear fila, sin consumir cuota ni tocar terminales) si la atención es human, scheduled o unknown; si es none (actividad normal) solo permite actuar con evidencia mecánica actual (agente cerrado o hallazgo de stuck); si es mechanical exige la recuperación correspondiente: resume solo con presupuesto agotado, relaunch solo con agente cerrado o hallazgo de stuck, nudge con cualquier causa mecánica. En la petición directa con YOLO (POST /supervisor/actions), una espera protegida o incierta no se reactiva: la propuesta queda pendiente para la persona en vez de ejecutarse; la aprobación humana y el modo estándar no se tocan. La comprobación se hace justo antes de ejecutar en ambas superficies, no solo al detectar.

## Rejected alternatives

«Toda propuesta mecánica sobre actividad normal se rechaza también en YOLO»: rompería el comportamiento P1 que el plan manda conservar y sus pruebas; se prefiere la guarda mínima (esperas protegidas). Rechazar con 400 la propuesta YOLO sobre espera protegida en vez de dejarla pendiente: oculta la información a la persona; queda pendiente y decide ella. Comprobar la causa solo al detectar (brief): falla la aceptación «si el estado cambia tras el aviso se protege el nuevo estado»; la comprobación es justo antes de ejecutar.
