---
id: "2026-12-18-vincular-los-delegados-dockerless-al-terminal-de-gru"
title: "Vincular los delegados Dockerless al terminal de Gru"
status: "proposed"
date: "2026-12-18"
decided_by: "agent:codex/codex"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: fix/dockerless-ticket-agents"
  - "head: 92cc255"
---


## Context

En una carpeta local varias ejecuciones pueden compartir el core de hc. La carpeta sirve para descubrir agentes pero no acredita a qué ejecución pertenece una terminal al relanzarla o al cancelar un ticket.

## Decision

El orquestador obtiene el padre y la carpeta de la ejecución al iniciar el delegado. hc recibe el terminal de Gru como padre explícito y las etiquetas bond.run y bond.agent. Al relanzar o eliminar delegados se comprueban el padre y las etiquetas con hc get y se conserva la identidad del líder.

## Rejected alternatives

Confiar solo en la carpeta puede afectar a otras sesiones. Confiar solo en hc ls pierde las etiquetas en algunas versiones de hc.
