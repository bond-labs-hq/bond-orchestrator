---
name: "2026-11-16-publicacion-npm-e-instalacion-conjunta"
description: "Publicación de bond-app en npm como @jmanuelcorral/bond-app, distribución integrada dentro de bond y modos app / tui"
created_at: "2026-11-16T10:00:13Z"
has_completed_all_phases: true
---

# Publicación de bond-app en npm, instalación integrada en bond y modos app / tui

## Source and revision

- Plan identifier: `bond-app-npm-distribution-tui`.
- Source: petición del usuario en conversación (2026-11-16).
- Reviewed revision: `bond-app` (`ff1fe04`), `bond` main (`f55e85e`).
- Reference repository and branch: hub `bond-hub`, repos `repos/bond-app` y `repos/bond`.
- Design baseline: `README.md`, `package.json` de ambos repos, `bond/cli/app.mts`, `bond/cli/wizard.mts`, `bond/cli/main.mts`, `bond/cli/messages.mts`.
- Approval: aprobado por el usuario el 2026-11-16 en conversación («aprobado»): contenido y destino `docs/plans/2026-11-16-publicacion-npm-e-instalacion-conjunta.md`.

## Goal

Publicar `bond-app` en npm como `@jmanuelcorral/bond-app` e integrarlo como dependencia directa dentro de `@jmanuelcorral/bond`, de forma que al instalar o actualizar `bond` se instale automáticamente todo el ecosistema. Asimismo, unificar los dos modos de trabajo en `bond` (`app` para la aplicación gráfica y `tui` para el puesto de trabajo en terminal), permitiendo elegir cuál arranca por defecto en `bond setup`.

## Scope and exclusions

Incluido:
- Configuración de `bond-app` para npm público: `@jmanuelcorral/bond-app`, `"private": false`, `publishConfig: { access: "public" }`.
- Integración de `@jmanuelcorral/bond-app` como dependencia en `bond/package.json` y exportación de su binario en `bin`.
- Adición del subcomando `bond tui` en `bond` (como nombre canónico / alias de `bond dev`, manteniendo retrocompatibilidad).
- Actualización de `bond setup` (wizard):
  - Renombrar las opciones a `app` (interfaz visual con orquestador y herdr-app) y `tui` (terminal / puesto en Herdr).
  - Eliminar la petición de rutas locales de instalación: `bond-app` viene incluido desde la instalación de `bond`.
- Sincronización en `bond update` para mantener ambos paquetes al día.

Excluido:
- Eliminar la compatibilidad con el subcomando histórico `bond dev` (se mantiene como alias transparente de `bond tui`).

## Verified context

- `bond-app` ya cuenta con `bin/bond-app.js` con hook de `stripTypeScriptTypes` listo para ejecutarse sin build previo desde `node_modules` en Node >= 22.15.
- En `bond`, el asistente `defaultCommandStep` en `wizard.mts` gestionaba la falta de `bond-app` solicitando una ruta local en disco. Al tenerlo como dependencia en npm, ese paso queda resuelto de fábrica.
- En `bond-hub`, los repos de sesión son `bond` y `bond-app`.

## Decisions, dependencies, and risks

