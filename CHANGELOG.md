# Changelog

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
