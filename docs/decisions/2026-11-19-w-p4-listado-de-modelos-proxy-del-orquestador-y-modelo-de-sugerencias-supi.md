---
id: "2026-11-19-w-p4-listado-de-modelos-proxy-del-orquestador-y-modelo-de-sugerencias-supi"
title: "W-P4: listado de modelos proxy del orquestador y modelo de sugerencias supi"
status: "accepted"
date: "2026-11-19"
decided_by: "agent:pi/kevin"
accepted_by: "El usuario lo fijó en el encargo de W-P4: «Que nadie tenga que teclear ids de modelos... Un proxy del orquestador hace GET {base}/models y lo reenvía... multiselector con checkboxes... Ningún id de modelo se teclea si el provider responde. Modelo de sugerencias al estilo de bond setup... se persiste en el estado de la configuración y el orquestador lo inyecta por run donde supi lo lea (~/.pi/agent/supi/config.json). Sin tocar runner/»."
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: /home/jose/gitrepos/bond-hub/docs/plans/2026-11-19-bond-app-wizard-configuracion.md"
  - "branch: plan/bond-app-wizard-configuracion-p4"
  - "head: eec2202"
---


## Context

Al validar W-P3 en vivo el usuario rechazó que haya que teclear ids de modelos. Había que decidir cómo llega la lista de modelos al wizard (el navegador de herdr no puede hablar con el provider con CORS y la API key no debe exponerse), cómo se elige el modelo barato para sugerencias estilo bond setup y por dónde viaja al contenedor sin tocar la imagen del runner antes de su propio plan.

## Decision

W-P4 (wizard de configuración): nadie teclea ids de modelos. El orquestador hace de proxy del listado del provider: POST /api/v1/setup/models {base_url, api_key?} hace GET {base}/models (timeout 5 s, respuesta saneada, la clave solo viaja en el body de esa petición y no se registra ni se devuelve) y el diálogo de pi lo pinta como multiselector de checkboxes; el textarea sigue siendo la fuente de verdad de los ids marcados (solo esos entran en models.json) y la entrada manual sigue operativa si la red falla. Entre los modelos marcados se elige uno «para sugerencias» con heurística estilo bond setup (gratis «:free» → nombre barato flash/mini/small/nano/0.6b… → primero, o «sin sugerencias» = null); se persiste como suggestions_model en el estado de configuración (tabla app_settings, PUT/GET /api/v1/setup) y el orquestador lo inyecta por run en ~/.pi/agent/supi/config.json ({promptSuggestions:{model}}) junto al models.json, con home respetada para el agente hub. runner/ no se toca: la instalación del paquete supi pertenece al plan de la imagen (P2), así que la elección queda guardada e inactiva hasta que la imagen lo incluya.

## Rejected alternatives

Llamar al provider directamente desde el mod (descartado: CORS y clave en el cliente). Inyectar las sugerencias por variables de entorno o argumentos (prohibido por las reglas del repo: nada de credenciales/config sensible por -e ni línea de comandos; se reutiliza injectStdin como con las credenciales). Instalar supi en runner/setup.sh dentro de esta fase (descartado: runner/ queda fuera del alcance de W-P4, la instalación pertenece al plan de la imagen).

## Consequences

El agregado GET /api/v1/setup gana suggestions_model (contrato W-P1 ampliado). InjectCredentials escribe un fichero más por run de pi. Cuando la imagen del runner incluya supi (P2 del plan de la imagen), el fichero ya estará y no hace cambio de código; queda por confirmar que supi lee esa ruta de config.