- [2026-11-16-bond-app-se-publica-como-jmanuelcorral-bond-app-en-npm-y-se-distribuye-integrado-dentro-de-bond-con-modos-app-y-tui.md](file:///home/jose/.herdr/worktrees/bond-hub-0d40de1/repos-bond-app/chore-bond-1-15/docs/decisions/2026-11-16-bond-app-se-publica-como-jmanuelcorral-bond-app-en-npm-y-se-distribuye-integrado-dentro-de-bond-con-modos-app-y-tui.md): bond-app se publica en npm como `@jmanuelcorral/bond-app`, se distribuye como dependencia de `bond` exportando el binario `bond-app`, y en `bond` se unifican los modos `app` y `tui` configurables en `bond setup` (aceptada con «aprobado» del usuario, 2026-11-16).

## Phases

### P1: Empaquetado y configuración de publicación de `@jmanuelcorral/bond-app`

- Outcome: `@jmanuelcorral/bond-app` preparado para npm con binario funcional e instalación autónoma verificada.
- Owning repository: `repos/bond-app`.
- Dependencies: Ninguna.
- Affected contracts: `package.json` de `bond-app`.
- Repos: `bond-app`.
- Acceptance criteria:
  - `package.json` con `"name": "@jmanuelcorral/bond-app"`, sin `"private": true`, y con `"publishConfig": { "access": "public" }`.
  - Empaquetado con `npm pack` e instalación global en prefijo temporal verifica que `bond-app --version` y `bond-app --help` funcionan.
  - Documentación de publicación lista.
- Actions:
  - [x] Actualizar metadatos y configuración de publicación en `bond-app/package.json`.
  - [x] Verificar empaquetado y tests con `npm run typecheck && npm test && npm pack`.
- Verification: `npm run typecheck && npm test`.
- Risks and recovery: Requiere publicación en npm con token/credencial con permisos sobre el scope `@jmanuelcorral`.

### P2: Integración en `bond`, modo `tui` y simplificación del wizard

- Outcome: `bond` incluye `@jmanuelcorral/bond-app` como dependencia, añade el comando `bond tui` y ofrece en `bond setup` elegir entre `app` y `tui` sin pasos manuales.
- Owning repository: `repos/bond`.
- Dependencies: P1.
- Affected contracts: `bond/package.json`, `bond/cli/main.mts`, `bond/cli/wizard.mts`, `bond/cli/messages.mts`.
- Repos: `bond`.
- Acceptance criteria:
  - `bond/package.json` declara la dependencia de `@jmanuelcorral/bond-app` y expone `"bond-app"` en `"bin"`.
  - `bond tui` ejecuta el puesto de trabajo (equivalente a `bond dev`).
  - `bond setup` muestra las opciones `app` y `tui`, preselecciona `app` en nuevas instalaciones y ya no solicita rutas locales ni advierte de binario faltante.
  - `config.toml` almacena `default_command = "app"` o `default_command = "tui"`.
- Actions:
  - [x] Añadir dependencia `@jmanuelcorral/bond-app` y shim ejecutable de `bond-app` en `bond/package.json`.
  - [x] Añadir subcomando `bond tui` (y alias `bond dev`) en `cli/main.mts`.
  - [x] Actualizar `defaultCommandStep` en `cli/wizard.mts` y cadenas en `cli/messages.mts` para usar `app` vs `tui`.
  - [x] Adaptar pruebas unitarias en `bond/test/app.test.mts` y del wizard.
- Verification: `npm test` en `bond`.

### P3: Verificación end-to-end de instalación y actualización conjunta

- Outcome: Comprobación en entorno limpio de que `npm install -g @jmanuelcorral/bond` instala ambos comandos, permite alternar entre `app` y `tui`, y se actualizan conjuntamente.
- Owning repository: `repos/bond-app`.
- Dependencies: P1, P2.
- Affected contracts: Flujo de instalación global y primer arranque.
- Repos: `bond, bond-app`.
- Acceptance criteria:
  - Una instalación limpia global con npm expone tanto `bond` como `bond-app`.
  - `bond` ejecuta el modo configurado (`app` o `tui`).
  - `bond app` levanta herdr-app y el orquestador correctamente.
- Actions:
  - [x] Test de integración de empaquetado conjunto en prefijo temporal limpio.
  - [x] Actualizar README de `bond` y `bond-app`.
- Verification: Script de verificación de instalación cruzada en sandbox.

## Progress

| Phase | Implementation | Verification | Review | Evidence |
| --- | --- | --- | --- | --- |
| P1 | implemented | passed | accepted | `package.json` con `@jmanuelcorral/bond-app`, publicado en npm como `@jmanuelcorral/bond-app@0.1.1` (`latest`), 156 unit tests y 47 UI tests pasados |
| P2 | implemented | passed | accepted | `bond/package.json` con dependencia y binario `bond-app`, `bond tui` implementado, wizard actualizado a `app` vs `tui`, 781 tests de `bond` pasados |
| P3 | implemented | passed | accepted | Instalación en prefijo temporal de tarball `@jmanuelcorral/bond@1.15.0` descargando `@jmanuelcorral/bond-app@0.1.1`: `bond --version`, `bond-app --version`, `bond tui --help` y `bond app --help` verificados |

## Next step

Todas las fases han sido completadas y verificadas. Listo para revisión y entrega.
