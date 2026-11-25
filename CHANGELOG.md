# Changelog

## Sin publicar

### Novedades

- **Ciclo de actualización, desinstalación, diagnóstico en Ajustes y paso de Azure/Jira en el asistente (instalador P4, `2026-11-25-instalador-de-bond-app-bond-app-setup-idempotente-con-entrada-por-npx`, `2026-11-25-el-asistente-de-la-app-anade-un-paso-opcional-de-azure-devops-y-jira`):**
  - `bond-app update [--dry-run]`: actualiza `@jmanuelcorral/bond-app` y `@jmanuelcorral/bond` por npm con el registro público, reinstala layout/mods/temas, reinicia el servicio de usuario si está instalado y avisa si la imagen runner queda desactualizada sin reconstruirla.
  - `bond-app uninstall [--purge] [--yes]`: quita el servicio, el layout/mods/temas instalados por `bond-app` (`removeApp` en `scripts/app-install.ts --remove`, sin tocar los ajenos) y el lanzador; conserva `~/.bond-app` salvo `--purge` con confirmación (o `--yes`), y avisa de que no desinstala `herdr-app`, `hc` ni `bond`.
  - API `GET /api/v1/doctor` (tras autenticación Bearer): devuelve el informe de `doctor` sin exponer secretos.
  - Asistente de primer arranque (`bond-settings`, `view: "wizard"`): añade el paso opcional y saltable **Azure DevOps y Jira** entre GitHub e Imagen reutilizando los formularios de Ajustes (`PUT /settings/azure-devops` y `/settings/jira`).
  - Ajustes → **Avanzado**: bloque **Estado de la instalación** con el informe de `GET /api/v1/doctor` (`ok`/`warn`/`fail`, detalle y solución) y botón **Actualizar**.
  - README actualizado con la instalación en una línea (`npx`), `update`/`uninstall`, Windows y macOS Apple Silicon.

- **Orquestador como servicio de usuario (`bond-app service`, instalador P3, `2026-11-25-el-orquestador-corre-como-servicio-de-usuario-por-defecto`):** nuevo subcomando `bond-app service status|install|start|stop|restart|uninstall` (`src/core/service.ts`): en Linux genera `~/.config/systemd/user/bond-app.service` (`Restart=on-failure`, `WantedBy=default.target`, `Environment=BOND_APP_DATA_DIR`/`RUNNER_IMAGE`) con `systemctl --user daemon-reload/enable --now` (si no hay `systemd --user`, avisa y deja primer plano); en macOS genera `~/Library/LaunchAgents/dev.bond-app.orchestrator.plist` (`RunAtLoad`, `KeepAlive`, logs en `~/.bond-app`) con `launchctl bootstrap/bootout gui/<uid>`; en Windows informa limpiamente que aún no está soportado (P5). `bond-app setup` instala el servicio por defecto con `--yes` (salvo `--no-service`) y espera a que la API responda antes de abrir `herdr-app`; `bond-app start` detecta si el servicio ocupa el puerto e indica `bond-app service stop`; `bond-app doctor` informa del estado del servicio (instalado/activo).
- **Soporte de Windows nativo (instalador P5):**
  - Rutas por plataforma centralizadas en `src/core/paths.ts` (`%USERPROFILE%\.bond-app`, `%LOCALAPPDATA%\Programs\bond`, `%APPDATA%\herdr-app` por defecto con `HERDR_APP_HOME` como override, y `%APPDATA%\Microsoft\Windows\Start Menu\Programs\bond.lnk`), usadas por `src/cli.ts`, `src/config.ts`, `scripts/app-install.ts`, `doctor.ts` y `setup-install.ts`.
  - Permisos en Windows (`src/core/permissions.ts`): aplica y comprueba ACLs de solo el usuario mediante `icacls` (`/inheritance:r /grant:r "%USERNAME%:F"`) sobre el directorio de datos, token, base SQLite (`-wal`/`-shm`), log y `setup.json`; `doctor` valida las ACLs en Windows.
  - Lanzador de Windows en `scripts/app-install.ts`: crea y elimina `bond.lnk` en el menú Inicio con PowerShell `WScript.Shell` y `bond-launch.cmd` en lugar del `.desktop`.
  - Instalador `setup-install.ts` en Windows: extracción de `.zip` con `Expand-Archive`, binarios `.exe` sin symlinks (`hc.exe` como copia de `herdr-core.exe` en `%LOCALAPPDATA%\Programs\bond`), soporte `.cmd` para `npm`/`bond`/`bond-app` y mensajes de arreglo para Docker Desktop con WSL2.
  - Módulo `src/core/service-windows.ts` con funciones puras/inyectables para tareas programadas (`schtasks /Create /SC ONLOGON /TN bond-app`, `/Delete`, `/Query`, `/Run`, `/End`) listo para enlazar en P3.
  - Workflow de CI (`.github/workflows/ci.yml`) con matriz `ubuntu-latest` y `windows-latest` (`typecheck` + `npm test`), y tests unitarios de plataforma Windows (`tests/unit/windows-platform.test.ts`).

