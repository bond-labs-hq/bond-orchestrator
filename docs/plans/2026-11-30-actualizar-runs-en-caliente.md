---
name: "2026-11-30-actualizar-runs-en-caliente"
description: "Actualizar contenedores de runs vivos a la nueva imagen del runner sin perder /workspace ni sesiones de agentes"
created_at: "2026-11-30T11:18:35Z"
last_implementation_at: "2026-11-30T14:26:30Z"
has_completed_all_phases: true
---

# Actualizar runs en caliente a la nueva imagen

## Source and revision

- Plan identifier: `2026-11-30-actualizar-runs-en-caliente`
- Source: petición del usuario en conversación (tras publicar `v0.3.8`, descartando actualización *in-place* de paquetes).
- Reviewed revision: `04037e8` (`main`)
- Reference repository and branch: `jmanuelcorral/bond-app` (`main`)
- Design baseline: [AGENTS.md](../../AGENTS.md), [docker-client.ts](../../src/runner/docker-client.ts), [image-builder.ts](../../src/runner/image-builder.ts), [orchestrator.ts](../../src/core/orchestrator.ts)
- Approval: aprobado por el usuario en conversación (`si a todo`, 2026-11-30).

## Goal

Permitir actualizar un run vivo (en `waiting` o `blocked`) a la imagen actual del runner sin perder `/workspace` (código, submódulos, worktrees, cambios sin commitear) ni el hilo de los agentes, reemplazando el contenedor de forma atómica y con rollback automático si falla antes del cambio.

## Scope and exclusions

- **Incluye**:
  - Reemplazo completo del contenedor del run por uno nuevo con `this.config.runnerImage`.
  - Migración de `/workspace` y sesiones de agentes (`pi`, `claude`, `codex`, `copilot`) por *tar stream* para contenedores existentes y por volumen exclusivo por run para runs nuevos.
  - Rehidratación completa del run (credenciales por stdin, `headroom`, `hostBrowser`, `azureLogin`, `prepareGit`, `bond sync`, registro `hc`) y reanudación de `gru`/equipo.
  - Detección de imagen desactualizada en la API y acción **«Actualizar contenedor…»** en la UI (`bond-board`).
- **Excluye**:
  - Actualizaciones *in-place* de `bond`/herramientas dentro del contenedor viejo.
  - Volúmenes compartidos entre distintos runs (`AGENTS.md`).
  - Migración de runs en estado `running` o `verifying` con turnos activos sin pausar antes.

## Verified context

