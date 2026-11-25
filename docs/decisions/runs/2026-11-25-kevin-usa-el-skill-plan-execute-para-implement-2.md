---
agent: "kevin"
kind: "agy"
branch: "plan/instalador-p1"
base: "main@0b4f5d6"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T15:34:10Z"
finished_at: "2026-11-25T15:49:24Z"
status: "reported"
commits:
  - "98b0885 feat(installer): add bond-app doctor and HTTP bond-app pr channel"
  - "42fd6f9 fix(installer): use docker exec FIFO for bond-app pr and resolve runner image in doctor"
decisions:
  - "2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red"
---

## Request

**2026-11-25T15:34:10Z**

Usa el skill plan-execute para implementar SOLO la fase P1 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-instalador.md (léelo entero: decisiones D1-D8, Contexto verificado y riesgos). No edites el fichero del plan: informa del progreso en tu respuesta. Trabajas en este worktree de bond-app (rama plan/instalador-p1, base main). Primero: npm ci --ignore-scripts. P1 tiene dos partes. (A) 'bond-app doctor [--json]' en src/cli.ts (y un módulo de comprobaciones reutilizable, p. ej. src/core/doctor.ts, que luego usarán 'setup' y la API): Node (>=22.15.0, engines de package.json), Docker (CLI, daemon accesible sin sudo, espacio libre para la imagen ~4 GB), herdr-app y hc frente a MIN_HERDR_APP_VERSION/MIN_HC_VERSION de src/runner/hc-client.ts, bond CLI (versión frente a BOND_VERSION de runner/versions.env), gh (opcional), layout/mods/temas instalados y al día (reutiliza la lógica de scripts/app-install.ts --check), directorio de datos y token (permisos), orquestador vivo (status de la API en el puerto) e imagen runner presente con la receta al día (label dev.bond-app.recipe vs runnerRecipeHash()). Cada comprobación: id, estado ok|warn|fail, detalle y arreglo exacto por plataforma (linux/macos/windows; process.platform inyectable para probar). Código de salida != 0 si falla algo imprescindible. Las comprobaciones que ejecutan programas se inyectan para las pruebas. Confirma además cómo se instalan oficialmente herdr-app y hc: los manifiestos están en https://releases.herdr.dev/app/latest.json y https://releases.herdr.dev/core/<versión>/manifest.json (targets por plataforma con url y sha256; herdr.dev/install.sh solo instala 'herdr'); documenta en el README el formato real (url, sha256, nombre del binario, dónde se instala) — solo lectura de esos JSON públicos, sin instalar nada. (B) Canal 'bond-app pr' por HTTP (D6): hoy cada run abre un servidor HTTP sobre un socket Unix en os.tmpdir()/bond-app-sock-<runId> montado en el contenedor (src/core/orchestrator.ts, runServers ~:291 y ~:3388; busca también el cliente 'bond-app pr' que corre dentro del contenedor y cómo se monta). Sustitúyelo por HTTP hacia el orquestador desde el contenedor con un token propio del run: el contenedor llega al anfitrión por host.docker.internal (añade --add-host host.docker.internal:host-gateway al crear el contenedor en src/runner/docker-client.ts); el token por run se genera en el orquestador, se escribe en el contenedor por stdin (0600, como agent-env, nunca en argv/env de docker/imagen) y solo autoriza la operación de entrega de ESE run; el orquestador sigue escuchando solo en loopback (D13) — si el contenedor no puede llegar a 127.0.0.1 del host, añade un listener dedicado en la IP de la pasarela de la red del run o en 127.0.0.1 accesible vía host-gateway, y documenta el modelo de amenazas. Pruebas unitarias (fetch/docker/hc falsos) y, si es viable, integración con un run real (npm run test:integration: Docker, hc en sesión propia vía tests/helpers/hc-sandbox.ts; nunca contra el core, máquinas o ventana de herdr-app del usuario; nada de agentes reales de pago — usa BOND_APP_AGENT_COMMAND). Ninguna prueba debe dejar contenedores ni redes (usa clientes Docker falsos en las unitarias). Verifica con npm run typecheck && npm test. CHANGELOG.md bajo '## Sin publicar' y README. Commit en tu rama con mensaje en inglés (Conventional Commits), trailers 'Agent: agy', 'Decision: 2026-11-25-instalador-de-bond-app-bond-app-setup-idempotente-con-entrada-por-npx' y 'Decision: 2026-11-25-el-canal-bond-app-pr-pasa-de-socket-unix-a-http-local-con-token-por-run', sin push. Responde con un resumen: ficheros, pruebas, resultados y lo que confirmaste de herdr-app/hc.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

---

**2026-11-25T15:43:39Z**

