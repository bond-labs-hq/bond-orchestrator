# bond-app

Tablero local y orquestador de runs (ver el plan en bond-hub/docs/plans/).

Supone una máquina de un solo usuario (D18): no hay usuarios múltiples en el host.
El token de la API llega a la página del tablero a cualquier proceso local que pueda
consultar loopback; si bond-app pasara a un host multiusuario, esto y D13/D17 deben
revisarse antes.

## Arrancar

`npm ci --ignore-scripts && npm start` → el tablero se abre en `http://127.0.0.1:3000/`
(solo escucha en loopback; el token de la API llega solo a esa página, D13/D17).

## Comprobaciones

- `npm run typecheck` — tipos (servidor + cliente del tablero)
- `npm test` — unitarias
- `npm run test:ui` — tablero (página servida + API, sin navegador)
- `npm run test:integration` — con Docker
