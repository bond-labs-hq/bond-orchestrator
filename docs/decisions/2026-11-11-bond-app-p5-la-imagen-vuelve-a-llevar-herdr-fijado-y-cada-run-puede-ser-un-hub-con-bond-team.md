---
id: "2026-11-11-bond-app-p5-la-imagen-vuelve-a-llevar-herdr-fijado-y-cada-run-puede-ser-un-hub-con-bond-team"
title: "bond-app P5: la imagen vuelve a llevar herdr fijado y cada run puede ser un hub con bond team"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "usuario, 2026-11-11 (plan rev. 02ee598): «Volver a meter herdr en la imagen», «Hub multi-agente primero»; «quiero bond-team en cada maquina, como voy a construir un hub y varios agentes dentro de eso?»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P5"
  - "branch: plan/bond-app-p5"
  - "head: 732e31e"
---


## Context

En P3 se quitó herdr de la imagen del runner (solo hc). El usuario rechazó esa decisión el 2026-11-11 porque cada run tiene que poder alojar un hub con varios agentes. El spike de P5 comprobó que la TUI de herdr corre dentro de una terminal de hc, que se escribe en sus paneles y funciona el prefijo, y que bond hub sync/bond team corren sin preguntas en el contenedor.

## Decision

La imagen bond-app-runner:p5 lleva herdr v0.9.3 con sha256 fijado, junto a hc y bond, sin sshd ni puertos. Un ticket con hub (existente o creado desde una lista de repos) arranca en la terminal de hc del run la TUI de herdr y en su primer panel bond team feat/<ticket> --yes, un agente por repo. La imagen trae la config de herdr sin el asistente de primer arranque y un trust.json de pi para /workspace y los worktrees, para que nada espere una respuesta. Rebuild acepta herdr y herdr_sha256 juntos.

## Rejected alternatives

Seguir sin herdr y un agente por terminal de hc: no da bond team ni el hub multi-agente que pide el usuario. Migrar bond team a hc: cambio en bond, fuera de esta fase.