- Cada contenedor lleva la etiqueta `dev.bond-app.recipe` ([image-builder.ts](../../src/runner/image-builder.ts#L63-L65)), y `runnerRecipeHash()` calcula la huella actual.
- [orchestrator.ts](../../src/core/orchestrator.ts) ya dispone de `relaunchHandoff()` para resumir el estado de un agente y de las rutinas de rehidratación (`injectCredentials`, `startHeadroomForPi`, `prepareAgentEnv`, `injectHostBrowser`, `injectAzureLogin`, `prepareGit`).
- En un run de Docker privilegiado (`ticket.docker === true`), `/var/lib/docker` usa un volumen anónimo propio que no se comparte entre runs.

## Decisions, dependencies, and risks

- **D1 — Siempre reemplazo de contenedor, nunca actualización *in-place*** (aprobada por el usuario, 2026-11-30): [2026-11-30-actualizar-runs-en-caliente-siempre-mediante-reemplazo-completo-de-contenedor-nunca-in-place.md](../decisions/2026-11-30-actualizar-runs-en-caliente-siempre-mediante-reemplazo-completo-de-contenedor-nunca-in-place.md).
- **D2 — Estados elegibles**: solo `waiting` y `blocked` (cuando los agentes están parados entre turnos).
- **D3 — Aislamiento de volúmenes**: el volumen `bond-ws-<runId>` es exclusivo del `runId` y se elimina en `cancelRun` / limpieza / `reconcile`; nunca se comparte entre runs (`AGENTS.md`).
- **Riesgo de rollback**: si falla la creación, transferencia o arranque del contenedor nuevo, se limpia el contenedor/red nuevos y el contenedor viejo sigue intacto sin tocar `runs` en SQLite.

## Phases

### P1: Migración atómica de un run vivo a la imagen actual (backend + API)

- Outcome: Un run en `waiting` o `blocked` puede migrarse con `POST /api/v1/runs/:id/upgrade-container` a un contenedor nuevo con `this.config.runnerImage`, conservando `/workspace`, sesiones de agentes y rehidratando credenciales, `headroom`, `hc` y `bond sync`.
- Owning repository: `jmanuelcorral/bond-app`
- Dependencies: ninguna.
- Affected contracts:
  - `DockerClient`: helpers para exportar/importar archivos `tar` entre contenedores (`getArchive` / `putArchive` o stream `docker cp` sin guardar secretos).
  - `Orchestrator.upgradeRunContainer(runId)`: flujo atómico (snapshot + handoff/sessionId → nuevo contenedor + red → copiar `/workspace` y sesiones → rehidratar + `bond sync` → registrar `hc_machine` + reanudar `gru`/equipo → actualizar SQLite → eliminar contenedor y red viejos).
  - HTTP API: `POST /api/v1/runs/:id/upgrade-container` (200 con el `Run` actualizado; 400/409 si el estado no es `waiting`/`blocked` o ya hay una operación en curso).
- Acceptance criteria:
  - `/workspace` (incluidos ficheros sin commitear y worktrees) y las sesiones de agentes quedan íntegros en el contenedor nuevo.
  - `runs.container_id`, `runs.container_name`, `runs.hc_machine` y `runs.hc_terminal` apuntan al contenedor nuevo; el viejo y su red desaparecen.
  - Si falla cualquier paso antes de confirmar en SQLite, el contenedor viejo sigue vivo y sin cambios, y el nuevo se limpia.
  - Negativo: rechaza `queued`, `analyzing`, `running`, `verifying`, `finished`, `failed` o doble invocación concurrente.
- Actions:
  - [x] Añadir soporte de transferencia `tar` por stream en `src/runner/docker-client.ts`.
  - [x] Implementar `upgradeRunContainer(runId)` en `src/core/orchestrator.ts` con guardas de concurrencia y rollback.
  - [x] Exponer `POST /api/v1/runs/:id/upgrade-container` en `src/server/app.ts`.
  - [x] Añadir tests unitarios (estado, concurrencia, rollback) y test de integración con contenedores reales.
- Verification: `npm run typecheck && npm test` y test de integración verificando fichero sin commitear en `/workspace` tras cambiar de imagen.
- Risks and recovery: si `hc` pierde el terminal anterior, `bond-agents` recrea el espacio/pestañas con la nueva `hc_machine` y `hc_terminal`.

### P2: Volumen exclusivo por run para `/workspace` en runs nuevos

- Outcome: Los runs creados a partir de esta fase montan un volumen Docker exclusivo `bond-ws-<runId>:/workspace`, de modo que `upgradeRunContainer` reutiliza el volumen al instante sin copiar `/workspace` por `tar`.
- Owning repository: `jmanuelcorral/bond-app`
- Dependencies: `P1`.
- Affected contracts:
  - `DockerClient.createAndStartContainer` / `removeVolume`: montaje `bond-ws-<runId>:/workspace` (etiquetado con `bond-app=true` y `bond-app-run=<runId>`).
  - `Orchestrator.upgradeRunContainer`: detecta si el contenedor viejo usa `bond-ws-<runId>` para desmontarlo/pararlo antes de montar el volumen en el nuevo (manteniendo `tar` como fallback para runs antiguos).
  - Limpieza (`cancelRun`, teardown, `reconcile`): elimina `bond-ws-<runId>` al destruir el run.
- Acceptance criteria:
  - Dos runs simultáneos nunca comparten volumen (cada uno tiene su `bond-ws-<runId>`).
  - Al cancelar/limpiar un run, su volumen `bond-ws-<runId>` se elimina.
  - `upgradeRunContainer` sobre un run con `bond-ws-<runId>` conserva `/workspace` sin copia `tar`.
- Actions:
  - [x] Crear, etiquetar y limpiar el volumen `bond-ws-<runId>` en `docker-client.ts` y `orchestrator.ts`.
  - [x] Adaptar `upgradeRunContainer` para reutilizar el volumen exclusivo cuando exista.
  - [x] Añadir tests unitarios y de integración (aislamiento entre 2 runs + limpieza tras cancelación).
- Verification: `npm run typecheck && npm test` y test de integración en `tests/integration/`.
- Risks and recovery: evitar dejar el volumen bloqueado por el contenedor viejo al montarlo en el nuevo (parar el viejo antes de arrancar el nuevo cuando haya volumen exclusivo, guardando respaldo de rollback hasta validar arranque).

### P3: Detección de imagen desactualizada y acción en la UI

- Outcome: La UI detecta cuando un run vivo usa una imagen distinta a la actual (etiqueta `dev.bond-app.recipe` o ID de imagen) y ofrece **«Actualizar contenedor…»** en el menú `⋯` cuando el run está en `waiting` o `blocked`.
- Owning repository: `jmanuelcorral/bond-app`
- Dependencies: `P1`.
- Affected contracts:
  - API (`GET /runs`, `GET /runs/:id`): campo derivado o de estado `image_outdated?: boolean` (sin bloquear si Docker no responde).
  - Mods (`app/mods/bond-board/model.js`, `app/mods/bond-board/main.js`, `app/mods/bond-agents/`): aviso discreto y acción **«Actualizar contenedor…»** en `⋯` con confirmación.
- Acceptance criteria:
  - Un run con la receta actual no muestra aviso ni la acción innecesaria; uno con receta/imagen antigua sí.
  - La acción solo está habilitada en `waiting` o `blocked`.
  - `herdr-app check` y `npm run test:ui` pasan en verde.
- Actions:
  - [x] Exponer la comprobación de imagen desactualizada en el backend/API.
  - [x] Añadir estado, diálogo de confirmación y acción en `bond-board`.
  - [x] Añadir tests de UI (`tests/ui/`) y unitarios de API.
- Verification: `npm run typecheck && npm test && npm run test:ui`.
- Risks and recovery: la comprobación de imagen no debe bloquear la respuesta de `GET /runs` (usar caché o inspección ligera).

## Progress (local plans only)

| Phase | Implementation | Verification | Review | Evidence |
| --- | --- | --- | --- | --- |
| P1 | implemented | passed | accepted | `npm run typecheck`, `npm test` (639/639), `tests/integration/upgrade-container.test.ts` (1/1) sobre working tree (`f2e065a` + cambios locales) |
| P2 | implemented | passed | accepted | `npm run typecheck`, `npm test` (640/640), `tests/integration/upgrade-container.test.ts` (1/1) sobre working tree (`5b0a222` + cambios locales) |
| P3 | implemented | passed | accepted | `npm run typecheck`, `npm test` (641/641), `npm run test:ui` (147/147) y `app:install` sobre working tree (`e50d4ee` + cambios locales) |

## Next step

Todas las fases (`P1`–`P3`) están implementadas, verificadas y aceptadas. Puedes reiniciar el orquestador para probar la actualización en vivo o hacer `git push` cuando quieras publicar.
