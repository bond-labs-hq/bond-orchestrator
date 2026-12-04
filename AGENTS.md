# bond-orchestrator

Instrucciones del proyecto para todos los agentes de código que lo usan (vía bond).
Las personales de cada uno van en su configuración global; aquí, solo lo de este repo.

## Qué es

Orquestador local para ejecutar tickets en hub-contenedores Docker con bond y múltiples agentes de código en paralelo (paquete `@bond-labs-hq/bond-orchestrator`, comando `bond-orchestrator`). La interfaz es Bond (`bond-app`, repo bond-labs-hq/bond-app, fork de herdr-app), que trae de serie el layout `bond`, los mods `bond-*` y los temas; sus mods y sus pruebas viven allí, no aquí (D19).

Nombres que se conservan por compatibilidad: el directorio de datos `~/.bond-app` y su token, las variables `BOND_APP_*`, `BOND_APP=1` en el runner, los nombres de contenedores, redes y máquinas de hc, las rutas de la API y el comando `bond-app` de dentro de cada run (`pr`, `ask`, `answer`, `loop`, `preview`).

Supone una máquina de un solo usuario (D18): sin usuarios múltiples en el host; si eso cambia, revisar el modelo de amenazas (cualquier proceso local que lea el fichero del token o llegue a loopback puede usar la API).

## Cómo se trabaja aquí

- Instalar: `npm ci --ignore-scripts`
- Chequeo de tipos: `npm run typecheck`
- Pruebas unitarias: `npm test`
- Pruebas de integración (requieren Docker, hc y la imagen `bond-app-runner:p5`): `npm run test:integration`
- Arrancar el orquestador desde el repo: `npm start` (`node bin/bond-orchestrator.js start`)

## Qué no hacer

- No pasar credenciales ni tokens en variables de entorno (`-e`), argumentos de línea de comandos ni en la imagen Docker; viajan por stdin de `docker exec`.
- No compartir volúmenes entre contenedores de distintos runs (`--network bridge`, sin montajes compartidos).
- No publicar puertos ni meter `sshd` en la imagen: al contenedor se llega solo por `docker exec` (hc, D19).
- Contenedores privilegiados solo con «Docker en el run» (ticket `docker: true`, decisión 2026-11-24): `--privileged`, volumen anónimo propio para `/var/lib/docker` y `dockerd` dentro. Nunca montar el socket de Docker del anfitrión ni compartir ese volumen entre runs, y ningún otro run va privilegiado.
- Los tests que usan `hc` van en una sesión propia (`tests/helpers/hc-sandbox.ts`); nunca contra el core, las máquinas ni la ventana de Bond del usuario.
- No ejecutar agentes reales contra proveedores de pago sin autorización explícita de presupuesto.
