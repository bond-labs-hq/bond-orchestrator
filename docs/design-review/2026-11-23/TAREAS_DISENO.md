# Plan de Tareas y Ajustes de Diseño · bond-app

> **Fecha:** 2026-11-23  
> **Referencia:** [README.md de la revisión de diseño](file:///home/jose/gitrepos/bond-app/docs/design-review/2026-11-23/README.md) · [TOKENS.md](file:///home/jose/gitrepos/bond-app/app/brand/TOKENS.md)  
> **Framework:** `gpui-kit` (herdr-app) — layouts flexbox, sin CSS complejo, sin recorte por border-radius padre, tipografías Geist y JetBrains Mono.

Este documento desglosa todas las tareas técnicas y de diseño necesarias para implementar las mejoras acordadas en la revisión de interfaz de **bond-app**. Está organizado por componentes y orden de prioridad para que cualquier desarrollador o agente pueda abordar los cambios paso a paso de forma independiente.

---

## Índice de Tareas

1. [Paso 1: Refactorización visual de las tarjetas del Kanban](#paso-1-refactorización-visual-de-las-tarjetas-del-kanban)
2. [Paso 2: Ergonomía y resolución de desbordamientos en el Panel Agentes](#paso-2-ergonomía-y-resolución-de-desbordamientos-en-el-panel-agentes)
3. [Paso 3: Barra de sesión, barra de pestañas y conmutador PESTAÑAS/PANELES](#paso-3-barra-de-sesión-barra-de-pestañas-y-conmutador-pestañaspaneles)
4. [Paso 4: Unificación de iconografía (sustitución de emojis por SVG)](#paso-4-unificación-de-iconografía-sustitución-de-emojis-por-svg)
5. [Paso 5: Rediseño y reducción de densidad en el Panel de Ajustes](#paso-5-rediseño-y-reducción-de-densidad-en-el-panel-de-ajustes)
6. [Paso 6: Ajustes de tema claro y diferenciación de color de marca vs. estado](#paso-6-ajustes-de-tema-claro-y-diferenciación-de-color-de-marca-vs-estado)
7. [Paso 7: Verificación, tests de UI y contraste WCAG](#paso-7-verificación-tests-de-ui-y-contraste-wcag)

---

## Paso 1: Refactorización visual de las tarjetas del Kanban

- **Ficheros implicados:**
  - [app/mods/bond-board/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-board/main.js) (método `card(card)` alrededor de las líneas 730–877)
  - [app/mods/bond-board/brand.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-board/brand.js)

### Tareas concretas:
- [ ] **1.1. Jerarquía tipográfica (Geist vs. JetBrains Mono):**
  - Configurar el **título del ticket** en `Geist` (`UI.fontSans`), tamaño `14px`, peso `semibold` y color `foreground`. Permitir hasta 2 líneas antes de elipsis.
  - Configurar el **mensaje de diagnóstico** (`motivo:`) en `Geist` (`UI.fontSans`), `11px`, peso normal, garantizando lectura natural frente al aspecto de stacktrace.
  - Reservar estrictamente `JetBrains Mono` (`UI.fontFamily`) para identificadores técnicos: nombre de rama git (`feat/xxx`), repositorios (`org/repo`), identificadores de issue/PR (`#42`), métricas de tiempo (`⏱ 12m`) y coste (`$0.45`).
- [ ] **1.2. Reestructurar la anatomía de la tarjeta:**
  - **Fila 1 (Cabecera):**
    - Chip de estado compacto con borde y color semántico (`working`, `waiting`, `done`, `blocked`).
    - Chip secundario para la rama git si existe.
    - Menú de acciones `⋯` anclado a la derecha con hover sutil.
  - **Fila 2 (Título):** Título legible en Geist 14px.
  - **Fila 3 (Agente y Métricas):**
    - Elevar la posición del agente justo debajo del título.
    - Fila horizontal unificada: a la izquierda icono + nombre del agente (`🤖 gru · pi`), a la derecha métricas (`⏱ 12m · $0.45`).
  - **Fila 4 (Bloque de diagnóstico condicional):**
    - Mostrar el contenedor de `motivo:` únicamente si el estado es `waiting` o `error`.
    - Añadir borde de aviso del color del estado (`bond_waiting` o `bond_error`) y fondo ligeramente tintado.
  - **Fila 5 (Metadatos de repositorios / PR):**
    - Chips discretos en mono 11px al pie de la tarjeta.
- [ ] **1.3. Eliminar el footer estático:**
  - Suprimir la línea repetitiva de texto *«Haz clic para abrir sesión y consola»* / *«Haz clic para lanzar»*.
  - Garantizar cursor interactivo (`cursor_pointer`) y respuesta al hover (`s.bg(t.hover)`).

---

## Paso 2: Ergonomía y resolución de desbordamientos en el Panel Agentes

- **Ficheros implicados:**
  - [app/mods/bond-agents/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-agents/main.js)
  - [app/mods/bond-agents/brand.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-agents/brand.js)

### Tareas concretas:
- [ ] **2.1. Resolver desbordamiento de badges en ancho fijo (240px):**
  - Dividir la cabecera de la tarjeta del agente en 2 filas compactas:
    - *Fila A:* `[Icono] Nombre (ej. gru)` a la izquierda, y tiempo activo / rama a la derecha.
    - *Fila B:* Badge de rol compacto (ej. `Orq` o corona/estrella) junto al chip de estado (ej. `🚀 Arrancando`, `● En curso`, `Te necesita`).
- [ ] **2.2. Ocultar filas de worktree vacías:**
  - Añadir condición estricta de renderizado: si `worktree` no tiene datos o contadores son nulos/vacíos (`- commits · - ficheros`), no renderizar la fila `Git Worktree:` en el orquestador.
- [ ] **2.3. Rediseño del agente «Oculto»:**
  - Sustituir la leyenda ambigua «Oculto · sigue vivo» por:
    - Icono de visibilidad tachado (ojo tachado o icono de terminal atenuado).
    - Tarjeta en estado atenuado (`dim` u opacidad al 70%).
    - Acción explícita de toggle: botón `[ Mostrar panel ]` / `[ Ocultar ]` con tooltip explicativo («El proceso sigue activo en segundo plano»).
- [ ] **2.4. Tarjeta de agente en estado «Te necesita» (Waiting):**
  - Si un delegado o el orquestador entra en estado de espera, mostrar un bloque destacado con las 1–2 líneas de la pregunta o bloqueo.
  - Añadir botón de acción rápida `[ Atender ]` o `[ Enfocar ]` para conmutar directamente a ese panel/pestaña.
- [ ] **2.5. Retirar el conmutador PESTAÑAS / PANELES del panel lateral:**
  - Eliminar el control de la cabecera de `bond-agents` para reubicarlo en la zona de pestañas/sesión (ver Paso 3).

---

## Paso 3: Barra de sesión, barra de pestañas y conmutador PESTAÑAS/PANELES

- **Ficheros implicados:**
  - [app/mods/bond-titlebar/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-titlebar/main.js)
  - [app/mods/bond-tabs/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-tabs/main.js)
  - [app/mods/bond-pane/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-pane/main.js)
  - [app/layouts/bond.json](file:///home/jose/gitrepos/bond-app/app/layouts/bond.json)

### Tareas concretas:
- [ ] **3.1. Reubicación del selector PESTAÑAS vs. PANELES:**
  - Mover el selector fuera del panel lateral y ubicarlo en el extremo derecho de la barra de pestañas de agentes (o en la barra de sesión).
  - Implementar formato *segmented control* compacto: `[ ≡ Pestañas | ⊞ Rejilla ]`.
- [ ] **3.2. Optimización de la barra de sesión (evitar solapes de título):**
  - Limitar el título del ticket con `max-width` y elipsis tipográfica.
  - Añadir tooltip nativo para mostrar el título completo al hacer hover.
  - Compactar el chip del comando `docker exec`: sustituir el string completo por un botón compacto `[ >_ docker ]` o icono de copiar comando, ahorrando más de 120px horizontales.
- [ ] **3.3. Clarificar la identidad del agente según la superficie:**
  - **Pestaña (`bond-tabs`):** Solo navegación. `[Icono] Nombre` (ej. `gru`, `kevin`) + dot de atención cuando requiera respuesta. La cruz `×` oculta el panel sin matar el contenedor.
  - **Cabecera de panel (`bond-pane`):** Contexto inmediato. `[Icono] Nombre · Programa (Directorio de trabajo)` y acciones de panel (dividir, maximizar, ocultar).
  - **Panel lateral Agentes (`bond-agents`):** Supervisión global y estado de todos los procesos del run (activos, ocultos y delegaciones).

---

## Paso 4: Unificación de iconografía (sustitución de emojis por SVG)

- **Ficheros implicados:**
  - [app/mods/bond-board/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-board/main.js) (estados vacíos de columnas kanban)
  - [app/mods/bond-agents/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-agents/main.js) (estados vacíos y chips)
  - [app/mods/bond-settings/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-settings/main.js)

### Tareas concretas:
- [ ] **4.1. Reemplazo de emojis en estados vacíos:**
  - Sustituir `📋` (Ready vacío), `⚡` (Running vacío), `✓` (Finished vacío) por iconos vectoriales SVG monocromáticos del set de `herdr-app` o assets de marca.
  - Aplicar color `dim` o `muted` a los iconos para que actúen como ilustración de fondo sutil sin competir con las tarjetas activas.
- [ ] **4.2. Iconos de estado en chips:**
  - Unificar los indicadores de estado en tarjetas y cabeceras usando puntos coloreados (status dots) o SVGs estándar consistentes en lugar de emojis en texto (ej. reemplazar `🚀 Arrancando` por `[dot] Arrancando` o icono de spin nativo).

---

## Paso 5: Rediseño y reducción de densidad en el Panel de Ajustes

- **Ficheros implicados:**
  - [app/mods/bond-settings/main.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-settings/main.js)
  - [app/mods/bond-settings/brand.js](file:///home/jose/gitrepos/bond-app/app/mods/bond-settings/brand.js)

### Tareas concretas:
- [ ] **5.1. Jerarquía estilo «Ajustes de escritorio»:**
  - Sustituir la estructura densa de manual técnico por filas de opciones limpias:
    - Izquierda: `[Nombre de la opción]` en peso regular/medium y `[Estado actual / Valor]` en tamaño secundario.
    - Derecha: `[Botón de acción]` compacto (`Reconectar`, `Configurar`, `Copiar`, `Reconstruir`).
- [ ] **5.2. Agrupación por secciones:**
  - Organizar en bloques visuales con títulos en Title Case:
    1. *Orquestador* (conexión, puerto, acciones de reinicio/arranque).
    2. *GitHub CLI* (estado de sesión gh, token, permisos).
    3. *Modelos y Agentes* (credenciales de pi, agy, Claude, etc.).
    4. *Entorno Docker* (estado de imágenes, rebuild).
- [ ] **5.3. Eliminación de párrafos extensos y mayúsculas pequeñas:**
  - Trasladar las descripciones largas a tooltips contextuales (`?`) o subtítulos de una sola línea en texto `muted` (11px).

---

## Paso 6: Ajustes de tema claro y diferenciación de color de marca vs. estado

- **Ficheros implicados:**
  - [app/themes/bond-dark.json](file:///home/jose/gitrepos/bond-app/app/themes/bond-dark.json)
  - [app/themes/bond-light.json](file:///home/jose/gitrepos/bond-app/app/themes/bond-light.json)
  - [app/brand/TOKENS.md](file:///home/jose/gitrepos/bond-app/app/brand/TOKENS.md)

### Tareas concretas:
- [ ] **6.1. Separación de `bond_teal` (marca) y `bond_running` (verde de estado):**
  - Reservar `bond_teal` (`#10b981` / `#0d9488`) estrictamente para elementos de identidad (logo de bond, badge de versión, pantallas de bienvenida).
  - Usar la paleta semántica estándar de `herdr` para el estado `Running` (emerald `#34d399` / `#047857`) asegurando que ningún estado de ejecución compita visualmente con la identidad de marca.
- [ ] **6.2. Jerarquía de capas en tema claro (`bond-light`):**
  - Dado que `gpui-kit` no cuenta con sombras CSS complejas, establecer separación por capas tonales neutras:
    - Fondo de ventana / Canvas: `canvas` `#f1f5f9` (slate-100).
    - Fondo de columnas kanban / paneles: `chrome` `#f8fafc` (slate-50).
    - Superficie de tarjetas: `surface` `#ffffff` con borde definido `#e2e8f0`.
- [ ] **6.3. Tintado suave de tarjetas activas en tema claro:**
  - Para los estados `Running` y `Waiting`, aplicar un tinte de fondo muy sutil (equivalente a 5–8% de opacidad del color de estado) además del borde, mejorando el reconocimiento inmediato en entornos luminosos sin sobrecargar el contraste.

---

## Paso 7: Verificación, tests de UI y contraste WCAG

- **Ficheros implicados:**
  - [tests/ui/brand.test.ts](file:///home/jose/gitrepos/bond-app/tests/ui/brand.test.ts)
  - [tests/ui/mods.test.ts](file:///home/jose/gitrepos/bond-app/tests/ui/mods.test.ts)

### Tareas concretas:
- [ ] **7.1. Ejecución de suite de tests:**
  - Ejecutar: `npx tsx --test tests/ui/brand.test.ts tests/ui/mods.test.ts`
  - Validar que ningún cambio en los tokens rompe las aserciones de atributos de herdr o esquemas de tema.
- [ ] **7.2. Auditoría de contraste WCAG AA:**
  - Verificar que todo texto sobre fondos teñidos en modo claro y oscuro cumple el ratio mínimo de contraste (≥ 4.5:1 para texto normal, ≥ 3:1 para texto grande y badges).
- [ ] **7.3. Validación visual en ventana a 1600×1025:**
  - Verificar que el panel de Agentes en 240px no produce elipsis no deseadas en los nuevos chips en 2 filas.
  - Verificar que las tarjetas con títulos largos y bloques de `motivo:` mantienen proporciones estables en columnas con scroll.