Revisión de tu commit 98b0885 (P1). Dos cambios, en un commit nuevo en tu rama (sin reescribir el anterior), mismas reglas que antes. (1) El canal HTTP de bond-app pr NO funciona en Linux: probado en esta máquina (CachyOS con ufw activo), un contenedor en una red de run no llega al anfitrión ni por la IP de la pasarela de su red ni por host.docker.internal (curl: Connection timed out; además host.docker.internal resuelve a 172.17.0.1 de docker0, no a la pasarela de la red del run). Abrir el cortafuegos exige sudo y el instalador no usa sudo. Nueva decisión (propuesta, sustituye a D6): 2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red. Implementa: el orquestador mantiene por cada run vivo un docker exec de larga duración (como root) que crea y lee un FIFO /var/run/bond-app/pr.fifo (mkfifo, propietario runner, 0600) en bucle; bond-app pr (el script del contenedor) escribe una línea con el token del run (de /var/run/bond-app/pr.env, 0600, escrito por stdin como ahora, ya sin URL) y un id de petición, y espera hasta 600 s el fichero de resultado /var/run/bond-app/pr-<id>.json; el orquestador, al leer la línea, valida el token en tiempo constante, llama a deliverRun(runId) y escribe el JSON de resultado por docker exec (stdin, 0600, runner). Al reiniciar el orquestador, se restablece para los runs vivos (donde hoy reconcilia los servidores); al terminar el run, se cierra. Quita el servidor HTTP, el --add-host y la lógica de pasarela. Prueba unitaria con un DockerClient falso que simule el exec de larga duración, y si puedes, integración real con un contenedor (BOND_APP_AGENT_COMMAND, hc en sesión propia; nunca contra el core, máquinas o ventana del usuario; sin contenedores ni redes que sobrevivan a la prueba). (2) doctor comprueba la imagen 'bond-app-runner:p5' (el defecto) en vez de la que usa el orquestador: lee la imagen de la configuración real (RUNNER_IMAGE del entorno / loadConfig y, si el orquestador está vivo, lo que diga su API /setup o el estado de la imagen), y admite --image. Actualiza README y CHANGELOG (ya no es HTTP). Commit con 'Agent: agy' y 'Decision: 2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red', sin push. Responde con un resumen.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Aplicados los dos cambios de la revisión en el commit `42fd6f9` sobre la rama `plan/instalador-p1` (sin reescribir `98b0885` y sin push).

### Resumen de cambios

1. **Canal `bond-app pr` por `docker exec` + FIFO sin red:**
   - Registrada la decisión propuesta en [2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/docs/decisions/2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red.md).
   - [docker-client.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/src/runner/docker-client.ts): eliminado `--add-host host.docker.internal:host-gateway` de `buildRunArgs` y añadido `execStream(containerName, command, user?)` para procesos `docker exec` de larga duración.
   - [orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/src/core/orchestrator.ts#L3388-L3505): sustituido el servidor HTTP y la lógica de pasarela por `ensureRunPrWatcher(runId, containerName)`, que inyecta por `stdin` `/var/run/bond-app/pr.env` (`0600`, `runner`, solo `BOND_APP_PR_TOKEN`), lanza un `docker exec` como `root` leyendo `/var/run/bond-app/pr.fifo` (`mkfifo -m 0600`, propietario `runner`), valida `<token> <reqId>` con `timingSafeEqual`, ejecuta `deliverRun(runId)` y escribe el resultado atómicamente en `/var/run/bond-app/pr-<id>.json` (`0600`, `runner`) por `stdin`. Se restablece en `reconcile` para runs vivos y se cierra en `teardownRunResources` y `stop()`.
   - [p7.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/tests/unit/p7.test.ts) y [docker-client.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/tests/unit/docker-client.test.ts): pruebas unitarias con `P7Docker` simulando `execStream` (rechazo de token inválido, entrega con token válido, permisos y cierre en teardown).
   - [pr-fifo.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/tests/integration/pr-fifo.test.ts): nueva prueba de integración real con Docker y `hc` en sesión aislada (`tests/helpers/hc-sandbox.ts`, `BOND_APP_AGENT_COMMAND=["bash"]`), ejecutando `bond-app pr` como `runner` dentro del contenedor y limpiando contenedor, red y máquina `hc`.

2. **Resolución de la imagen runner en `doctor`:**
   - [doctor.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/src/core/doctor.ts) y [cli.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/src/cli.ts#L480-L485): `doctor` usa `--image` si se pasa explícitamente; si no, consulta `GET /api/v1/setup` cuando el orquestador está vivo (con el token de `BOND_APP_AUTH_TOKEN` o `<dataDir>/token`) para leer el estado real de la imagen que usa el orquestador, y si está parado usa `RUNNER_IMAGE` (o `bond-app-runner:p5` por defecto).
   - [doctor.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/tests/unit/doctor.test.ts): añadidas pruebas para la lectura desde `/api/v1/setup` y la prioridad de `--image`.

3. **Documentación:** actualizados [README.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/README.md#L447-L453) y [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-instalador-p1/CHANGELOG.md#L7-L10).

### Verificación

- `npm run typecheck`: ok (`tsc --noEmit`).
- `npm test`: **472/472** pruebas unitarias pasando (112 suites).
- `node --test tests/integration/pr-fifo.test.ts`: **1/1** pasando con Docker real y limpieza completa (sin contenedores ni redes huérfanas).
- `node bin/bond-app.js doctor`: `8 ok, 2 warn, 0 fail` (exit `0`).
