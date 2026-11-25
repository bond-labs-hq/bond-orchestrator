---
agent: "stuart"
kind: "agy"
branch: "plan/instalador-p2"
base: "main@b08b44a"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T15:50:25Z"
finished_at: "2026-11-25T15:58:41Z"
status: "reported"
commits:
  - "cc3a614 feat(cli): add idempotent bond-app setup installer (P2)"
decisions: []
---

## Request

**2026-11-25T15:50:25Z**

Usa el skill plan-execute para implementar SOLO la fase P2 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md (léelo entero: decisiones D1-D5 y D7; el canal bond-app pr ya va por docker exec/FIFO y doctor existe, P1 integrada en main). No edites el fichero del plan: informa en tu respuesta. Worktree de bond-app, rama plan/instalador-p2, base main. Primero: npm ci --ignore-scripts. Objetivo: 'bond-app setup [--yes] [--no-launcher] [--dry-run]' en src/cli.ts (lógica en src/core/setup-install.ts o similar, reutilizando las comprobaciones de src/core/doctor.ts) que recorre pasos con ✓/✗ y su arreglo: (1) requisitos: si falta Node >=22.15 o Docker usable sin sudo, para con el comando exacto por plataforma (D2: nunca sudo, nunca tocar grupos); (2) herdr-app y hc: si faltan o están por debajo del mínimo, descarga del manifiesto oficial (formato documentado en el README, 'Instalación oficial de herdr-app y hc': https://releases.herdr.dev/app/latest.json y https://releases.herdr.dev/core/latest.json, targets con url+sha256; tar.gz o zip en windows) verificando el sha256 ANTES de extraer, e instala como está en esta máquina: herdr-app extraído en ~/.local/share/herdr-app/ con enlace ~/.local/bin/herdr-app; herdr-core en ~/.local/bin/herdr-core con enlace hc -> herdr-core; avisa si ~/.local/bin no está en el PATH. Si el sha256 no coincide, aborta ese paso sin tocar lo instalado. No sustituyas una versión igual o superior. (3) bond CLI y bond-app globales por npm con --@jmanuelcorral:registry=https://registry.npmjs.org/ (solo si faltan o están por debajo; bond al menos BOND_VERSION de runner/versions.env); (4) layout, mods y temas (lo de 'bond-app install', reutiliza scripts/app-install.ts) y pregunta por el lanzador (o --no-launcher/--yes); (5) ~/.bond-app y token (loadConfig ya los crea 0700/0600); (6) imagen: solo comprueba y dice que se construye en el asistente (D5), no la construye; (7) abre herdr-app con el layout bond (lo de 'bond-app open') sin tocar más la ventana; (8) escribe ~/.bond-app/setup.json {version, at, herdr_app, hc, bond, platform}. Idempotente: repetirlo no cambia nada. Primer arranque: 'bond-app' sin argumentos (y 'bond-app start' interactivo en TTY) sin setup.json propone ejecutar setup (no lo ejecuta sin confirmación; en no-TTY solo avisa). La entrada 'npx -y @jmanuelcorral/bond-app@latest setup' debe funcionar (bin + subcomando). TODO inyectable para pruebas (fetch, exec de procesos, sistema de ficheros raíz/HOME, plataforma, TTY): pruebas unitarias con HOME temporal y fetch falso (manifiesto con sha256 bueno y malo, tar.gz de prueba generado en la prueba), sin red real y SIN tocar ~/.local, ~/.config/herdr-app ni ~/.bond-app del usuario, ni su herdr-app, hc core ni máquinas. Nada de sudo. Verifica con npm run typecheck && npm test. README (instalación de una línea con npx y qué hace setup) y CHANGELOG bajo '## Sin publicar'. Commit en tu rama, mensaje en inglés (Conventional Commits), trailers 'Agent: agy', 'Decision: 2026-11-25-instalador-de-bond-app-bond-app-setup-idempotente-con-entrada-por-npx', 'Decision: 2026-11-25-herdr-app-y-hc-desde-sus-canales-oficiales-con-sha256-verificado' y 'Decision: 2026-11-25-el-instalador-no-instala-node-ni-docker-comprueba-y-guia', sin push. No crees ficheros en docs/decisions/ (las decisiones del plan viven en bond-hub). Responde con un resumen.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la **fase P2** del plan [2026-11-25-bond-app-instalador.md](file:///home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md) en la rama `plan/instalador-p2` (sin editar el fichero del plan ni crear ficheros en `docs/decisions/`).

### Cambios realizados

- **[src/core/setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/src/core/setup-install.ts)**:
  - `runSetup` recorre los 8 pasos con `✓`/`✗`/`!` de forma idempotente y con todas las dependencias inyectables (`SetupDeps`: `fetch`, `runCommand`, `homeDir`, `dataDir`, `herdrAppHome`, `xdgDataHome`, `platform`, `arch`, `nodeVersion`, `pathEnv`, `isTTY`, `prompt`, `openHerdrApp`, `installApp`, `doctorDeps`, `now`):
    1. **Requisitos** (reutilizando `runDoctor` de [doctor.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/src/core/doctor.ts)): si falta Node `>=22.15.0` o Docker usable sin `sudo`, para mostrando el arreglo exacto por plataforma (nunca usa `sudo` ni toca grupos).
    2. **`herdr-app` y `hc`**: solo si faltan o están por debajo del mínimo (`MIN_HERDR_APP_VERSION` / `MIN_HC_VERSION`), consulta `https://releases.herdr.dev/app/latest.json` y `https://releases.herdr.dev/core/latest.json`, verifica el `sha256` **antes** de extraer (abortando sin tocar lo instalado si no coincide), extrae `herdr-app` en `~/.local/share/herdr-app/` con enlace `~/.local/bin/herdr-app` y `herdr-core` en `~/.local/bin/herdr-core` con enlace `hc -> herdr-core`; avisa si `~/.local/bin` no está en `PATH`. No sustituye versiones iguales o superiores.
    3. **`bond` CLI y `bond-app` globales**: instala vía `npm install -g ... --@jmanuelcorral:registry=https://registry.npmjs.org/` solo si faltan o están por debajo (`BOND_VERSION` de [runner/versions.env](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/runner/versions.env) y `VERSION` de [package.json](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/package.json)).
    4. **Layout, mods y temas**: reutiliza `install` de [scripts/app-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/scripts/app-install.ts) y pregunta por el lanzador en TTY (o `--yes` / `--no-launcher`).
    5. **Datos y token**: prepara `~/.bond-app` (`0700`) y `token` (`0600`) mediante `loadConfig` de [src/config.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/src/config.ts).
    6. **Imagen runner**: solo comprueba e informa que se construye en el asistente (D5), sin ejecutar `docker build`.
    7. **Ventana**: abre `herdr-app` con el layout `bond` (`openHerdrApp`) sin tocar más la ventana.
    8. **`setup.json`**: escribe `~/.bond-app/setup.json` con `{ version, at, herdr_app, hc, bond, platform }` (sin reescribirlo si no hay cambios).
  - `maybeHandleFirstRun` y `warnFirstRunIfNeeded`: en ausencia de `setup.json`, proponen ejecutar `setup` en TTY (sin ejecutarlo sin confirmación) y solo avisan en no-TTY.
- **[src/cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/src/cli.ts)**:
  - Subcomando `bond-app setup [--yes|-y] [--no-launcher] [--dry-run] [--port] [--host] [--data-dir] [--home] [--image]` (compatible con `npx -y @jmanuelcorral/bond-app@latest setup` vía `bin/bond-app.js`).
  - Aviso/propuesta de primer arranque en `bond-app` sin argumentos y en `bond-app start` interactivo en TTY.
- **[tests/unit/setup-install.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/tests/unit/setup-install.test.ts)**:
  - 6 pruebas unitarias con `HOME` temporal, `tar.gz` generados en la prueba y `fetch` falso (sha256 válido e inválido, parada temprana sin Node/Docker, idempotencia, `--dry-run`, primer arranque TTY/no-TTY y entrada `bin/bond-app.js setup --help`), sin red real ni tocar el entorno del usuario.
- **[README.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/README.md)** y **[CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p2/CHANGELOG.md)**:
  - Documentada la instalación en una línea con `npx -y @jmanuelcorral/bond-app@latest setup`, los pasos de `setup` y la entrada bajo `## Sin publicar`.

### Verificación y commit

- `npm run typecheck && npm test`: **478/478** pruebas unitarias pasando (0 fallos, 0 omitidas).
- Commit en `plan/instalador-p2` (`cc3a614`): `feat(cli): add idempotent bond-app setup installer (P2)` con los trailers `Agent: agy` y las tres decisiones (`2026-11-25-instalador-de-bond-app-bond-app-setup-idempotente-con-entrada-por-npx`, `2026-11-25-herdr-app-y-hc-desde-sus-canales-oficiales-con-sha256-verificado`, `2026-11-25-el-instalador-no-instala-node-ni-docker-comprueba-y-guia`), sin push.

### Siguiente paso recomendado

Revisar el commit `cc3a614` en `plan/instalador-p2` (y, si se desea validar el criterio en contenedores limpios de Debian/Arch con Docker, ejecutar esa verificación antes de integrar en `main`).
