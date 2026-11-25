---
agent: "bob"
kind: "agy"
branch: "plan/instalador-p3"
base: "main@ab94bed"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T15:59:53Z"
finished_at: "2026-11-25T16:13:53Z"
status: "reported"
commits:
  - "ae5be12 feat(service): add user service management for orchestrator (P3)"
decisions: []
---

## Request

**2026-11-25T15:59:53Z**

Usa el skill plan-execute para implementar SOLO la fase P3 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md (léelo entero; decisión D4). No edites el fichero del plan: informa en tu respuesta. Primero: npm ci --ignore-scripts. P1 (doctor, canal bond-app pr por docker exec/FIFO) y P2 (bond-app setup en src/core/setup-install.ts) ya están en main; reutiliza sus módulos y su estilo de inyección de dependencias. Pruebas con HOME/XDG temporales y procesos falsos: NUNCA toques el ~/.config, ~/.local, ~/.bond-app, systemd/launchd reales del usuario, ni su herdr-app, hc core o máquinas; nada de sudo; ninguna prueba deja contenedores ni redes. No crees ficheros en docs/decisions/ (las decisiones del plan viven en bond-hub). Verifica con npm run typecheck && npm test. README y CHANGELOG bajo '## Sin publicar'. Commit en tu rama, mensaje en inglés (Conventional Commits), trailer 'Agent: agy' y los 'Decision:' que te indico, sin push. Responde con un resumen: ficheros, pruebas y resultados. Objetivo P3: el orquestador como servicio de usuario. 'bond-app service status|install|start|stop|restart|uninstall' en src/cli.ts (lógica en src/core/service.ts): Linux con systemd --user (unidad ~/.config/systemd/user/bond-app.service con ExecStart=<node> <ruta absoluta de bin/bond-app.js> start --port <p> --data-dir <dir>, Restart=on-failure, WantedBy=default.target; systemctl --user daemon-reload/enable --now; si no hay systemd de usuario, dilo y queda en primer plano), macOS con launchd (~/Library/LaunchAgents/dev.bond-app.orchestrator.plist, RunAtLoad, KeepAlive, logs en ~/.bond-app; launchctl bootstrap/bootout gui/<uid>). Windows lo hace P5: aquí devuelve 'no soportado aún' limpio. RUNNER_IMAGE y BOND_APP_DATA_DIR del entorno al instalar se guardan en la unidad (Environment=). 'bond-app setup' (P2) ofrece instalar el servicio (por defecto sí con --yes; --no-service lo evita) en lugar de abrir el orquestador en primer plano, y espera a que la API responda antes de abrir herdr-app. 'bond-app start' a mano detecta el puerto ocupado por el servicio y lo dice con el comando para pararlo. doctor (src/core/doctor.ts) informa del servicio (instalado/activo). Pruebas: ficheros generados (contenido exacto) y comandos que se ejecutarían, con un runner de procesos falso. Además, una prueba real opcional en esta máquina SOLO si usas un nombre de unidad y un directorio de datos de prueba distintos (bond-app-test-<n>.service, puerto libre, data-dir temporal) y lo desinstalas al acabar. Trailers: 'Decision: 2026-11-25-el-orquestador-corre-como-servicio-de-usuario-por-defecto'.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la **fase P3** del plan [`2026-11-25-bond-app-instalador.md`](file:///home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md) (solo lectura del fichero del plan, sin editarlo) en la rama `plan/instalador-p3` (commit `ae5be12`, sin push).

### Cambios realizados

- **Servicio de usuario ([`src/core/service.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/src/core/service.ts)):**
  - `getServiceStatus`, `installService`, `startService`, `stopService`, `restartService`, `uninstallService` con inyección de dependencias (`ServiceDeps`).
  - **Linux (`systemd --user`):** genera `~/.config/systemd/user/bond-app.service` (respetando `XDG_CONFIG_HOME`) con `ExecStart=<node> <ruta absoluta de bin/bond-app.js> start --port <p> --data-dir <dir>`, `Restart=on-failure`, `WantedBy=default.target`, `Environment=BOND_APP_DATA_DIR=<dir>`, `Environment=RUNNER_IMAGE=<img >` (si está definido) y logs en `<dataDir>/orchestrator.log`; ejecuta `systemctl --user daemon-reload` y `enable --now`. Si `systemd --user` no está disponible, informa limpiamente sin escribir unidad ni fallar `setup`.
  - **macOS (`launchd`):** genera `~/Library/LaunchAgents/dev.bond-app.orchestrator.plist` con `RunAtLoad`, `KeepAlive`, `EnvironmentVariables` (`BOND_APP_DATA_DIR`, `RUNNER_IMAGE`) y logs en `<dataDir>/orchestrator.log`; ejecuta `launchctl bootstrap`/`bootout gui/<uid>` y `kickstart`/`print`.
  - **Windows (`win32`):** devuelve un mensaje limpio de no soportado aún (planificado para P5).
- **CLI ([`src/cli.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/src/cli.ts)):**
  - Nuevo subcomando `bond-app service status|install|start|stop|restart|uninstall` con `--port`, `--host`, `--data-dir`, `--image`, `--name`, `--json` y `--help`.
  - `bond-app start` detecta si el servicio de usuario ya ocupa el puerto e indica `bond-app service stop` (o si hay otro orquestador escuchando en ese puerto), devolviendo código `1`.
  - `bond-app setup` añade `--no-service`.
- **`setup` ([`src/core/setup-install.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/src/core/setup-install.ts)):**
  - Ofrece e instala el servicio de usuario (por defecto sí con `--yes`, evitado con `--no-service`, preguntando `[Y/n]` en TTY) y espera a que `GET /health` responda antes de abrir `herdr-app`. Si no hay `systemd --user` o la plataforma no lo soporta todavía, avisa con `!` y continúa dejando el modo en primer plano.
- **`doctor` ([`src/core/doctor.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/src/core/doctor.ts)):**
  - Añade la comprobación `service` (`User service`) informando si el servicio está instalado/activo o no instalado, con `fix` accionable.
- **Documentación ([`README.md`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/README.md), [`CHANGELOG.md`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/CHANGELOG.md)):**
  - Documentado `bond-app service`, `--no-service` en `setup`, aviso de puerto en `start` y entrada bajo `## Sin publicar` en `CHANGELOG.md`.

### Pruebas y resultados

- **Pruebas unitarias ([`tests/unit/service.test.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/tests/unit/service.test.ts), [`tests/unit/doctor.test.ts`](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p3/tests/unit/doctor.test.ts)):**
  - Con `HOME`/`XDG_CONFIG_HOME` temporales y runner de procesos falso: contenido exacto de la unidad systemd y del plist de launchd, comandos `systemctl --user` / `launchctl`, fallback sin `systemd --user`, mensaje limpio en Windows, detección de puerto ocupado en `bond-app start`, estado de servicio en `doctor`, flujo de `setup` (`--yes`, espera a `/health`, `--no-service`) y enrutado CLI.
  - `npm run typecheck && npm test`: **486/486 tests pasaron** (114 suites, 0 fallos, 0 omitidos).
- **Prueba real aislada en esta máquina (`systemd --user`):**
  - Unidad temporal `bond-app-test-924856.service` en puerto libre `46233` y directorio temporal `/tmp/bond-app-svc-real-A5O7M5`: `bond-app service install` arrancó el servicio, `/health` respondió `200`, `bond-app service status` reportó `installed and active`, y `bond-app service uninstall` + limpieza eliminaron la unidad y el directorio temporal.

### Siguiente paso recomendado

Revisar el commit `ae5be12` en `plan/instalador-p3` (y actualizar el progreso de P3 en el plan de `bond-hub` cuando se revise/integre) antes de pasar a **P4** (`update`, `uninstall`, asistente y documentación).
