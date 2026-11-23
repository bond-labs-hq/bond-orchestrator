# Spike: bond dentro del contenedor del runner (plan de imagen P4, criterio 1)

Probado el 2026-11-19 en `bond-app-runner:p5` (imagen con `AGENTS=agy,pi`), contenedor
desecho `bond-spike`, con un repo git mínimo (`/workspace/spike` con `.bond/bond.toml`:
`agents = ["pi"]`, `default_agent = "pi"`).

## Qué hace `bond tui` dentro del contenedor

Fuera de Herdr, `bond tui` **arranca su propio servidor herdr y engancha la interfaz**
(ayuda oficial). Dentro del contenedor del run real, el terminal del agente YA está
dentro del servidor herdr-core de la máquina hc (`docker exec … herdr-core connect`), así
que bond usa ese servidor: crea el workspace `w1` con el agente en la pane `w1:p1` — que
es exactamente la forma que el orquestador ya mira (`pane_id === 'w1:p1'`) para el estado
del board.

## Resultado del arranque no interactivo

Con HOME del usuario `runner` (el del contenedor) y cwd en el repo:

```
bond tui --agent pi -- "responde SOLO: hola"
```

- Bond **no pregunta nada**: si la config del repo está desfasada corre `bond sync` solo,
  crea el workspace y lanza el agente. El encargo viaja tal cual: la pane ejecuta
  `pi 'responde SOLO: hola'` (los args tras `--` van al agente como primer mensaje;
  para el modelo: `-- --model provider/id`).
- Sin credenciales de provider el agente falla con error — esperado; el viaje del encargo
  quedó probado.

## Condiciones para cero interacción

1. **Versión de bond**: la fijada en la imagen (`1.15.0`) **no tiene comando `tui`**.
   Existe desde `1.16.4` (package npm con scope `@jmanuelcorral/bond`). P4 sube el pin.
2. **Fiar la carpeta en pi y agy**: pi pregunta «Trust project folder?» la primera vez. Resuelto
   horneando/inyectando `~/.pi/agent/trust.json` con el workdir (`/workspace` ya está en
   la imagen actual). En agy, la confianza de carpetas se persiste en
   `~/.gemini/antigravity-cli/settings.json` bajo `"trustedWorkspaces": ["/workspace", "/workspace/repo"]`,
   y el onboarding en `~/.gemini/antigravity-cli/cache/onboarding.json` con
   `{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":true,"onboardingComplete":true}`,
   ambos horneados automáticamente por `runner/setup.sh` al instalar agy.
3. **Repo con `.bond/bond.toml`**: llega **por git** con el clone del workdir. Si no lo
   tiene, bond ofrece `bond init` (interactivo) → el lanzador no debe usar bond en repos
   sin bond hasta que haya flag para eso.
4. **Config de máquina bond** (`~/.bond/config.toml` con `[update] auto=false`) y la
   integración de herdr-pi (lo que pinta la barra de estado `« bond … wR:p2 …`): se hornea
   en el build con `bond setup --yes` como el usuario `runner` (`bond doctor` lista eso
   como pendiente sin setup). El aviso de actualización no bloqueó el arranque.
5. **Terminal con tamaño real**: con un pseudo-PTY de tamaño cero `hc` se niega a enganchar
   («zero-sized grid»). En el run real el terminal hc del orquestador tiene tamaño, OK.
6. **Riesgo abierto**: en el spike (root) apareció un pop-up de primer uso del cliente hc
   («this is a mouse-first terminal… ↵ continue»). No apareció en la corrida como `runner`
   con attach en `/workspace`. Confirmar en el e2e de P5; si aparece, hornear el estado de
   primer uso de hc o subir el pin de hc (imagen 0.1.17 vs 0.1.21 de escritorio).

## Manifiesto

Con `--with-bond`, `/opt/runner-agents` lista además `bond <versión>` (formato `pkg=bond
version=…`, junto a `pkg=supi`, que ya estaba). Sin bond en la imagen, el lanzador P5 cae
al agente pelado (fallback).

## Desviaciones registradas (P4)

- **Descarga**: el pin se instala del package npm con scope `@jmanuelcorral/bond@<v>`
  (integridad verificada por npm), no del tarball de la release; es la distribución oficial
  con scope (el `bond` de npm sin scope es otro proyecto — D-H). `ARG BOND_VERSION` vacío
  usa el pin de `versions.env`.
- **Anti-claves**: la imagen no hornea proveedores de pi (el rebuild del wizard no manda
  `config_dir`): las claves viajan solo por la inyección por run (D-E), así que es
  imposible que acaben en la imagen. Un generador «estado del wizard → config_dir sin
  claves» con validación explícita queda como mejora futura.

## Evidencia e2e (P5, 2026-11-19)

Imagen `bond-app-runner:p6` (AGENTS=agy,pi, bond 1.16.4). Run `run-20261119T155317-fff97b`
(ticket contra `jmanuelcorral/bond-app-sandbox-2`, repo con `.bond/bond.toml`):

- Proceso en el contenedor: `node /usr/local/bin/bond tui --agent pi -- --model
  llamaswap/… <encargo>` — el encargo viajó completo al agente sin interacción.
- `hc read bond-run-…/t1` (desde el host) muestra el header de bond (skills, prompts,
  extensions del repo sincronizados) y la barra de estado:
  `bond 🤖 gru@w1:p1 📁 repo 🌿 feat/… 🧠 <modelo> off` + `📊 4% 💰 ↑0↓0 🕐 ⚡ 📝 ✅❌`.
- El board ve el terminal como `agent: bond`, `state: live` (extensión herdr-agent-state
  instalada por `bond setup` en la imagen).
- En repos **sin** `.bond/bond.toml` (p. ej. `fluzo-labs/fluzo`) el sondeo del orquestador
  falla y el run lanza el agente pelado como antes (fallback, criterio 3).
- Nota sin efecto en P5: el modelo de sugerencias `qwen3.5-2b` no admite tools (400);
  para trabajar de verdad hay que elegir en el ticket un modelo con tools
  (p. ej. `llamaswap/flash-halogen`).
