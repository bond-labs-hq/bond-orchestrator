# bond en herdr-app: tokens y diferencias

La app toma la guía de estilo de la web de bond (`bond/site/.vitepress/theme/style.css`,
«PRD Sistema de Color y Tokens», claro y oscuro) y el logo rediseñado
(`bondv2/bondfinallogo.png`), adaptados a lo que permite herdr-app: temas con colores con
nombre, mods con `theme()`, imágenes SVG con `image()`. Sin HTML ni CSS.

## Dónde se cambia cada cosa

| Qué | Fichero |
| --- | --- |
| Colores (claro y oscuro) | `app/themes/bond-light.json` y `app/themes/bond-dark.json`: esta tabla, en JSON |
| Qué color usa cada parte (columna, franja, contador) | `brand.js` de cada mod (copias idénticas): `stateColor`, con fallback a los nombres de herdr |
| Tamaños, radios, textos | `UI` en `brand.js` |
| Logo | `app/brand/*.svg` (isotipo y wordmark, claro y oscuro; `bond-app.svg` es el icono del lanzador) |
| Fuentes y tema del layout | raíz de `app/layouts/bond.json` (`theme`, `font`, `ui_font`) |

Tras cambiar algo: `npm run app:install` (hot reload en la ventana). Si cambias un color de
esta tabla, cambia también la fila de aquí: `npm run test:ui` comprueba que coinciden y que el
texto sigue en AA (4,5:1).

## Mapeo de tokens

Cada fila: el nombre en herdr-app, su valor en claro y en oscuro (lo que hay en los temas), y
de qué token de la web sale. `bond_*` son nombres propios del tema (herdr-app los pasa a
`theme()` tal cual); con otro tema, los mods usan el nombre de herdr que se indica.

| herdr-app | claro | oscuro | web (claro / oscuro) | notas |
| --- | --- | --- | --- | --- |
| `background` | `#ffffff` | `#0b0f17` | blanco de VitePress / `--vp-c-bg` | terminal, tarjetas e inputs (ver diferencia 3) |
| `foreground` | `#0f172a` | `#f8fafc` | slate-900 del CTA claro / `--vp-c-text-1` | texto principal |
| `canvas` | `#f1f5f9` | `#0b0f17` | slate-100 / `--vp-c-bg` | detrás de las columnas y los paneles |
| `chrome` | `#f8fafc` | `#0f172a` | slate-50 / `--vp-c-bg-alt` | barras, columnas, paneles laterales |
| `surface` | `#ffffff` | `#111827` | blanco / `--vp-c-bg-soft` | tarjetas |
| `popover` | `#ffffff` | `#161f30` | blanco / `--bond-c-surface-terminal-bar` | diálogos y popups |
| `raised` | `#f1f5f9` | `#1e293b` | slate-100 / botón alt oscuro `#1e293b` | botones, contadores |
| `hover` | `#0f172a0d` | `#ffffff0f` | — | velo al pasar el ratón |
| `selected` | `#0284c71f` | `#10e5c226` | `--vp-c-brand-soft` | filtro activo, panel abierto |
| `border` | `#e2e8f0` | `#ffffff14` | `--bond-c-border` | `rgba(255,255,255,.08)` = alfa `14` |
| `input` | `#cbd5e1` | `#ffffff26` | borde del botón alt (claro `#cbd5e1` / oscuro `rgba(255,255,255,.15)`) | borde de inputs y botones |
| `ring` | `#0284c7` | `#06b6d4` | `--bond-c-brand` claro / `--vp-c-card-hover-border` | |
| `muted` | `#334155` | `#94a3b8` | texto del botón alt claro / `--vp-c-text-2` | texto secundario |
| `dim` | `#5b6b80` | `#8391a7` | `--vp-c-text-3` (`#64748b`) | aclarado/oscurecido para AA (diferencia 2) |
| `accent` | `#0369a1` | `#10e5c2` | `--bond-c-brand-hover` / `--bond-c-brand` | diferencia 1 |
| `accent_foreground` | `#ffffff` | `#0b0f17` | — | texto sobre el acento |
| `solid` | `#0f172a` | `#10e5c2` | CTA primario claro / teal del degradado del CTA | botón primario (diferencia 4) |
| `solid_foreground` | `#ffffff` | `#0b0f17` | texto del CTA | |
| `working` | `#0f766e` | `#10e5c2` | teal (`#0d9488` del degradado, oscurecido) / `--bond-teal` | agente trabajando, «credencial guardada» |
| `blocked` | `#b91c1c` | `#f87171` | rojo `#ef4444` de la guía, ajustado a AA | errores y peligro |
| `done` | `#0369a1` | `#38bdf8` | `--bond-c-brand-hover` / azul de los enlaces oscuros | |
| `idle` | `#5b6b80` | `#8391a7` | = `dim` | |
| `unknown` | `#5b6b80` | `#8391a7` | = `dim` | |
| `bond_teal` | `#0d9488` | `#10e5c2` | `--bond-teal` (claro: teal del degradado claro) | |
| `bond_cyan` | `#0284c7` | `#06b6d4` | `--bond-cyan` / `--bond-c-brand` claro | |
| `bond_indigo` | `#4f46e5` | `#6366f1` | `--bond-indigo` | |
| `bond_ready` | `#64748b` | `#94a3b8` | slate (sin color de estado en la web) | columna Ready (fallback `idle`) |
| `bond_running` | `#0284c7` | `#06b6d4` | `--bond-cyan` / marca clara | columna Running (fallback `working`) |
| `bond_verifying` | `#4f46e5` | `#818cf8` | `--bond-indigo` (indigo-400 del degradado oscuro) | columna Verifying (fallback `accent`) |
| `bond_pr_ready` | `#059669` | `#10b981` | verde `#10b981` (punto de terminal) | columna PR Ready (fallback `done`) |
| `bond_blocked` | `#b45309` | `#f59e0b` | ámbar `#f59e0b` (punto de terminal) | columna Blocked (fallback `blocked`) |
| `bond_failed` | `#dc2626` | `#ef4444` | rojo `#ef4444` (punto de terminal) | columna Failed (fallback `blocked`) |

