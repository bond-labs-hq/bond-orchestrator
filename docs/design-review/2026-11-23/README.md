# bond-app · estado de la interfaz para revisión de diseño

Fecha: 2026-11-23 · bond-app `9b433c0` (v0.1.5) · herdr-app 0.1.17 · bond 1.16.7

Este documento recoge cómo es hoy la interfaz de **bond-app**, con capturas reales, para una
revisión de diseño. Al final hay una lista de problemas ya detectados y preguntas abiertas.

## Qué es bond-app

bond-app es un orquestador local que ejecuta tickets (historias de GitHub) dentro de
contenedores Docker. En cada contenedor trabajan uno o varios **agentes de código**: un
orquestador, que se llama **gru**, y sus delegados, que reciben nombres de minion (**kevin**,
**stuart**, **bob**…). El usuario sigue el trabajo desde un tablero kanban y abre la sesión de
cada ticket para ver a sus agentes trabajando en terminales.

La interfaz no es una web: es un **layout de herdr-app**, una app de escritorio de terminales
con un sistema de mods en JavaScript (gpui-kit) que dibuja una interfaz nativa.

## Cómo está construida: lo que el diseño puede y no puede tocar

| Pieza | Qué es | ¿Lo controlamos? |
|---|---|---|
| Layout `bond` (`app/layouts/bond.json`) | La rejilla: barra de título, tablero, consola, panel Agentes, Ajustes y barra de estado | Sí |
| Mods `bond-*` (`app/mods/`) | Cada zona: `bond-titlebar`, `bond-board`, `bond-tabs`, `bond-pane`, `bond-agents`, `bond-settings`, `bond-status` | Sí, por completo |
| Temas `bond-dark` y `bond-light` (`app/themes/`) | Colores; la tabla de tokens está en [`app/brand/TOKENS.md`](../../../app/brand/TOKENS.md) | Sí |
| Terminales (contenido de cada panel) | Lo que dibuja cada agente (pi, agy, Claude…) | No: es la TUI del propio agente |
| Iconos de programa (`icons/*.svg`) | Los iconos de pi, agy, Claude… vienen de herdr-app | Solo los usamos |
| Pantallas propias de herdr-app (bienvenida, ajustes de la app) e icono de la ventana | | No |

Limitaciones de gpui-kit que conviene saber:

- Hay flexbox (`h_flex`/`v_flex`), bordes, radios, colores, texto, `svg()` e `image()`, scroll y tooltips de texto.
- No hay CSS: ni sombras complejas, ni gradientes, ni animaciones más allá de un giro (`spin`).
- Un hijo no se recorta a las esquinas redondeadas del padre (por eso quitamos la barra de color lateral de las tarjetas).
- Un mod no puede interceptar los atajos nativos de herdr-app (por ejemplo, cerrar una pestaña).

Tipografía: **Geist** para títulos y texto de interfaz, **JetBrains Mono** para metadatos,
contadores y nombres técnicos.

### Colores de estado (tras el cambio de hoy)

| Estado | Oscuro | Claro | Uso |
|---|---|---|---|
| Ready | `#94a3b8` | `#64748b` | columna Ready |
| Running | `#34d399` (verde) | `#047857` | columna Running |
| Waiting / blocked | `#facc15` (amarillo) | `#a16207` | columna Waiting |
| Finished / PR lista | `#38bdf8` (azul) | `#0369a1` | columna Finished |
| Error / failed | `#ef4444` (rojo) | `#dc2626` | columna Error |

Hoy los cambiamos para que haya menos rojo: antes Running era azul y Waiting se veía rojo. Se
aplican como punto de la cabecera de columna, contador, chip de estado y **borde de la
tarjeta** (solo en Running, Waiting y Error; Ready y Finished van con borde neutro).

## Pantallas

### 1. Tablero kanban · tema oscuro

![Kanban en tema oscuro](img/01-kanban-dark.png)

- Cinco columnas que se reparten el ancho: **Ready, Running, Waiting, Finished, Error**.
- Las tarjetas muestran, de arriba abajo:
  - el chip de estado, la rama y el menú «⋯»;
  - el título;
  - el repo;
  - el agente y su estado;
  - el tiempo que lleva el run;
  - un cuadro «motivo:» con la razón de espera o de error;
  - el issue enlazado;
  - un pie con la acción.
- Las columnas vacías muestran un aviso con icono, texto y, a veces, un subtítulo. Todas tienen la misma altura.

Detalle de las tarjetas (Waiting y Error) y de una columna vacía:

![Tarjetas en Waiting y Error](img/d3-tarjetas-waiting-error.png)

### 2. Tablero kanban · tema claro

![Kanban en tema claro](img/02-kanban-light.png)

### 3. Barra de título y barra de estado

![Barra de título](img/d1-barra-titulo.png)

- **Izquierda:** logo de bond y la versión.
- **Centro:** resumen del tablero (número de tickets y un contador por estado con su color).
- **Derecha:**
  - el buscador;
  - «+ Nuevo Ticket», el botón principal;
  - el cambio de tema;
  - Settings;
  - Agentes;
  - los botones de ventana.
- Mide 36 px de alto.

![Barra de estado](img/d2-barra-estado.png)

- **Izquierda:** estado de la API del orquestador, sesión de GitHub y runs activos.
- **Derecha:** versiones de herdr-app y de hc.

### 4. Panel Agentes sin ticket seleccionado

