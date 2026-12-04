---
id: "2026-12-04-migracion-de-bond-a-bond-labs-hq-bond-en-setup-y-update"
title: "Migración de bond a @bond-labs-hq/bond en setup y update"
status: "proposed"
date: "2026-12-04"
decided_by: "user"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "src/core/setup-install.ts"
  - "branch: a3-org"
  - "head: 761d7f7"
---


## Context

bond pasa de @jmanuelcorral/bond a @bond-labs-hq/bond y solo se instala con npm. Hay máquinas con el paquete npm antiguo (su bin bond hace que npm rechace el nuevo con EEXIST) y otras con bond de Homebrew o de un binario de release.

## Decision

setup y update desinstalan @jmanuelcorral/bond de la instalación global de npm antes de instalar @bond-labs-hq/bond. Un bond de Homebrew o de un binario suelto no se toca: setup para con el arreglo (brew uninstall bond o quitar el fichero, y luego npm install -g @bond-labs-hq/bond@<pin>) y update avisa con ese arreglo y sigue actualizando bond-orchestrator.

## Rejected alternatives

Seguir actualizando con brew upgrade o bond update (contradice que todo se instala con npm). Borrar el bond de Homebrew o el binario automáticamente (toca instalaciones ajenas a npm sin preguntar). Instalar con npm --force por encima (deja dos bond y el del PATH puede seguir siendo el viejo).

## Consequences

Quien tenga bond de Homebrew o binario tiene que quitarlo a mano una vez. El paquete antiguo se migra solo.
