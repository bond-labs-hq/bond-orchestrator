---
id: "2026-11-11-bond-app-la-pasada-periodica-vuelve-a-registrar-la-maquina-de-hc-de-un-run-vivo-que-el-core-perdio"
title: "bond-app: la pasada periódica vuelve a registrar la máquina de hc de un run vivo que el core perdió"
status: "accepted"
date: "2026-11-11"
decided_by: "agent:claude/kevin"
accepted_by: "Revisión de decisiones del usuario (2026-11-11): «2.- Ok 3.- acepto 4.- Acepto 5.- acepto 6.- acepto»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: bond-hub/docs/plans/2026-11-10-bond-app.md"
  - "phase: P4"
  - "branch: plan/bond-app-p4"
  - "head: 79b100d"
---


## Context

P4 criterio 5 (deuda M-1 de P3): tras una actualización de herdr-app el core de hc del host volvió sin la máquina de un run vivo. Con hc 0.1.20 un reinicio normal conserva las máquinas (machines.json); el problema es un core que vuelve sin ese estado.

## Decision

En cada pasada periódica (y al arrancar) el orquestador lista las máquinas de hc y, para cada run running, verifying o blocked cuya máquina falte, la añade otra vez con el mismo nombre y el mismo --via (docker exec como runner). La terminal del agente sigue viva en el core del contenedor, así que la misma dirección (bond-<run>/t1) vuelve a responder. Nunca falla el run por esto; si hc no responde, se reintenta en la siguiente pasada. Se publica agent.event hc.machine_reregistered.

## Rejected alternatives

Fallar el run cuando desaparece la máquina: descartado, el contenedor y el agente siguen bien. Vigilar hc events en vivo: descartado por ahora, la pasada de 5 s basta y no añade un proceso más.