- **Instalador `bond-app setup` y aviso de primer arranque (instalador P2):** nuevo subcomando `bond-app setup [--yes] [--no-launcher] [--dry-run]` (`src/core/setup-install.ts`) reutilizando `doctor`: comprueba Node `>=22.15` y Docker sin `sudo` (parando con el comando exacto por plataforma), instala o actualiza `herdr-app` y `hc` desde `releases.herdr.dev` verificando el `sha256` antes de extraer, instala `bond` y `bond-app` globales con `--@jmanuelcorral:registry=https://registry.npmjs.org/`, instala layout/mods/temas y lanzador opcional, prepara `~/.bond-app` (`0700`) y token (`0600`), comprueba la imagen runner sin construirla, abre `herdr-app` con el layout `bond` y escribe `~/.bond-app/setup.json`. Invocar `bond-app` sin argumentos o `bond-app start` en TTY sin `setup.json` propone ejecutar `setup` (en no-TTY solo avisa).
- **Diagnóstico `bond-app doctor [--json]` (instalador P1):** nuevo subcomando y módulo reutilizable (`src/core/doctor.ts`) que comprueba sin modificar nada Node (`>=22.15.0`), Docker (CLI, daemon sin `sudo`, espacio libre ~4 GB), `herdr-app`, `hc`, `bond`, `gh` (opcional), layout/mods/temas instalados y al día, permisos de directorio de datos y token, salud del orquestador e imagen runner (vía `/api/v1/setup` si el orquestador está vivo, `RUNNER_IMAGE` o `--image`, comprobando presencia y receta `dev.bond-app.recipe`), con arreglos exactos por plataforma (`linux`, `macos`, `windows`) y código de salida distinto de 0 si falla algo imprescindible.
- **Canal `bond-app pr` por `docker exec` + FIFO sin red (`2026-11-25-el-canal-bond-app-pr-va-por-docker-exec-fifo-en-el-contenedor-sin-red`):** sustituye el socket Unix y el canal HTTP por un `docker exec` de larga duración por run que lee `/var/run/bond-app/pr.fifo` (`0600`, `runner`), valida un token Bearer único por run (inyectado por `stdin` en `/var/run/bond-app/pr.env`, `0600`) en tiempo constante y devuelve el resultado en `/var/run/bond-app/pr-<id>.json` por `stdin` (`0600`, `runner`). Funciona sin red ni reglas de cortafuegos.
- **Documentación de canales oficiales de `herdr-app` y `hc`:** confirmado y documentado en el README el formato real de los manifiestos JSON públicos (`releases.herdr.dev/app/latest.json` y `releases.herdr.dev/core/latest.json`), sus binarios (`herdr-app` y `herdr-core` con enlace `hc`) y rutas de instalación.

- **PR de un hub y verticales desde una PR (D5, D6, D8):**
  - Las PRs o ramas de un hub (GitHub o Azure DevOps) crean un ticket de hub (`hub_url`, `hub_base = base`, `target_branch = head`), y `GET /api/v1/prs/resolve` devuelve `hub: { url, name, base, repos: [{ name, url, base, branch_exists, pr_url }] }` con el estado de la rama y PR abierta en cada repo del hub.
  - Al resolver la PR o rama de un repo normal, `resolve` propone en `hubs: [{ url, name }]` los hubs conocidos que listan ese repo (en Azure, repos de la organización con `hub.toml` cacheados; en GitHub, favoritos y recientes); `GET /api/v1/prs/resolve?url=…&hub_url=…` permite consultar otro hub y `POST /tickets` con `source_pr_url` + `hub_url` crea el ticket sobre ese hub.
  - En el alta «Desde una PR», si hay hubs propuestos se muestra el selector **Hub** (con «Ninguno (solo este repo)») y la lista de repos del hub con su PR abierta, rama o base.
  - Al montar el hub para un ticket con `source_pr_url`, se crea la rama local `<rama>` desde `origin/<rama>` en el hub y en cada repo donde exista en remoto (sin moverse de su base), de modo que `bond team <rama>` usa la rama existente y los repos sin ella arrancan de su base.
  - La entrega del hub hace push fast-forward, enlaza las PRs existentes (`created: false`), abre las que falten, guarda todo en `repo_states` y enlaza las URLs de las PRs hermanas en `pullRequestBody` (`Mismo ticket en:`).

