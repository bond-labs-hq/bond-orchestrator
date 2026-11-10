# bond-app

Instrucciones del proyecto para todos los agentes de código que lo usan (vía bond).
Las personales de cada uno van en su configuración global; aquí, solo lo de este repo.

## Qué es

Orquestador local y tablero para ejecutar tickets en hub-contenedores Docker con bond y múltiples agentes de código en paralelo.

Supone una máquina de un solo usuario (D18): sin usuarios múltiples en el host; si eso cambia, revisar el modelo de amenazas (el tablero sirve su token a cualquiera que pueda hacer peticiones a loopback).

## Cómo se trabaja aquí

- Instalar: `npm ci --ignore-scripts`
- Chequeo de tipos: `npm run typecheck`
- Pruebas unitarias: `npm test`
- Pruebas del tablero (página servida + API, sin navegador): `npm run test:ui`
- Pruebas de integración (requieren Docker): `npm run test:integration`

## Qué no hacer

- No pasar credenciales ni tokens en variables de entorno (`-e`), argumentos de línea de comandos ni en la imagen Docker; viajan por stdin de `docker exec`.
- No compartir volúmenes entre contenedores de distintos runs (`--network bridge`, sin montajes compartidos).
- No ejecutar agentes reales contra proveedores de pago sin autorización explícita de presupuesto.
