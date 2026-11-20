---
id: "2026-11-20-modelo-de-trabajo-por-defecto-para-pi-en-la-seleccion-del-setup-y-ajustes-d-m1"
title: "modelo de trabajo por defecto para pi en la seleccion del setup y ajustes D-M1"
status: "accepted"
date: "2026-11-20"
decided_by: "agent:agy/kevin"
accepted_by: "usuario 2026-11-20"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: plan/bond-app-modelo-defecto-y-borrado-p1"
  - "head: 447f91b"
---


## Context

qwen3.5-2b (sin tools) debe quedar solo para sugerencias; falta en la config poder señalar el modelo por defecto de pi.

## Decision

default_model se guarda en la seleccion del setup (GET/PUT /setup); el wizard muestra el selector solo si pi esta seleccionado; es editable en Ajustes junto al de sugerencias.