- **Modo hub en Azure DevOps y URLs relativas en `hub.toml`:** los hubs alojados en Azure Repos (`dev.azure.com` / `visualstudio.com`) se detectan en `GET /api/v1/repos/devcontainer?url=…` (`AzureDevOpsClient.isHub`), se aceptan en `hub_url` y en tickets «Desde una PR» (sin el bloqueo `source_azure_hub`), resuelven URLs relativas de `hub.toml` (`./` y `../`, como `git submodule`) contra el remoto del hub tanto en Azure como en GitHub, montan cada repo con el token de su host/organización por stdin (dejando los repos sin credencial como hueco reportado) y entregan abriendo PRs en GitHub o Azure según cada repo (`repoAccessFor`).

- **Nuevo ticket «Desde una PR» (UI):** el diálogo «Nuevo ticket» añade al principio el selector **De cero** | **Desde una PR**. En «Desde una PR» se pueden buscar PRs abiertas de GitHub y Azure DevOps (con debounce, chip de host, estados de carga/error/vacío y PRs de forks o cerradas deshabilitadas con el motivo) o pegar la URL de una PR o rama (`GET /api/v1/prs/resolve`). Al elegirla se rellenan el título y la historia (editables), quedan fijos el repo, la rama y la base (marcando `hub` si el repo lo es) y el resumen muestra `PR #n · rama X → base` (o `rama X → base` sin PR). Dos filtros sobre la búsqueda: dónde (Todas, GitHub, Azure) y de quién (Todas, Asignadas a mí, Mías); en GitHub «asignadas» son las PRs con revisión pedida o asignadas a ti, y en Azure las que te tienen como revisor; «mías», las que creaste.
- **Tickets desde una PR o rama remota (API):** `GET /api/v1/prs/search` busca PRs abiertas en GitHub (las que te implican o las de un repo) y Azure DevOps (las activas de un repo o de los proyectos de la organización); `GET /api/v1/prs/resolve` lee la URL de una PR o de una rama; `POST /api/v1/tickets` con `source_pr_url` crea el ticket sobre esa rama, con id `gh-<owner>-<repo>-pr-<n>` o `az-<org>-pr-<n>`. Se niegan forks y PRs cerradas.
- **Ejecución y entrega sobre la rama de la PR (repo único):** al arrancar un ticket con `source_pr_url`, el run hace checkout de `origin/<rama>` (en lugar de partir de la base), recibe en el prompt la URL, título y descripción de la PR, y al entregar (`PUSH_SCRIPT`) exige fast-forward respecto a `origin/<rama>` sin `--force` (si la rama remota avanzó, bloquea el run con mensaje claro conservando el bundle) y enlaza la PR existente (`created: false`).

## v0.1.6 — 2026-11-24

### Novedades