Los colores de estado solo se usan como relleno (puntos, franjas, bordes de columna): se exige
3:1 contra el fondo (WCAG 1.4.11), no 4,5:1. Los ANSI de la terminal siguen la misma paleta
(slate, rojo, verde, ámbar, azul, indigo, cyan; el teal de marca es el cyan brillante en oscuro).

## Logo

- Isotipo: dos chevrones redibujados sobre el PNG (proporciones medidas), con un degradado
  horizontal por chevrón con los colores muestreados del logo: en claro, de marino `#01216a` a
  cyan `#02d0f9`; en oscuro, de índigo `#3443fb` a cyan `#00f2fd`.
- Wordmark: «bond» en letras geométricas redondeadas (un solo path); marino `#012368` en claro y
  `#f8fafc` en oscuro.
- La barra de título elige la versión por la luminancia del tema que se muestre (`isDark`), así
  que también acierta con otros temas.

## Diferencias que se han tenido que salvar

1. **Acento claro `#0369a1`, no `#0284c7`.** La marca clara de la web (`--bond-c-brand`) da
   4,1:1 como texto pequeño sobre blanco; en la app el acento colorea texto (enlaces de PR), así
   que se usa el tono hover de la guía (`--bond-c-brand-hover`, 5,9:1). `#0284c7` se queda para
   `ring`, `bond_cyan` y `bond_running`, que no son texto.
2. **Gris terciario más claro en oscuro.** `--vp-c-text-3` (`#64748b`) da 3,9:1 sobre `#0b0f17`;
   en la app es texto secundario de las tarjetas, así que `dim` es `#8391a7` (4,6:1 sobre
   `raised`, el peor fondo). En claro, `#5b6b80` en vez de `#64748b` para llegar a 4,5:1 sobre
   `canvas`.
3. **Terminal clara en el tema claro.** La web pinta la terminal siempre oscura
   (`--bond-c-surface-terminal: #0b0f17` también en claro). En herdr-app el fondo de la terminal
   es `background`, el mismo de tarjetas e inputs, así que en claro va blanco. Para una terminal
   oscura en claro habría que cambiar `background` y los ANSI de `bond-light.json`.
4. **Sin degradados en la interfaz.** El CTA oscuro de la web es un degradado índigo→teal y el
   título un degradado en el texto; herdr-app no tiene degradados en texto ni en los colores del
   tema. El botón primario es teal liso (`solid`) y el degradado vive solo en el logo (SVG).
5. **Sin transparencias `rgba`.** Los tokens con alfa pasan a hex con alfa (`#ffffff14`).
6. **Dos ficheros de tema.** Un tema de herdr-app es un solo modo; un fichero con `{light, dark}`
   se ignora sin avisar (comprobado con herdr-app 0.1.15). Por eso hay `bond-light` y `bond-dark`, y
   el layout los une con `"theme": {"light": "bond-light", "dark": "bond-dark"}`, que sigue la
   apariencia del sistema. Aparecen en el selector de temas de todos los layouts; si la persona
   elige otro tema en el selector, gana el suyo (los mods siguen funcionando con los fallbacks).
7. **Tipografía.** La web usa Inter para la interfaz y JetBrains Mono para el código. JetBrains
   Mono viene con herdr-app (es la fuente de la terminal); para la interfaz se usa Geist, que
   también viene con ella. Inter es OFL y podría ir en `fonts/` de un mod si se quiere igualar.
8. **Sombras, animaciones y hover con elevación** de la web no se trasladan: herdr-app dibuja la
   sombra de diálogos y popups él mismo.

## Lo que no se puede cambiar desde el layout

- **Icono de la ventana, de la barra de tareas y del lanzador de herdr-app.** Salen de
  `herdr-app.desktop` (`Icon=herdr-app`, `StartupWMClass=herdr-app`), que es de herdr-app.
  `npm run app:install -- --launcher` añade un lanzador propio «bond» con el icono de bond
  (`bond-app.desktop`), sin tocar el de herdr-app. Al abrir la ventana, el escritorio la asocia por
  su clase o `app_id` (`herdr-app`) con `herdr-app.desktop`, así que en la barra de tareas sigue
  saliendo el icono de herdr-app. Cambiarlo exige editar ficheros de herdr-app, y no se hace.
- **Pantallas propias de herdr-app** (bienvenida, ajustes, novedades, paleta): llevan su logo y
  no son mods del layout.
- **El selector de temas** puede poner otro tema encima del de bond; es decisión de la persona.
