---
agent: "dave"
kind: "agy"
branch: "plan/instalador-p5"
base: "main@ab94bed"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T15:59:54Z"
finished_at: "2026-11-25T16:13:53Z"
status: "reported"
commits:
  - "76e8362 feat(windows): add native Windows support for installer, paths, ACLs, launcher and CI"
decisions: []
---

## Request

**2026-11-25T15:59:54Z**

Usa el skill plan-execute para implementar SOLO la fase P5 (Windows) del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md (léelo entero; decisiones D6b y D7). No edites el fichero del plan: informa en tu respuesta. Primero: npm ci --ignore-scripts. P1 (doctor, canal bond-app pr por docker exec/FIFO) y P2 (bond-app setup en src/core/setup-install.ts) ya están en main; reutiliza sus módulos y su estilo de inyección de dependencias. Pruebas con HOME/XDG temporales y procesos falsos: NUNCA toques el ~/.config, ~/.local, ~/.bond-app, systemd/launchd reales del usuario, ni su herdr-app, hc core o máquinas; nada de sudo; ninguna prueba deja contenedores ni redes. No crees ficheros en docs/decisions/ (las decisiones del plan viven en bond-hub). Verifica con npm run typecheck && npm test. README y CHANGELOG bajo '## Sin publicar'. Commit en tu rama, mensaje en inglés (Conventional Commits), trailer 'Agent: agy' y los 'Decision:' que te indico, sin push. Responde con un resumen: ficheros, pruebas y resultados. Otra rama (plan/instalador-p3) hace en paralelo el servicio systemd/launchd de P3 en src/core/service.ts: NO crees ese fichero; para la tarea programada de Windows crea src/core/service-windows.ts con funciones puras/inyectables (schtasks /Create /SC ONLOGON /TN bond-app ... con node y la ruta absoluta de bin/bond-app.js, /Delete, /Query) que P3 enchufará; no toques el cableado de 'bond-app service'. Objetivo P5: (1) rutas por plataforma: carpeta de herdr-app en Windows (confirma la real: busca en el binario o la documentación de herdr-app la ruta de config en Windows, p. ej. %APPDATA%\herdr-app o %USERPROFILE%\.config\herdr-app; si no se puede confirmar, usa HERDR_APP_HOME y deja la duda documentada), datos en %USERPROFILE%\.bond-app; centraliza en un módulo src/core/paths.ts usado por src/cli.ts, scripts/app-install.ts, doctor y setup-install. (2) permisos: en Windows chmod no protege; para el token, la base de datos y el log aplica ACL de solo el usuario con icacls (/inheritance:r /grant:r "%USERNAME%:F") vía un runner inyectable, y doctor lo comprueba; en Linux/macOS sigue 0600/0700. (3) lanzador: acceso directo .lnk en el menú Inicio (%APPDATA%\Microsoft\Windows\Start Menu\Programs\bond.lnk, creado con PowerShell WScript.Shell) en vez del .desktop. (4) setup-install en Windows: herdr-core es .zip (Expand-Archive ya está), binarios con .exe, sin symlinks (copia herdr-core.exe y crea hc.exe como copia o un hc.cmd), destino %LOCALAPPDATA%\Programs\bond o el que use el instalador oficial; doctor y setup con arreglos de Windows (Docker Desktop con WSL2). (5) CI: añade un job windows-latest (typecheck + npm test) al workflow de CI existente en .github/workflows (créalo si no hay uno de CI; no toques release.yml) y marca con skip en Windows las pruebas que dependen de sh/Docker reales. Todo inyectable por plataforma para probar en Linux. Trailers: 'Decision: 2026-11-25-plataformas-del-instalador-linux-macos-apple-silicon-y-windows' y 'Decision: 2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red'.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la fase **P5 (Windows)** del plan [2026-11-25-bond-app-instalador.md](file:///home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md) en la rama `plan/instalador-p5` (commit `76e8362`, sin push), dejando intactos el fichero del plan, `src/core/service.ts`, `docs/decisions/` y `release.yml`.

### Cambios realizados

1. **Rutas por plataforma** — [paths.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/paths.ts)
   - Centraliza `defaultDataDir` (`%USERPROFILE%\.bond-app` en Windows, `~/.bond-app` en POSIX, con `BOND_APP_DATA_DIR`), `defaultHerdrAppHome`, `defaultLocalBinDir` (`%LOCALAPPDATA%\Programs\bond`), `defaultHerdrAppInstallDir` (`%LOCALAPPDATA%\Programs\bond\herdr-app`), `defaultLauncherDataHome` (`%APPDATA%` en Windows) y `windowsStartMenuShortcutPath`.
   - Consumido por [cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/cli.ts), [config.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/config.ts), [app-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/scripts/app-install.ts), [doctor.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/doctor.ts) y [setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/setup-install.ts).
   - **Nota sobre `herdr-app` en Windows:** el binario local `/home/jose/.local/bin/herdr-app` solo documenta `~/.config/herdr-app (HERDR_APP_HOME picks another)`. Al no disponer del binario de Windows para confirmarlo, se usa `%APPDATA%\herdr-app` por defecto con `HERDR_APP_HOME` como override y queda documentado en `paths.ts` y `README.md`.

2. **Permisos con `icacls` en Windows** — [permissions.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/permissions.ts)
   - `restrictPath` / `restrictPathSync` aplican `0600`/`0700` en Linux/macOS e `icacls <ruta> /inheritance:r /grant:r "<usuario>:F"` en Windows mediante runner inyectable; integrado en [config.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/config.ts), [database.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/db/database.ts), [agy-login.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/agy-login.ts), [cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/cli.ts) (`orchestrator.log`) y [setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/setup-install.ts) (`setup.json`).
   - [doctor.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/doctor.ts) comprueba la salida de `icacls` (`checkIcaclsOutput`) en Windows y propone el comando `icacls` exacto si hay permisos abiertos.

3. **Lanzador `.lnk` en Windows** — [app-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/scripts/app-install.ts)
   - En `win32`, `--launcher` genera `bond-launch.cmd` y crea `%APPDATA%\Microsoft\Windows\Start Menu\Programs\bond.lnk` vía PowerShell `WScript.Shell`; `--remove-launcher` elimina únicamente lo registrado en `.installed`.

4. **`setup-install` y `doctor` en Windows** — [setup-install.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/setup-install.ts) y [doctor.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/doctor.ts)
   - Descarga `.zip`, extrae con `Expand-Archive`, instala `herdr-app.exe`, `herdr-core.exe` y `hc.exe` (copia sin symlinks) en `%LOCALAPPDATA%\Programs\bond`, soporta `.cmd` en `defaultRunCommand` para `npm`/`bond`/`bond-app` en Windows y mantiene los arreglos de Docker Desktop con WSL2.

5. **Tarea programada de Windows (sin cablear `service.ts`)** — [service-windows.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/src/core/service-windows.ts)
   - Funciones puras e inyectables (`buildTaskCommand`, `buildCreateArgs`, `buildDeleteArgs`, `buildQueryArgs`, `buildRunArgs`, `buildEndArgs`, `parseSchtasksQuery`, `installWindowsTask`, `uninstallWindowsTask`, `queryWindowsTask`, `startWindowsTask`, `stopWindowsTask`) con `schtasks /Create /SC ONLOGON /TN bond-app` apuntando a `node` y la ruta absoluta de `bin/bond-app.js`.

6. **CI, tests y documentación**
   - Nuevo workflow [ci.yml](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/.github/workflows/ci.yml) con matriz `ubuntu-latest` y `windows-latest` (`npm run typecheck` y `npm test`).
   - Nuevos tests unitarios en [windows-platform.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/tests/unit/windows-platform.test.ts) y guardas `{ skip: process.platform === 'win32' }` / `if (process.platform !== 'win32')` en tests dependientes de `sh`/`bash`/permisos POSIX/symlinks (`agent-env.test.ts`, `agy-login.test.ts`, `image-builder.test.ts`, `p2-debt.test.ts`, `p3-debt.test.ts`, `pr-delivery.test.ts`, `runner-setup.test.ts`, `setup-install.test.ts`).
   - Actualizados [README.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/README.md) y [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p5/CHANGELOG.md) (bajo `## Sin publicar`).

### Verificación

- `npm ci --ignore-scripts`: ejecutado al inicio (`added 3 packages`, exit 0).
- `npm run typecheck && npm test`: **486/486 tests unitarios en 120 suites pasados** (`0` fallos, `0` omitidos en Linux; exit 0).
- Pendiente de entorno Windows real: ejecución del job `windows-latest` en GitHub Actions, confirmación de la ruta de configuración por defecto del binario de `herdr-app` en Windows y prueba E2E manual en una máquina Windows con Docker Desktop (WSL2).

### Siguiente paso

Revisa el commit `76e8362` en `plan/instalador-p5` (y actualiza manualmente el seguimiento de P5 en `bond-hub` cuando proceda) antes de hacer push o abrir PR para validar el job `windows-latest` en CI.