- **Sin timeout por defecto:** `timeout_minutes = 0` (el defecto) significa que el watchdog no termina nunca el run por tiempo, tampoco en cola; antes, al llegar al timeout se destruía el contenedor aunque el agente siguiera trabajando. En «Nuevo ticket» el campo vale 0 y el resumen dice «sin timeout».
- **Pantalla principal más limpia:**
  - Todo en español: columnas Listos, En curso, En espera, Terminados y Con error; «Ajustes»; el estado del run.
  - Las columnas se reparten todo el ancho; una vacía enseña solo una línea corta («Nada en espera»), y «Con error» solo aparece si tiene algo.
  - Los contadores de la barra de título llevan nombre («1 listo», «2 en curso») y filtran el tablero: queda solo esa columna, con sus tarjetas en rejilla y «Ver todas las columnas».
  - Tarjeta compacta:
    - estado y chip de la issue (VEL-123 o #42), que la abre;
    - título en dos líneas;
    - host, repo y rama;
    - agente y tiempo;
    - la acción principal (Lanzar, Entregar, Desbloquear…) al pasar el ratón.
  - Fuera de la tarjeta, el «Haz clic para…», la historia y las etiquetas «repo:» y «hub:».
  - La barra de estado enseña Azure DevOps y Jira cuando están configurados, y avisa si hay un herdr-app más nuevo esperando a reiniciar.
  - Las pestañas sin nombre se llaman por su agente («gru · pi»), no por su posición.
  - El panel de Agentes ya no repite el título y la rama de la cabecera.
- **Modo claro:** el botón del sol cambia la apariencia de herdr-app (`appearance` en su settings.json, al momento), que es lo que elige entre `bond-light` y `bond-dark`; antes no hacía nada. Los colores fijos de los mods (insignias de GitHub y Azure, estrella de favoritos, sol) salen ahora de una paleta con versión clara y oscura.
- **Alta de ticket en tres bloques (Qué · Dónde · Quién):** el diálogo «Nuevo ticket» se
  rehace. *Qué*: el origen (issue de GitHub, issue de Jira o a mano) con sus issues
  asignadas y su buscador; al elegir una se pliega y su texto queda como historia editable
  (lo que lee el agente). *Dónde*: el repo se elige aparte, porque no tiene por qué ser el
  de la issue (hay repos solo de issues); una lista con favoritos (★), recientes (↺), los
  repos de la organización de Azure DevOps y la búsqueda de GitHub, filtrable por origen,
  con la rama base por defecto de cada uno; una issue de GitHub precarga su repo, que se
  puede cambiar. Ya no se elige «Un repo» o «Hub existente»: si el repo trae `hub.toml`,
  el alta enseña «Tipo hub detectado» y el ticket va en modo hub (o, si se pide, como repo
  normal). En Jira, el filtro «Asignadas a mí» (activo por defecto) se aplica también a la
  búsqueda (`mine=1`, `assignee = currentUser()`). *Quién*: agente y modelo, y unas «Opciones» plegadas (bondificar, Docker
  en el run, timeout, tope y motor del equipo) con su resumen a la vista. El pie resume el
  ticket (repo, rama, agente) antes de crearlo. API nueva: `GET /api/v1/repos/suggest?q=`
  y `GET/PUT /api/v1/repos/favorites`; los favoritos se quitan también desde
  Ajustes → Avanzado.
- **Jira Cloud como historia y credenciales para los agentes (plan bond-app-azure-jira P2):**
  los tickets pueden vincular issues de Jira Cloud (`https://<sitio>.atlassian.net/browse/KEY-123`)
  como historia de usuario del run, con rama `feat/jira-<sitio>-<key>`.
  Ajustes añade la sección «Jira» (entre GitHub e Imagen) para configurar el sitio, email y API
  token (verificado mediante `/rest/api/3/myself`), con interruptor «Disponible para los agentes»
  activado por defecto.
  El alta de ticket en `bond-board` permite listar issues asignadas abiertas y buscar en Jira por texto
  o clave, rellenando la URL, el título y la historia (resumen + descripción en texto plano convertida
  desde Atlassian Document Format).
  Con «Disponible para los agentes» activado, las variables `JIRA_URL`, `JIRA_USERNAME` y `JIRA_API_TOKEN`
  se inyectan a los agentes del run por stdin en ficheros 0600 (`agent-env.d/jira.env`), sin pasar por
  `docker -e` ni argumentos.
- **Azure Repos:** tickets sobre repos de Azure DevOps (`dev.azure.com/<org>/<proyecto>/_git/<repo>`)
  con clon, push, PR (API REST de Azure Repos) y borrado de la rama al borrar el ticket.
  Ajustes → Azure DevOps guarda la organización y el PAT, que se comprueba al guardar y, si
  está activado «Disponible para los agentes del run», llega a los agentes como
  `AZURE_DEVOPS_ORG_URL`, `AZURE_DEVOPS_PAT` y `AZURE_DEVOPS_EXT_PAT` (`az devops`, skills de PR).
- **Base para dar credenciales a los agentes del run:** ficheros `agent-env.d/*.env` (0600,
  por stdin) que la máquina hc del run carga al arrancar su core, así que los heredan el
  agente, sus delegados y sus MCP. Sin `docker -e`. La usan las integraciones de Azure DevOps
  y Jira.
- **Docker en el run:** casilla «Docker en el run» al crear un ticket (marcada sola si el repo
  trae devcontainer) y grupo «Docker en el run» en Ajustes → Imagen (docker, buildx, compose y
  la CLI de devcontainers). Solo esos runs van con `--privileged`, su propio volumen para
  `/var/lib/docker` y `dockerd` dentro; dentro funcionan `docker run`, compose y
  `devcontainer up`. Si la imagen no lleva Docker, el run se bloquea con el aviso. El riesgo
  (el contenedor puede tomar el anfitrión en Linux) está documentado en AGENTS.md.
- **La imagen sale desfasada cuando cambia su receta:** el build guarda como etiqueta una huella
  de `runner/` (Dockerfile, `setup.sh`, `versions.env`, scripts; sin los `.md` ni el staging) y
  Ajustes → Imagen marca ⟳ «receta de la imagen actualizada en bond-app» si no coincide con la
  actual. Antes, un arreglo en `setup.sh` no avisaba de que había que reconstruir. Las imágenes
  sin la etiqueta salen desfasadas una vez.
- **El login de codex ya no pide pegar nada:** mientras dura, el orquestador escucha en
  `127.0.0.1:1455` (la vuelta que admite OpenAI, en tu propio equipo), recoge el regreso del
  navegador (solo la ruta esperada y el `state` de su propia URL), lo reenvía al contenedor y el
  navegador enseña «Listo». Si el puerto está ocupado, el diálogo pide pegar la dirección como
  antes.
- **«Login con ChatGPT…» y «Login con Copilot…» en Ajustes → Agentes:** el de codex enseña la
  URL de OpenAI y pide la dirección `127.0.0.1:1455/…` en la que acaba el navegador; el de
  copilot enseña el enlace de GitHub y el código en grande, con «Copiar código», y se cierra
  solo al autorizar. El de copilot avisa de que su token lleva permiso `repo`.
- **codex y copilot en los runs (backend):** login desde la API de Ajustes, como claude.
  codex, con la cuenta de ChatGPT (también las personales): URL de OpenAI y «pega la dirección
  a la que te llevó el navegador», que se reenvía dentro del contenedor sin abrir puertos.
  copilot, con código de dispositivo de GitHub, sin nada que pegar. La sesión se custodia y se
  inyecta por stdin (`~/.codex/auth.json`, `~/.copilot/config.json`); la imagen los hornea para
  que arranquen sin preguntar (confianza, sin autoactualizar) y copilot va envuelto con
  `COPILOT_ALLOW_ALL=true`. Arrancan con `--dangerously-bypass-approvals-and-sandbox` y
  `--yolo`; sin sesión, el run queda bloqueado. Corrige la inyección de codex, que iba a un
  `~/.codex/config.json` que codex no lee.
- **Progreso del build de la imagen:** Ajustes → Imagen enseña una barra con «Paso N de M»,
  el tiempo y lo que está haciendo (lo que narra `setup.sh`: «agente instalado: claude…»),
  también si abres Ajustes con un build ya en marcha; si falla, lo dice. Nuevo
  `GET /api/v1/system/rebuild` con el estado del build en curso o del último.
- **Fuera opencode y crush:** dejan de ser agentes de bond-app (tickets, Ajustes, tablero);
  quedan pi, claude, codex, copilot y agy.
- **Ajustes → Imagen con herramientas:** casillas por grupo (los tres base arriba y los SDK
  aparte, desmarcados), con tamaño aproximado y si cada uno está en la imagen, «falta» o
  «sobra»; campo de paquetes de Debian; «⟳ Cambios sin aplicar» con lo que cambiaría y
  «Reconstruir» para aplicarlo. El botón Shell abre zsh si el contenedor lo trae.
- **Herramientas de developer en la imagen del runner:** `setup.sh --tools` instala grupos
  de un catálogo. Por defecto van esenciales (ripgrep, fd, jq, yq, build-essential, python3…),
  búsqueda (ast-grep, shellcheck) y shell (zsh con oh-my-zsh, fzf, bat, delta, starship);
  los opcionales son Python (uv), Go, Rust, Java, .NET, JS extra, clientes de bases de datos
  y cloud, más paquetes apt sueltos. Versiones y sha256 fijados; zsh solo para la shell
  humana, los agentes siguen con bash. La selección se guarda en el orquestador, el rebuild
  la usa y `GET /setup` dice si la imagen está desfasada respecto a ella. Las imágenes
  anteriores salen desfasadas: hay que reconstruir.
- **`GET /setup` más barato:** el manifiesto de la imagen se lee una vez por imagen en lugar
  de lanzar un `docker run` en cada consulta (Ajustes la hace cada pocos segundos).
- **Ajustes en un diálogo:** el botón Settings abre un diálogo modal en lugar del panel
  lateral de 320 px. Secciones a la izquierda (Orquestador, Agentes, GitHub, Imagen,
  Avanzado), con ⚠ o ⟳ en las que piden algo. Agentes enseña solo los elegidos, con su
  icono, credencial, caducidad y una acción, más «Añadir agente» y el aviso si la imagen no
  lo lleva. GitHub tiene un único estado, sin el «gh no tiene sesión» contradictorio. Imagen
  dice qué agentes lleva y cuáles faltan. Fuera los códigos internos (D7, W-P2) y los párrafos
  fijos, que pasan a tooltips. El asistente de primera configuración es el mismo diálogo en
  tres pasos (Agentes → GitHub → Imagen). El bloque `settings` sale del layout.
- **Icono de pi en el tema claro:** era blanco sobre blanco; ahora se tiñe como copilot.
- **Claude en los runs (Ajustes y asistente):** «Login con Claude…» en la fila de claude de
  Ajustes y del asistente, con el mismo diálogo que agy (enlace, código, éxito o error), cómo
  revocar el token y «caduca el AAAA-MM-DD» en la fila. Probado con runs reales: claude como
  agente principal y como delegado de pi. La imagen apaga las sugerencias de prompt de claude,
  que dejaban texto gris en su caja de entrada y confundían a quien lee la pantalla.
- **Claude en los runs (backend):** login con `claude setup-token` desde la API de Ajustes
  (`/api/v1/settings/claude/login/*`, el mismo pilotaje que agy), el token custodiado como
  credencial de claude, inyectado por stdin en `~/.claude/oauth-token` y leído por un envoltorio
  de la imagen que pone `CLAUDE_CODE_OAUTH_TOKEN` solo en el proceso de claude. La imagen
  hornea onboarding, confianza y bypass; los runs sin token o con la sesión inválida quedan
  bloqueados, y claude arranca con `--dangerously-skip-permissions`. Corrige la inyección, que
  escribía en `~/.claude/config.json` (claude no lee la sesión de ahí).
- **Cabecera de sesión en una línea:** «←» para volver, el estado, el título (recortado, con el
  título completo, el repo y la rama en el tooltip) y la rama corta; a la derecha solo «Shell»,
  la acción principal del estado (Desbloquear, Aprobar, Entregar o Lanzar) y «⋯» con el resto:
  Terminado, PR, copiar el `docker exec`, Cancelar y Borrar (estos dos, solo dentro del menú).
- **Panel Agentes rediseñado (lista compacta):** sin tarjetas anidadas. Cabecera del run con
  el título en dos líneas, la rama, el estado y un conmutador segmentado Pestañas | Paneles; un
  único aviso «gru te necesita» con la pregunta y «Responder →»; una fila por agente con su
  icono, nombre, «programa · rol» y el estado con ancho fijo (ya no se sale de la tarjeta);
  commits y ficheros solo cuando hay datos; clic en la fila para ir a su terminal, ocultar con
  el icono del ojo, y los ocultos agrupados aparte.
- **Iconos de agente en el panel Agentes:** cada fila lleva el icono de su agente (pi, agy,
  Claude, Codex, Copilot…), el que herdr-app detecta para su terminal o, si no, el de su tipo;
  las iniciales quedan para los que no tienen icono.
- **gru y minions:** la terminal del orquestador de cada run se llama `gru` (como en bond) y
  el panel Agentes y la cabecera de panel muestran el nombre delante del programa («gru ·
  pi», «kevin · antigravity»). Con bond 1.16.7 o posterior, los delegados toman el primer
  minion libre. `agent` se sigue reconociendo como orquestador en los runs anteriores.
- **Cabecera de panel (`bond-pane`):** cada panel del layout bond lleva la cabecera de
  herdr-app: icono del programa, nombre del agente y de su terminal («agy · tester-1»),
  carpeta, estado y botones dividir, ampliar y cerrar. En un agente de run, el botón de
  cerrar oculta en su lugar (cerrar lo mataría).
- **Ajustes → «Orquestador»:** muestra por qué los mods no conectan: no responde, falta el
  fichero del token o el token es de otro `--data-dir`. Tiene tres botones:
  - «Reconectar» vuelve a leer el token.
  - «Reiniciar orquestador» llama a `POST /api/v1/system/restart`: el orquestador se para
    como con Ctrl+C y se relanza con el mismo comando y el mismo entorno. Su salida va a
    `<data-dir>/orchestrator.log`.
  - «Arrancar orquestador», si no responde, abre una pestaña con el comando que deja
    `app:install` en `config.js`.
- **Delegación por hc dentro del run (D-BB):** `ENV BOND_APP=1` en la imagen del runner y
  `-e BOND_APP=1` al crear el contenedor. Con bond 1.16.5 o posterior, los delegados son
  terminales de la máquina hc del run (`t2`, `t3`…), no paneles de Herdr clásico. Fuera de la
  imagen no cambia nada.
- **`GET /api/v1/runs/:id/terminals`:** las terminales vivas de la máquina hc del run
  (`hc ls`), con agente, estado y dirección. Devuelve una lista vacía si no hay máquina o hc.
- **Panel Agentes con delegados:** una fila por agente de código vivo del run (orquestador y
  delegados), que aparece y desaparece sola. npm, node, las shells y similares no cuentan
  como agentes.
- **Modos PESTAÑAS/PANELES por run:** delegados espejados como pestañas, o como bloques del
  layout (hasta 4, orquestador primero). La reconciliación es idempotente y aparca los
  espejados muertos o de otro run.
- **Login OAuth para agy**: flujo de autenticación Google OAuth OOB pilotado en contenedor efímero mediante tmux desde Ajustes (`bond-settings`).
- **Custodia e inyección segura de credenciales de agy**: almacenamiento de `antigravity-oauth-token` (0600) en el directorio de datos del orquestador, e inyección en el contenedor vía stdin antes de arrancar. Sincronización automática de rotaciones del refresh token al terminar el run.
- **Protección contra falta o caducidad de sesión**: detección de ausencia de token antes del lanzamiento y de mensajes `You are currently not signed in` durante la ejecución, marcando el run como `blocked` con aviso directo al usuario (`sin sesion agy: haz Login OAuth en Ajustes`).
- **Ejecución desatendida de agy**: invocación mediante `bond tui --agent agy -- --dangerously-skip-permissions -i <prompt>`, con bypass de onboarding (`cache/onboarding.json`) y pre-configuración de carpetas de confianza (`trustedWorkspaces` en `settings.json`) en `runner/setup.sh`.

### Arreglos

- **Revisión P2 (Jira):** el API token no viaja a un sitio distinto del configurado (el run
  se bloquea con `jira_site_mismatch` y el cliente rechaza hosts que no sean
  `https://<sitio>.atlassian.net`); no se siguen redirecciones (el `Authorization` no salta
  de host). La búsqueda del alta reconoce claves `KEY-123` (`key = … OR text ~ …`), sigue la
  paginación de `/search/jql` hasta 200 issues y escapa barras invertidas en la JQL. El id
  del ticket de Jira incluye el sitio (`jira-<sitio>-<key>`) para que no colisionen claves
  repetidas entre sitios. En Ajustes se puede guardar con el token vacío para conservarlo,
  y el alta ya no muestra resultados de búsqueda de Jira obsoletos.
- **Reconfigurar pi ya no borra su clave:** Ajustes no enseña la clave guardada, y guardar
  el formulario con el campo vacío dejaba el provider sin `apiKey` (pi no arranca: «No API key
  found»). Ahora un provider guardado sin clave conserva la que tenía, y si nunca tuvo se guarda
  `none`, que pi acepta con servidores que no la comprueban.
- **codex no se para en «Hooks need review»:** arranca con `--dangerously-bypass-hook-trust`
  (el hook de estado de bond lo frenaba).
- **Los delegados también trabajan sin preguntar:** `bond-delegate` arranca codex y claude sin
  argumentos, así que pedían permiso para cada comando. Ahora la imagen envuelve `codex` (en
  modo interactivo añade `--dangerously-bypass-hook-trust` y
  `--dangerously-bypass-approvals-and-sandbox`, si no vienen ya) y hornea claude con
  `permissions.defaultMode: "bypassPermissions"`. copilot ya lo tenía con su envoltorio.
- **Login de copilot que no terminaba:** `copilot login` se cierra al autorizar y su pantalla
  desaparece; ahora basta con que aparezca el fichero del token.
- **Runs de agy sin historia:** con un ticket sin historia ni prompt, agy se lanzaba con `-i`
  sin argumento, salía con código 2 y el run moría al arrancar como `container_error`. Ahora
  `-i` solo va cuando hay primer mensaje.
- **El error de arranque ya no se pierde:** se guarda como evento `run.start_failed` y en el
  log del orquestador; si el agente muere al arrancar, el motivo es `agent_exited` (no el
  genérico `container_error`), y el tablero lo avisa también con una notificación aunque el
  diálogo de lanzamiento ya no esté abierto.
- **Cada run vivo en su espacio:** pulsar la tarjeta abre el espacio de la máquina del run,
  con el orquestador como primera pestaña. Antes, la terminal se ponía encima de la pestaña
  que estuviera abierta (a veces una shell del host).
- **PESTAÑAS fiable:** el panel Agentes compara en cada refresco lo que debería verse con lo
  que se ve. Volver de PANELES recupera también el orquestador, y una pestaña aparcada o
  perdida se repone. Se elimina la memoria de espejados (`bond.agents.mirrored`).
- **PANELES con divisiones nativas:** una pestaña del espacio del run dividida en hasta 4
  agentes, en vez de bloques `bond-runterm` escritos en el layout (que quedaban apretados
  bajo la pestaña activa). Pasar de PESTAÑAS a PANELES y volver deja siempre la misma vista,
  y cada run guarda su modo. `app:install` reconoce como suyo un layout que solo tenga esos
  bloques antiguos y lo limpia sin `--force`.
- **Kanban:** las cinco columnas se reparten todo el ancho (antes eran de 270 px fijos y
  dejaban un hueco a la derecha); la etiqueta de la rama se recorta dentro de la tarjeta en vez
  de salirse; la columna WAITING ya no se enmarca en rojo, y desaparece «Abrir sesión →», que
  repetía el pie de la tarjeta. La barra de color de la izquierda de cada tarjeta (que asomaba
  por las esquinas redondeadas) se sustituye por el borde en el color del estado en RUNNING,
  WAITING y ERROR. Los avisos de columna vacía tienen todos la misma altura.
- **Menos rojo en el tablero:** RUNNING pasa a verde y WAITING (y blocked) a amarillo;
  FINISHED y PR lista, a azul para no confundirse con RUNNING. Solo ERROR sigue en rojo. Con
  un tema sin colores `bond_*`, RUNNING y WAITING usan también verde y amarillo (antes caían
  en el `working` amarillo y el `blocked` rojo de herdr).
- **La rejilla de PANELES no vacía el espacio:** el orquestador ya no se aparca al montarla
  (herdr-app cerraba el espacio vacío y los agentes quedaban vivos pero invisibles). Si el
  espacio del run desaparece, el panel Agentes lo vuelve a crear, y la pestaña `bond-init`
  no se cierra si contiene un agente.
- **Ocultar sin matar:** la × de una pestaña de run y «Ocultar» en la fila del agente lo
  aparcan; solo vuelve con «Sincronizar Terminal».
- **Agente cerrado:** si el agente del run sale con un código distinto de 0 (por ejemplo,
  porque se cerró su pestaña en herdr-app), el run pasa a Waiting con aviso en vez de fallar
  y destruir el contenedor; un mensaje lo relanza.
- **Skills hc en la imagen:** `ENV BOND_APP=1` va ahora antes del `RUN` de `setup.sh`. Antes,
  `bond setup` se ejecutaba sin la variable y la imagen llevaba las skills de delegación
  clásicas (Herdr), así que los delegados acababan en paneles de Herdr dentro del contenedor y
  no aparecían en el panel Agentes. Hay que reconstruir la imagen.
- **«Rebuild…» de Ajustes conserva los agentes:** pedía la imagen sin lista de agentes y
  `setup.sh` construía la mínima (solo pi), así que un rebuild quitaba agy o claude de la
  imagen. Ahora, sin lista explícita, se usan los agentes elegidos en el asistente.
- **Barra de título:** pasa de 44 a 36 px. La versión se toma de `package.json`: el
  instalador escribe `mods/bond-titlebar/version.js` y ya no sale «v0.1.20» fijo.

## v0.1.5 — 2026-11-20

Incluido vía PR #1.

### Novedades

- **Modelo por defecto de pi** (`default_model`) en la configuración de setup: se elige en el wizard
  (solo con pi) y es editable en Ajustes; el lanzador inyecta `--model` cuando el ticket no trae
  modelo (D-M1/D-M2). Lista de modelos del proveedor cargada vía orquestador (sin exponer claves).
- **Selector de modelo en «Nuevo ticket»**: con agente pi, desplegable con los modelos configurados
  más «(por defecto)»; oculto para otros agentes (D-M3).
- **Botón «⋯» visible en cada tarjeta** que abre el menú de la tarjeta, incluido «Borrar ticket…»
  (D-S). El menú contextual por click derecho sigue igual.
- **Bondificación automática de repos en el run** (D-U): si el repo clonado no tiene
  `.bond/bond.toml`, el runner ejecuta `bond init --yes --agents <agente>` y lo commitea como
  «chore: bond init» en la rama de feature (solo `.bond/bond.toml` y `AGENTS.md` si procede; los
  ficheros de runtime `.agents/`, `.pi/`… van a `.git/info/exclude` y nunca llegan al PR).
  Toggle «Bondificar el repo si no lo está» por ticket, activado por defecto.
- **Panel de agentes siempre muestra el orquestador** (D-O); nombre del agente tomado de `hc ls`
  (D-P); terminales vivos sin hook muestran «live» (D-Q).
- El cuerpo del issue de GitHub/Jira viaja como `story` al primer mensaje del agente, con checkbox
  «Llevar el cuerpo del issue» en el diálogo (D-L).

### Arreglos

- Diálogos zombi desde el menú «⋯»: los ítems que abren diálogo no cierran antes el overlay del
  menú (D-T); afectaba a Lanzar, Entregar, Desbloquear, Terminado, Aprobar, Cancelar y Borrar.
- Consola maximizada en modo sesión (`min: 38` en el bloque del tablero).
- Ids de modelo siempre con el proveedor (`llamaswap/flash-halogen`, no `flash-halogen` a secas).
- Borrado de tickets desde la tarjeta con preview y confirmación por título; sondeo y cleanup de
  contenedor, red y ramas locales.

## v0.1.4 — 2026-11-18

Véase `git log v0.1.3..v0.1.4`.
