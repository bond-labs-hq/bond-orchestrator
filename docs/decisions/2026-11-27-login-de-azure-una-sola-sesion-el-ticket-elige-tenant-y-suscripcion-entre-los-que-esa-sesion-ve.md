---
id: "2026-11-27-login-de-azure-una-sola-sesion-el-ticket-elige-tenant-y-suscripcion-entre-los-que-esa-sesion-ve"
title: "Login de Azure: una sola sesión; el ticket elige tenant y suscripción entre los que esa sesión ve"
status: "accepted"
date: "2026-11-27"
decided_by: "agent:claude/dev-claude-2"
accepted_by: "nnnn me gusta la alternativa sencilla"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: main"
  - "head: e51d07b"
---


## Context

Las suscripciones de Azure y Azure Repos pueden estar en tenants distintos. Se propuso una sesión por tenant en Ajustes o una sola sesión con selector en el ticket.

## Decision

bond-app guarda una sola sesión de Azure (el campo opcional «Tenant» de Ajustes solo dice en qué tenant inicia sesión). En «Nuevo ticket» → «Login de Azure» se eligen el tenant y la suscripción entre los que esa sesión ve (los tenants por su nombre, según el perfil de az); por defecto, la suscripción por defecto de la sesión y su tenant. Azure DevOps sigue con su PAT, sin relación con estos tenants.

## Rejected alternatives

Una sesión por tenant con su propio login: cubre tenants que piden login aparte, pero la persona prefiere la sencilla.
