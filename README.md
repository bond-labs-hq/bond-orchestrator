# bond-app

Orquestador local de runs en hub-contenedores Docker, con herdr-app como interfaz
(ver el plan en bond-hub/docs/plans/; decisión D19).

- **Backend:** el orquestador (`npm start`), solo en loopback, con la API local de D13
  (token por instalación en `~/.bond-app/token`, fichero 0600).
- **Frontend:** herdr-app con el layout `bond` y los mods `bond-board` (tablero de tickets
  por columnas, lanzar y cancelar runs, abrir la sesión del agente) y `bond-settings`
  (credenciales de agentes y «Rebuild»), más `bond-titlebar`: el layout quita la barra de
  título del sistema y dibuja la suya («bond», arrastrable, con minimizar, maximizar y
  cerrar en Linux y Windows). Viven en `app/` y se instalan con un comando.
- **Sesión del run:** cada contenedor lleva herdr-core (`hc`); al arrancar el run, el
  orquestador lo registra como máquina de hc (`bond-<run>`) por `docker exec`, sin SSH ni
  puertos publicados, y arranca el agente en una terminal de hc como `runner`. Pulsar la
  tarjeta abre esa terminal en herdr-app (`terminal.peek`). Al terminar, cancelar o
  reconciliar el run, la máquina se borra con el contenedor y su red.

**GitHub (D20):** en Ajustes, «Usar mi sesión de gh» guarda en el orquestador el token de
`gh auth token` (base SQLite 0600, como las credenciales de agentes; la API solo dice si
hay credencial y su login). Lanzar un run no pide token: usa ese, que llega al contenedor
por stdin. Sin credencial, el lanzamiento se rechaza y el diálogo lo dice. Si gh no tiene
sesión, «Iniciar sesión» abre una pestaña con `gh auth login --web`.

Supone una máquina de un solo usuario (D18): no hay usuarios múltiples en el host.
Cualquier proceso local que lea el fichero del token o llegue a loopback puede usar la
API; si bond-app pasara a un host multiusuario, esto y D13 deben revisarse antes.

## Versiones

- herdr-app **0.1.12** o posterior y hc **0.1.17** o posterior en el host (las comprueba
  `npm run app:install`; el panel de ajustes las muestra).
- La imagen del runner (`runner/Dockerfile`, etiqueta `bond-app-runner:p3`) fija hc
  0.1.17 con su sha256, bond y pi. Para otra versión de hc, «Rebuild» acepta
  `{"hc": "<versión>", "hc_sha256": "<sha256>"}` (de
  `https://releases.herdr.dev/core/<versión>/manifest.json`); van siempre juntos.
- herdr-app y hc están en 0.1.x: tras cada actualización, `npm run app:install -- --check`.

## Arrancar

```sh
npm ci --ignore-scripts
DOCKER_BUILDKIT=0 docker build -t bond-app-runner:p3 runner/   # o «Rebuild» desde ajustes
npm start                                                       # orquestador en 127.0.0.1:3000
npm run app:install -- --check                                  # layout y mods en ~/.config/herdr-app
```

Después, en herdr-app: `ctrl-shift-l` hasta el layout «bond» (o
`herdr-app do layout.switch --name bond`). El instalador no toca la ventana abierta, ni
sobrescribe mods o layouts que no instaló él. Opciones: `--home <dir>` (o
`HERDR_APP_HOME`), `--api <url>` (loopback), `--token-file <ruta>` (por defecto
`$BOND_APP_DATA_DIR/token` o `~/.bond-app/token`), `--force` (sustituir un `bond.json`
editado).

`BOND_APP_AGENT_COMMAND` (array JSON, p. ej. `'["bash"]'`) sustituye el agente del ticket
en la terminal del run: sirve para probar sin un agente de pago.

## Comprobaciones

- `npm run typecheck` — tipos (orquestador, tests e instalador)
- `npm test` — unitarias
- `npm run test:ui` — frontend de herdr-app sin ventana: modelo del tablero, `herdr-app check`
  de cada mod y vista, layout e instalador contra un `HERDR_APP_HOME` temporal
- `npm run test:integration` — con Docker y hc reales (sesión de hc propia en `/tmp/bhc-*`,
  nunca la del usuario); necesita la imagen `bond-app-runner:p3`