![Kanban con el panel Agentes abierto, sin selección](img/03-kanban-agentes-vacio.png)

El panel Agentes se pliega a la derecha (240 px; se puede redimensionar entre 160 y 420). Sin
ticket seleccionado, muestra un estado vacío.

### 5. Sesión de un ticket · modo PESTAÑAS

![Sesión en modo PESTAÑAS](img/05-sesion-pestanas.png)

Al pulsar una tarjeta, el tablero se reduce a una **barra de sesión** (volver al kanban, el
título del ticket y el comando `docker exec` para entrar en el contenedor). Debajo aparece la
consola del run:

- **Barra de pestañas:** una pestaña por agente, con su icono; primero el orquestador `gru`, luego los delegados. La × de una pestaña de agente **oculta**, no cierra, porque cerrar mataría al agente.
- **Cabecera de cada panel:** como la de herdr-app. Lleva el icono del programa, «nombre · programa» (por ejemplo «gru · Pi»), la carpeta y el estado («Te necesita» cuando el agente espera respuesta). Al pasar el ratón aparecen los botones dividir, ampliar y ocultar o cerrar; no se ven en la captura.
- **Panel Agentes:** una tarjeta por agente con:
  - su icono;
  - «nombre · tipo»;
  - el rol (Orquestador o Delegado) y el estado;
  - su worktree o su carpeta;
  - las acciones «Ocultar» y «Sincronizar Terminal».

  En la cabecera del panel, el título del ticket, el conmutador **PESTAÑAS/PANELES** y el estado del run.

![Barra de sesión y pestañas](img/d4-barra-sesion-y-pestanas.png)

### 6. Sesión de un ticket · modo PANELES

![Sesión en modo PANELES](img/06-sesion-paneles.png)

En PANELES, los agentes del run se dividen en una sola pestaña (hasta 4, en rejilla 2×2, con el
orquestador arriba a la izquierda). Los que no caben siguen en el panel Agentes.

![Cabeceras de panel](img/d5-cabeceras-de-panel.png)

![Panel Agentes en detalle](img/d6-panel-agentes.png)

### 7. Ajustes

![Ajustes](img/04-ajustes.png)

![Ajustes en detalle](img/d7-ajustes.png)

Panel plegable a la derecha con:

- **Orquestador:** diagnóstico de la conexión y los botones Reconectar, Reiniciar y Arrancar.
- **Configuración:** estado del asistente de primera configuración.
- **GitHub:** sesión de gh.
- **Credenciales de cada agente.**
- **Rebuild de la imagen.**

(En la captura, «gh no tiene sesión» es cosa del entorno aislado en el que se hizo, no del producto.)

## Cómo se hicieron las capturas

- **Kanban, barras y Ajustes:** datos reales del orquestador, en una ventana de herdr-app aislada, con su propio home y core.
- **Sesión (5 y 6):** un contenedor de demostración con un **pi** y un **agy** de verdad, llamados `gru` y `kevin`, sin sesión iniciada. Por eso pi muestra «No models available» y agy, su pantalla de login. Lo que importa es el marco: pestañas, cabeceras, rejilla y panel Agentes, que los monta la propia app. El título del ticket es el de un ticket real.
- **Resolución de ventana:** 1600×1025.

## Problemas ya detectados (para priorizar)

1. **El panel Agentes recorta sus etiquetas:** en la tarjeta del agente, el badge de rol y el de estado se salen por la derecha («Orquestador» y «🚀 Ar…», «Delega…»). Con 240 px de ancho no caben el nombre, el rol y el estado en una línea.
2. **Información vacía en la tarjeta del orquestador:** «Git Worktree: - commits · - ficheros» aparece aunque no haya datos.
3. **La identidad del agente se repite en tres sitios:** pestaña, cabecera del panel y tarjeta del panel Agentes. ¿Qué papel tiene cada uno?
4. **Barra de sesión:** el título largo ocupa casi todo; el chip «…» y el del comando `docker exec` quedan cortados.
5. **Tarjeta del kanban:**
   - mucho texto monoespaciado con el mismo peso (repo, agente y estado, issue), sin jerarquía clara;
   - la rama apenas se lee («feat/gh-agentic…»);
   - el pie «Haz clic para abrir sesión y consola» se repite en todas las tarjetas.
6. **Iconografía mezclada:** los estados vacíos usan emoji (📋 ⚡ ✓) y el resto de la interfaz, SVG.
7. **Densidad de Ajustes:** mucho texto explicativo en mayúsculas pequeñas y párrafos largos; se lee como documentación más que como un panel de control.
8. **Color:** el verde de Running se parece al teal de la marca (`bond_teal`). Hay que confirmar que estados y marca no se confunden.

## Preguntas para la revisión

- ¿El kanban debe priorizar el título del ticket o el estado del agente? Hoy el estado queda muy abajo en la tarjeta.
- ¿Cómo debería verse un agente **oculto** (sigue vivo pero sin pestaña)? Hoy el panel solo dice «Oculto · sigue vivo» en la fila.
- ¿Debe el panel Agentes mostrar más cosas (actividad, la pregunta pendiente…) o ser solo una lista para saltar a cada agente?
- PESTAÑAS frente a PANELES: ¿es claro el conmutador del panel o debería estar en la barra de pestañas?
- Tema claro: ¿tiene suficiente contraste y carácter, o es solo el oscuro invertido?
