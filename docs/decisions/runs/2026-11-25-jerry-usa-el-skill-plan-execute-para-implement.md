---
agent: "jerry"
kind: "agy"
branch: "plan/instalador-p4"
base: "main@da9fbd2"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T16:14:38Z"
finished_at: "2026-11-25T16:24:16Z"
status: "reported"
commits:
  - "432a3a3 feat(installer): add update, uninstall, doctor API, and wizard Azure/Jira step"
decisions: []
---

## Request

**2026-11-25T16:14:38Z**

Usa el skill plan-execute para implementar SOLO la fase P4 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md (léelo entero; decisiones D1, D4, D5 y D8). No edites el fichero del plan: informa en tu respuesta. Worktree de bond-app, rama plan/instalador-p4, base main con P1, P2, P3 y P5 integradas: doctor (src/core/doctor.ts), setup (src/core/setup-install.ts), servicio (src/core/service.ts, con Windows vía src/core/service-windows.ts), rutas (src/core/paths.ts) y permisos (src/core/permissions.ts). Primero: npm ci --ignore-scripts. Objetivo P4: (1) 'bond-app update': actualiza bond-app y bond por npm (registro público, como setup), reinstala layout/mods/temas, reinicia el servicio si está instalado, y avisa si la imagen queda desactualizada (receta) sin reconstruirla; '--dry-run'. (2) 'bond-app uninstall [--purge] [--yes]': quita el servicio, los mods/layout/temas que instaló bond-app (nunca los ajenos; reutiliza la lógica de scripts/app-install.ts --remove/--remove-launcher) y el lanzador; ~/.bond-app solo con --purge y confirmación (o --yes); no desinstala herdr-app, hc ni bond (lo dice). (3) API GET /api/v1/doctor (src/server/app.ts, tras el token como el resto): el informe de doctor sin secretos (nunca el token ni rutas de credenciales sensibles más allá de lo que ya enseña). (4) Asistente de primer arranque (app/mods/bond-settings y bond-board; ver README «Asistente de configuración (W-P2)» y view: 'wizard'): añade un paso opcional y saltable «Azure DevOps y Jira» entre GitHub e Imagen, reutilizando los formularios de Ajustes de esas secciones (mismo guardado, PUT /settings/azure-devops y /settings/jira). (5) Ajustes → Avanzado: un bloque «Estado de la instalación» con el informe de GET /api/v1/doctor (estado ok/warn/fail por comprobación y su arreglo), con botón Actualizar. Sin colores fijos (tema/stateColor), textos en español. (6) README: instalación de una línea con npx, qué hacen setup/doctor/service/update/uninstall, Windows y macOS Apple Silicon; CHANGELOG bajo '## Sin publicar'. Pruebas: unitarias con HOME temporal y procesos/fetch falsos (NUNCA tocar ~/.config, ~/.local, ~/.bond-app, systemd/launchd reales, el herdr-app, hc core o máquinas del usuario; nada de sudo; ningún contenedor ni red que sobreviva), y de UI en tests/ui (spec de herdr-app check) para el paso del asistente y el bloque de Avanzado. Verifica con npm run typecheck && npm test && npm run test:ui. No crees ficheros en docs/decisions/. Commit en tu rama, mensaje en inglés (Conventional Commits), trailers 'Agent: agy', 'Decision: 2026-11-25-instalador-de-bond-app-bond-app-setup-idempotente-con-entrada-por-npx' y 'Decision: 2026-11-25-el-asistente-de-la-app-anade-un-paso-opcional-de-azure-devops-y-jira', sin push. Responde con un resumen.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la fase **P4** del plan [2026-11-25-bond-app-instalador.md](file:///home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md) en el repositorio `jmanuelcorral/bond-app`, rama `plan/instalador-p4` (commit `432a3a3`, sin push; el fichero del plan no se ha editado).

### Cambios realizados

1. **`bond-app update` ([setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/src/core/setup-install.ts), [cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/src/cli.ts)):**
   - Actualiza `@jmanuelcorral/bond-app@latest` y `@jmanuelcorral/bond@latest` por `npm` con `--@jmanuelcorral:registry=https://registry.npmjs.org/`.
   - Reinstala layout, mods y temas en el home de `herdr-app`.
   - Reinicia el servicio de usuario si está soportado e instalado (`restartService`).
   - Comprueba la receta de la imagen runner mediante `runDoctor` y avisa si queda desactualizada sin reconstruirla (D5).
   - Soporta `--dry-run` (sin efectos secundarios), `--port`, `--host`, `--data-dir`, `--home` e `--image`.

2. **`bond-app uninstall [--purge] [--yes]` ([app-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/scripts/app-install.ts), [setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/src/core/setup-install.ts), [cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/src/cli.ts)):**
   - Añadidos `removeApp` y `--remove` en `scripts/app-install.ts`, que eliminan solo los mods (`bond-*` con marcador `.bond-app`), el layout `bond` y los temas cuya huella coincide con el marcador, conservando cualquier mod, layout o tema ajeno o editado.
   - Quita el servicio de usuario (`uninstallService`), la integración en `herdr-app` (`removeApp`) y el lanzador (`removeLauncher`).
   - Conserva `~/.bond-app` salvo con `--purge` y confirmación interactiva (o `--yes`; en modo no interactivo sin `--yes` rechaza borrarlo).
   - Informa explícitamente de que `herdr-app`, `hc` y `bond` no se desinstalan.

3. **API `GET /api/v1/doctor` ([app.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/src/server/app.ts)):**
   - Protegida tras la autenticación Bearer (401 sin token).
   - Devuelve el `DoctorReport` de `runDoctor` reutilizando `orchestrator.getSetupState()` y sin exponer el token ni secretos.

4. **Asistente de primer arranque y Ajustes → Avanzado ([bond-settings/main.js](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/app/mods/bond-settings/main.js)):**
   - El asistente (`view: "wizard"`) pasa de 3 a 4 pasos: **Agentes → GitHub → Azure DevOps y Jira → Imagen** (`WIZARD_STEPS`). El paso 3 (`integrationsWizardSection`) reutiliza `azureSection()` y `jiraSection()` con el mismo guardado (`PUT /settings/azure-devops` y `PUT /settings/jira`) y botones **Saltar** y **Siguiente**.
   - Ajustes → **Avanzado** añade el bloque **Estado de la instalación** (`doctorBlock`) con el resumen por plataforma, el estado `ok`/`warn`/`fail` de cada comprobación (colores vía `theme()` / `this.tone()` / `stateColor`), su solución y el botón **Actualizar** (`GET /api/v1/doctor`).

5. **Documentación y pruebas:**
   - Actualizados [README.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/README.md) (instalación de una línea con `npx`, Linux/macOS Apple Silicon/Windows, `update`, `uninstall`, asistente de 4 pasos y bloque en Avanzado) y [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/CHANGELOG.md) bajo `## Sin publicar`.
   - Añadidas pruebas unitarias en [setup-install.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/tests/unit/setup-install.test.ts) y [api.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/tests/unit/api.test.ts) (con `HOME` temporal y comandos simulados), y pruebas de UI en [mods.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p4/tests/ui/mods.test.ts) (`herdr-app check`).

### Verificación

| Comprobación | Resultado | Evidencia |
| --- | --- | --- |
| `npm run typecheck` | Pass | `tsc --noEmit` sin errores tras la última edición |
| `npm test` | Pass | Todas las pruebas unitarias (`tests/unit/**/*.test.ts`) en verde |
| `npm run test:ui` | Pass | `111/111` pruebas de UI (`tests/ui/**/*.test.ts`) en verde con `herdr-app check` |

### Siguiente paso

Revisar el commit `432a3a3` en `plan/instalador-p4` y los criterios de P4 en el plan antes de integrar o avanzar a la siguiente fase.
