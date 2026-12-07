---
id: "2026-12-07-la-api-se-traduce-en-el-borde-catalogo-y-localize-por-peticion-segun-accept-language"
title: "La API se traduce en el borde: catálogo y localize por petición según Accept-Language"
status: "proposed"
date: "2026-12-07"
decided_by: "user"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "branch: feat/i18n"
  - "head: 9ce6a9c"
---


## Context

Bond elige inglés o español y sus mods mandan Accept-Language. El orquestador tiene unos 400 throw y textos guardados (progreso de la imagen, pasos de hubs) en español o inglés, y los mods de Bond analizan algunos failure_reason en español.

## Decision

src/i18n.ts tiene un catálogo (clave, en, es, variables {x}); app.ts escribe sus textos con msg() y localizeBody re-renderiza en el idioma de la petición los campos error/detail/message/note/step cuando son textos del catálogo en cualquier idioma. El estado compartido del build guarda detail_key. Sin cabecera, inglés. No se traducen códigos, logs, CLI, doctor, failure_reason, eventos ni nada de dentro de los runs.

## Rejected alternatives

Cambiar cada throw a una clave (demasiado invasivo, 400 sitios); errores con clave tipada (igual de invasivo); traducir failure_reason y eventos (rompe los regex de los mods de Bond).

## Consequences

Un texto nuevo del núcleo sale tal cual hasta que se añade al catálogo; el catálogo debe seguir exactamente el texto que se lanza.
