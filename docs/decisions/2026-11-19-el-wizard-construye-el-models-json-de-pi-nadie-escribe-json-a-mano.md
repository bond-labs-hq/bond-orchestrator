---
id: "2026-11-19-el-wizard-construye-el-models-json-de-pi-nadie-escribe-json-a-mano"
title: "El wizard construye el models.json de pi: nadie escribe JSON a mano"
status: "accepted"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: "The user rejected asking users to hand-write pi models.json: the wizard must ask provider name, base URL, optional API key and model ids (one per line) and build the providers entry itself; keep an advanced raw-JSON mode."
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "branch: plan/bond-app-wizard-configuracion-p3"
  - "head: 5fde972"
---


## Context

En la validación en vivo de W-P2 el usuario rechazó pedirle a nadie que escriba a mano el providers de pi en models.json para el paso 2 del asistente. El orquestador ya guarda la config de pi tal cual (PUT /settings/credentials/pi) y runner/setup.sh la hornea en ~/.pi/agent/models.json.

## Decision

El paso 2 del wizard ofrece a pi un formulario «modelo local / OpenAI-compatible» con cuatro campos —nombre del provider, base URL, API key opcional y modelos (ids, uno por línea)— y el propio wizard (app/mods/bond-settings/pi-models.js) construye la entrada providers.<nombre> con el mínimo estable del esquema de pi (api "openai-completions", cost a 0, input text+image, contextWindow 131072, maxTokens 8192); sin ruta en la URL se añade /v1 y con API key vacía el campo apiKey se omite. El pegado del JSON completo sigue disponible como «modo avanzado», ahora con el JSON parseado antes de guardar.
