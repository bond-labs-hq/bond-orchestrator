#!/usr/bin/env bash
# runner/setup.sh — instalador de agentes del runner de bond-app (P1).
#
# Instala en un Debian bookworm-slim (base de la imagen del runner) los CLIs de los
# agentes elegidos, más `gh` (repo apt oficial de GitHub) y `azure-cli` + la extensión
# `azure-devops` (repo apt oficial de Microsoft), y monta en el home del usuario
# `runner` la config por agente que se le pase con --config y, opcionalmente,
# credenciales con --credentials.
#
# SEGURIDAD
#   - Los valores de las credenciales NUNCA se loguean ni viajan por args de comando.
#   - Una imagen construida con --credentials es un secreto local (D-A): nunca
#     subirla a un registry.
#   - La config horneada no lleva secretos; si hay config horneada y config inyectada
#     por run (D7/D8), la inyectada por stdin sigue teniendo prioridad en el run.
#
# MECANISMOS VERIFICADOS (D-C, 2026-11-19):
#   - copilot: npm oficial @github/copilot (Node 22+); autentica por variables de
#     entorno (COPILOT_GITHUB_TOKEN/GH_TOKEN/GITHUB_TOKEN) o por el fallback de `gh`
#     autenticado; sin formato documentado de fichero de token
#     (docs.github.com «Authenticating GitHub Copilot CLI»). Con GH_TOKEN,
#     «gh auth login --with-token» cubre a copilot.
#   - agy (Antigravity CLI): instalador oficial de Google (binario único, sha512
#     verificado, sin pin de versión: siempre la última del manifiesto oficial; la
#     versión real queda en el manifiesto). Config:
#     ~/.gemini/antigravity-cli/settings.json. Credenciales solo por keyring/OAuth o
#     GEMINI_API_KEY en el entorno; sin fichero de credenciales offline
#     (antigravity.google/docs «Authenticate») → sigue con la inyección por stdin.
#   - codex: auth.json con OPENAI_API_KEY en ~/.codex; config en ~/.codex/config.toml.
#   - claude: settings.json en ~/.claude; token de larga duración de «claude setup-token»
#     (un año, solo inferencia) en ~/.claude/oauth-token (0600). La CLI no lo lee de un
#     fichero: un envoltorio sustituye a `claude` en el PATH y la arranca con
#     CLAUDE_CODE_OAUTH_TOKEN solo en su proceso (decisión 2026-11-23, matiza D7). La
#     sesión de «claude auth login» (~/.claude/.credentials.json) no sirve en los runs:
#     su refreshToken rota y es de un solo uso (spike del plan bond-app-claude-agente).
#   - azure-cli: repo apt de packages.microsoft.com soporta bookworm
#     (learn.microsoft.com «Install the Azure CLI on Linux»).
#
# Excepciones a la regla «sin credenciales en la imagen» (D8): la horneada con
# --credentials es la excepción acotada por D-A/D-E; el flujo por defecto (opción A)
# no la usa.
#
# Uso:
#   setup.sh --agents pi,copilot [--config DIR] [--credentials FICHERO]
# Variables de entorno (para pruebas; en producción se usan los valores por defecto):
#   RUNNER_HOME (=/home/runner)  RUNNER_USER (=runner)  MANIFEST_PATH (=/opt/runner-agents)
#   VERSIONS_FILE (=junto a este script)  SETUP_DRY_RUN (=0; 1: no instala CLIs ni
#   agentes; valida y copia config/credenciales locales igualmente; «gh auth login»
#   solo se ejecuta si gh ya está en el PATH)

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SUPPORTED_AGENTS=(pi claude codex copilot agy)
SUPPORTED_JOINED="${SUPPORTED_AGENTS[0]}"
for _s in "${SUPPORTED_AGENTS[@]:1}"; do SUPPORTED_JOINED="$SUPPORTED_JOINED, $_s"; done
RUNNER_HOME="${RUNNER_HOME:-/home/runner}"
RUNNER_USER="${RUNNER_USER:-runner}"
MANIFEST_PATH="${MANIFEST_PATH:-/opt/runner-agents}"
VERSIONS_FILE="${VERSIONS_FILE:-${SCRIPT_DIR}/versions.env}"
DRY_RUN="${SETUP_DRY_RUN:-0}"

log() { printf 'setup.sh: %s\n' "$*"; }
die() { printf 'setup.sh: ERROR: %s\n' "$*" >&2; exit 1; }
mask() { printf 'setup.sh: %s (valor no registrado)\n' "$*"; }

usage() {
  cat <<'EOF'
Uso: setup.sh --agents pi,copilot [--config DIR] [--credentials FICHERO] [--skip-gh] [--skip-az] [--with-bond]
                [--tools esenciales,busqueda,shell] [--apt-extra paquete1,paquete2]
  --agents LISTA        agentes a instalar, separados por comas (pi, claude, codex, copilot, agy)
  --config DIR          config por agente (subcarpeta por agente, un fichero cada una; sin secretos)
  --credentials FICHERO fichero 0600 con GH_TOKEN/CLAUDE_TOKEN/CODEX_TOKEN (opcional; ver credentials.example.env)
  --skip-gh             no instalar gh (por defecto, sí se instala)
  --skip-az             no instalar azure-cli + extensión azure-devops (por defecto, sí se instala)
  --with-bond           instala bond (pin BOND_VERSION de versions.env) y deja su config de
                        máquina hecha para el usuario runner (D-H/D-I; ver runner/SPIKE-BOND.md)
  --tools LISTA         grupos de herramientas de developer, separados por comas:
                        esenciales, busqueda, shell, python, go, rust, java, dotnet, js, db, cloud, docker,
                        contexto (rtk y headroom: ahorro de contexto de los agentes)
                        (cloud incluye azure-cli: anula --skip-az)
  --apt-extra LISTA     paquetes apt de Debian adicionales, separados por comas
EOF
}

# --- Ficheros de config soportados por agente: «fichero|ruta-relativa-al-home|formato»
config_spec() {
  case "$1" in
    pi) echo "models.json|.pi/agent/models.json|json" ;;
    claude) echo "settings.json|.claude/settings.json|json" ;;
    codex) echo "config.toml|.codex/config.toml|toml" ;;
    copilot) echo "config.json|.copilot/config.json|json" ;;
    agy) echo "settings.json|.gemini/antigravity-cli/settings.json|json" ;;
    *) return 1 ;;
  esac
}

# --- Parseo de argumentos -------------------------------------------------------
AGENTS_RAW=""
CONFIG_DIR=""
CRED_FILE=""
SKIP_GH=0
SKIP_AZ=0
WITH_BOND=0
TOOLS_RAW=""
APT_EXTRA_RAW=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --agents) [ $# -ge 2 ] || die "--agents necesita un valor (p. ej. --agents pi,copilot)"
      AGENTS_RAW="$2"; shift 2 ;;
    --config) [ $# -ge 2 ] || die "--config necesita un directorio"
      CONFIG_DIR="$2"; shift 2 ;;
    --credentials) [ $# -ge 2 ] || die "--credentials necesita un fichero"
      CRED_FILE="$2"; shift 2 ;;
    --skip-gh) SKIP_GH=1; shift ;;
    --skip-az) SKIP_AZ=1; shift ;;
    --with-bond) WITH_BOND=1; shift ;;
    --tools) [ $# -ge 2 ] || die "--tools necesita un valor (p. ej. --tools esenciales,shell)"
      TOOLS_RAW="$2"; shift 2 ;;
    --apt-extra) [ $# -ge 2 ] || die "--apt-extra necesita un valor (p. ej. --apt-extra graphviz)"
      APT_EXTRA_RAW="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "opción desconocida: $1 (usa --help)" ;;
  esac
done

[ -n "$AGENTS_RAW" ] || { usage >&2; die "falta --agents (lista separada por comas)"; }

# Lista pedida → AGENTS_ordered (sin duplicados, sin espacios)
IFS=',' read -r -a REQUESTED <<< "$AGENTS_RAW"
AGENTS_ordered=()
for a in "${REQUESTED[@]}"; do
  [ -n "$a" ] || die "lista de agentes vacía o con entradas vacías: '$AGENTS_RAW'"
  known=0
  for s in "${SUPPORTED_AGENTS[@]}"; do [ "$a" = "$s" ] && known=1 && break; done
  [ "$known" -eq 1 ] || die "agente no soportado: '$a' (soportados: $SUPPORTED_JOINED)"
  for p in "${AGENTS_ordered[@]}"; do [ "$p" = "$a" ] && die "agente duplicado en --agents: '$a'"; done
  AGENTS_ordered+=("$a")
done
[ "${#AGENTS_ordered[@]}" -gt 0 ] || die "lista de agentes vacía"

# Grupos de herramientas (plan bond-app-ajustes-imagen P2). El catálogo de la API
# (src/runner/tool-catalog.ts) tiene la misma lista; un test las mantiene iguales.
SUPPORTED_TOOLS=(esenciales busqueda shell python go rust java dotnet js db cloud docker contexto)
TOOLS_ordered=()
if [ -n "$TOOLS_RAW" ]; then
  IFS=',' read -r -a REQ_TOOLS <<< "$TOOLS_RAW"
  for t in "${REQ_TOOLS[@]}"; do
    [ -n "$t" ] || die "lista de herramientas con entradas vacías: '$TOOLS_RAW'"
    known=0
    for s in "${SUPPORTED_TOOLS[@]}"; do [ "$t" = "$s" ] && known=1 && break; done
    [ "$known" -eq 1 ] || die "grupo de herramientas no soportado: '$t' (soportados: ${SUPPORTED_TOOLS[*]})"
    for p in "${TOOLS_ordered[@]}"; do [ "$p" = "$t" ] && die "grupo duplicado en --tools: '$t'"; done
    TOOLS_ordered+=("$t")
  done
fi
APT_EXTRA=()
if [ -n "$APT_EXTRA_RAW" ]; then
  IFS=',' read -r -a REQ_APT <<< "$APT_EXTRA_RAW"
  for pkg in "${REQ_APT[@]}"; do
    # Nombres de paquete Debian: minúsculas, dígitos y + - . (nada de opciones ni rutas).
    [[ "$pkg" =~ ^[a-z0-9][a-z0-9+.-]{1,62}$ ]] || die "paquete apt no válido en --apt-extra: '$pkg'"
    APT_EXTRA+=("$pkg")
  done
fi

tool_requested() {
  local want="$1" t
  for t in "${TOOLS_ordered[@]}"; do [ "$t" = "$want" ] && return 0; done
  return 1
}
# cloud trae azure-cli: con él, --skip-az no aplica.
tool_requested cloud && SKIP_AZ=0

agent_requested() {
  local want="$1" a
  for a in "${AGENTS_ordered[@]}"; do [ "$a" = "$want" ] && return 0; done
  return 1
}

# --- Versiones fijadas ----------------------------------------------------------
[ -f "$VERSIONS_FILE" ] || die "no encuentro $VERSIONS_FILE"
# shellcheck source=/dev/null
. "$VERSIONS_FILE"
pin_for() {
  case "$1" in
    pi) echo "$PI_VERSION" ;;
    claude) echo "$CLAUDE_VERSION" ;;
    codex) echo "$CODEX_VERSION" ;;
    copilot) echo "$COPILOT_VERSION" ;;
    agy) echo "$AGY_VERSION" ;;
  esac
}

# --- Utilidades ------------------------------------------------------------------
am_root() { [ "$(id -u)" -eq 0 ]; }
runner_account_exists() { [ -n "$RUNNER_USER" ] && id -u "$RUNNER_USER" >/dev/null 2>&1; }

# Ejecuta una orden como el usuario runner con su HOME (si aplica; si no, tal cual).
as_runner() {
  if am_root && runner_account_exists && [ "$(id -un)" != "$RUNNER_USER" ]; then
    runuser -u "$RUNNER_USER" -- env HOME="$RUNNER_HOME" "$@"
  else
    "$@"
  fi
}

chown_if_runner() {
  if am_root && runner_account_exists; then
    chown "$RUNNER_USER:$RUNNER_USER" "$@"
  fi
}

ensure_python3() {
  if ! command -v python3 >/dev/null 2>&1; then
    if [ "$DRY_RUN" = "1" ]; then
      die "python3 es necesario para validar config y no está disponible (modo dry-run)"
    fi
    am_root || die "python3 es necesario para validar la config; ejecuta setup.sh como root"
    log "instalando python3 (necesario para validar la config)"
    apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 >/dev/null
  fi
}

validate_json() {
  local f="$1"
  if ! command -v node >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
    ensure_python3
  fi
  if command -v node >/dev/null 2>&1; then
    node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" \
      || die "JSON inválido: $f"
  else
    python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$f" \
      || die "JSON inválido: $f"
  fi
}

validate_toml() {
  local f="$1"
  ensure_python3
  python3 -c 'import sys,tomllib; tomllib.load(open(sys.argv[1],"rb"))' "$f" \
    || die "TOML inválido: $f"
}

# --- Validación de --config (antes de instalar nada: sin efectos secundarios) -----
[ -z "$CONFIG_DIR" ] || { [ -d "$CONFIG_DIR" ] || die "--config no es un directorio: $CONFIG_DIR"; }

declare -A CONFIG_SRC=() CONFIG_DEST=() CONFIG_HASH=()
if [ -n "$CONFIG_DIR" ]; then
for f in "$CONFIG_DIR"/*; do
  [ -e "$f" ] || die "--config está vacía: $CONFIG_DIR"
  # único fichero suelto admitido: la documentación de la plantilla (sin config)
  [ "$(basename "$f")" = "README.md" ] && [ -f "$f" ] && continue
  [ -d "$f" ] || die "--config admite solo subcarpetas por agente; fichero suelto: $f"
  agent="$(basename "$f")"
  spec="$(config_spec "$agent" 2>/dev/null)" || die "--config: agente desconocido: '$agent' (soportados: $SUPPORTED_JOINED)"
  agent_requested "$agent" || die "--config: '$agent' no está en la lista de --agents (sin entrada)"
  src_rel="${spec%%|*}"; rest="${spec#*|}"; dest_rel="${rest%%|*}"; kind="${rest##*|}"
  src="$f/$src_rel"
  [ -f "$src" ] || die "--config/$agent: falta el fichero '$src_rel' (esperado: $src)"
  extra="$(find "$f" -mindepth 1 ! -name "$src_rel" -print -quit)"
  [ -z "$extra" ] || die "--config/$agent: solo se admite '$src_rel' (sorprendente: $extra)"
  case "$kind" in
    json) validate_json "$src" ;;
    toml) validate_toml "$src" ;;
  esac
  CONFIG_SRC[$agent]="$src"
  CONFIG_DEST[$agent]="$RUNNER_HOME/$dest_rel"
done
fi

# --- Validación de --credentials --------------------------------------------------
[ -z "$CRED_FILE" ] || {
  [ -f "$CRED_FILE" ] || die "--credentials no es un fichero: $CRED_FILE"
  mode="$(stat -c '%a' "$CRED_FILE")"
  [ "$mode" = "600" ] || die "credenciales deben tener permisos 0600 (tiene $mode): chmod 600 $CRED_FILE"
}

# --- Instalación de CLIs de sistema (gh + azure-cli) ------------------------------
install_system_deps() {
  if [ "$DRY_RUN" = "1" ]; then return 0; fi
  am_root || die "instalar dependencias requiere root"
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends curl ca-certificates gnupg dpkg >/dev/null
  rm -rf /var/lib/apt/lists/*
}

install_gh() {
  if [ "$SKIP_GH" = "1" ]; then GH_STATE="skipped"; log "gh omitido por --skip-gh"; return 0; fi
  GH_STATE="yes"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría gh (repo apt oficial de GitHub)"; return 0; fi
  am_root || die "instalar gh requiere root"
  local keyring=/usr/share/keyrings/githubcli-archive-keyring.gpg
  [ -f "$keyring" ] || curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o "$keyring"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$keyring] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
  apt-get update -qq && apt-get install -y -qq gh >/dev/null
  log "gh instalado: $(gh --version | head -n1)"
}

install_az() {
  if [ "$SKIP_AZ" = "1" ]; then AZ_STATE="skipped"; log "azure-cli omitido por --skip-az"; return 0; fi
  AZ_STATE="yes"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría azure-cli + extensión azure-devops"; return 0; fi
  am_root || die "instalar azure-cli requiere root"
  local keyring=/etc/apt/keyrings/microsoft.gpg
  mkdir -p /etc/apt/keyrings
  [ -f "$keyring" ] || curl -sLS https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor > "$keyring"
  chmod go+r "$keyring"
  # shellcheck disable=SC1091
  . /etc/os-release
  {
    echo "Types: deb"
    echo "URIs: https://packages.microsoft.com/repos/azure-cli/"
    echo "Suites: ${VERSION_CODENAME}"
    echo "Components: main"
    echo "Architectures: $(dpkg --print-architecture)"
    echo "Signed-by: $keyring"
  } > /etc/apt/sources.list.d/azure-cli.sources
  apt-get update -qq
  if [ -n "${AZURE_CLI_VERSION:-}" ]; then
    apt-get install -y -qq "azure-cli=${AZURE_CLI_VERSION}-1~${VERSION_CODENAME}" >/dev/null
  else
    apt-get install -y -qq azure-cli >/dev/null
  fi
  if ! az extension list --query "[].name" -o tsv 2>/dev/null | grep -qx azure-devops; then
    az extension add --name azure-devops >/dev/null
  fi
  log "azure-cli instalado: $(az --version 2>/dev/null | head -n1 || echo '?')"
  az devops -h >/dev/null || die "az devops no responde tras instalar la extensión"
}

# --- Instalación de agentes --------------------------------------------------------
npm_install_agent() {
  local agent="$1" pkg="$2" ver="$3"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría $agent@$ver (npm $pkg@$ver)"; return 0; fi
  command -v npm >/dev/null 2>&1 || die "$agent se instala con npm y npm no está en el PATH"
  npm install -g --registry=https://registry.npmjs.org "$pkg@$ver" >/dev/null
  npm cache clean --force >/dev/null 2>&1 || true
  log "agente instalado: $agent@$ver"
}

install_agents() {
  for a in "${AGENTS_ordered[@]}"; do
    case "$a" in
      pi) npm_install_agent pi '@earendil-works/pi-coding-agent' "$PI_VERSION" ;;
      claude) install_claude ;;
      codex) install_codex ;;
      copilot) install_copilot ;;
      agy) install_agy ;;
    esac
  done
}

# supi: sugerencias de prompt para pi (D-J del plan de la imagen). Solo con pi en la
# lista; el supi/config.json que bond-app inyecta por run es inerte sin este paquete.
install_supi() {
  agent_requested pi || return 0
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría supi@$SUPI_VERSION (npm @mrclrchtr/supi-prompt-suggestions)"; SUPI_DONE=1; return 0; fi
  command -v npm >/dev/null 2>&1 || die "supi se instala con npm y npm no está en el PATH"
  npm install -g --registry=https://registry.npmjs.org "@mrclrchtr/supi-prompt-suggestions@$SUPI_VERSION" >/dev/null
  npm cache clean --force >/dev/null 2>&1 || true
  SUPI_DONE=1
  log "supi instalado: @$SUPI_VERSION (sugerencias de prompt para pi)"
}

# bond: el harness que lanzará el agente (D-G). Se instala con npm (@bond-labs-hq/bond),
# con la versión fijada en versions.env
# (1.16.4: antes no existe `bond tui`). Además de la CLI, deja la config de máquina del
# usuario runner horneada: `bond setup --yes` (integraciones de Herdr y skills, que son
# lo que pinta la barra de estado del agente) y [update] auto=false (D-I: nada de
# actualizaciones sorpresa en un contenedor; el pin lo manda la imagen).
install_bond() {
  [ "$WITH_BOND" = "1" ] || return 0
  [ -n "${BOND_VERSION:-}" ] || die "--with-bond necesita BOND_VERSION en $VERSIONS_FILE"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría bond@$BOND_VERSION (npm @bond-labs-hq/bond) + «bond setup --yes»"; BOND_DONE=1; return 0; fi
  command -v npm >/dev/null 2>&1 || die "bond se instala con npm y npm no está en el PATH"
  local have
  have="$(bond --version 2>/dev/null || true)"
  if [ "$have" = "$BOND_VERSION" ]; then
    log "bond ya presente: $have"
  else
    log "instalando bond@$BOND_VERSION (npm @bond-labs-hq/bond)"
    npm install -g --registry=https://registry.npmjs.org "@bond-labs-hq/bond@$BOND_VERSION" >/dev/null
    npm cache clean --force >/dev/null 2>&1 || true
    [ "$(bond --version 2>/dev/null)" = "$BOND_VERSION" ] || die "bond instalado pero «bond --version» no responde $BOND_VERSION"
  fi
  # Config de máquina no interactiva (escribe en el HOME del usuario runner).
  as_runner bond setup --yes --no-suggestions >/dev/null || die "bond setup --yes falló"
  local conf="$RUNNER_HOME/.bond/config.toml"
  if [ -f "$conf" ] && ! grep -q '^\[update\]' "$conf"; then
    printf '\n[update]\nauto = false\n' >> "$conf"
  fi
  chown_if_runner "$conf"
  BOND_DONE=1
  log "bond instalado: $(bond --version) (config de máquina lista)"
}

install_agy() {
  # P2/P3: Hornear onboarding y trustedWorkspaces para evitar prompts interactivos iniciales
  local agy_dir="$RUNNER_HOME/.gemini/antigravity-cli"
  install -d -m 0700 "$agy_dir/cache"
  printf '{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":true,"onboardingComplete":true}\n' > "$agy_dir/cache/onboarding.json"
  chmod 0644 "$agy_dir/cache/onboarding.json"

  if [ ! -f "$agy_dir/settings.json" ]; then
    printf '{\n  "trustedWorkspaces": [\n    "/workspace",\n    "/workspace/repo"\n  ]\n}\n' > "$agy_dir/settings.json"
    chmod 0644 "$agy_dir/settings.json"
  fi
  chown_if_runner "$RUNNER_HOME/.gemini" "$agy_dir" "$agy_dir/cache" "$agy_dir/cache/onboarding.json" "$agy_dir/settings.json"

  if [ "$DRY_RUN" = "1" ]; then log "dry-run: instalaría agy (instalador oficial; sin pin de versión)"; return 0; fi
  local bindir=/usr/local/bin
  if [ -x "$bindir/agy" ]; then log "agy ya presente en $bindir/agy"; return 0; fi
  # Instalador oficial de Google: binario único con sha512 verificado contra su
  # manifiesto; siempre la última versión (D-C). El paso final «agy install» solo
  # toca perfiles de shell y no es crítico (|| true del propio script oficial).
  curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir "$bindir" >/dev/null
  log "agy instalado: $(agy --version 2>/dev/null | head -n1 || echo '?')"
}

# claude: la CLI por npm (versión fijada) y un envoltorio en su sitio del PATH que la arranca
# con el token de ~/.claude/oauth-token, si existe, solo en ese proceso. Nada se hornea con
# secretos: el token llega por run (stdin) o, como excepción D-A, con --credentials.
install_claude() {
  npm_install_agent claude '@anthropic-ai/claude-code' "$CLAUDE_VERSION"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: envolvería claude para leer ~/.claude/oauth-token"; return 0; fi
  local entry real
  entry="$(command -v claude)" || die "claude instalado pero no está en el PATH"
  real="$(readlink -f "$entry")"
  [ -n "$real" ] && [ "$real" != "$entry" ] || die "no encuentro el binario real de claude tras $entry"
  rm -f "$entry"
  cat > "$entry" <<WRAP
#!/bin/sh
# bond-app (runner/setup.sh): claude con el token de «claude setup-token» que bond-app
# inyecta por stdin en ~/.claude/oauth-token (0600). La variable existe solo en este
# proceso y sus hijos; nunca en docker -e, argumentos ni la imagen.
t="\${HOME}/.claude/oauth-token"
if [ -z "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && [ -r "\$t" ]; then
  CLAUDE_CODE_OAUTH_TOKEN="\$(cat "\$t")"
  export CLAUDE_CODE_OAUTH_TOKEN
fi
exec "$real" "\$@"
WRAP
  chmod 0755 "$entry"
  log "claude envuelto: $entry → $real"
}

# claude sin preguntas al arrancar: onboarding hecho, confianza en las carpetas de los runs,
# sin la confirmación de --dangerously-skip-permissions, sin auto-update (la versión la
# fija la imagen) y sin sugerencias de prompt: claude escribe en gris una propuesta en su
# caja de entrada y quien lee la pantalla (pi al delegar, hc read) la toma por texto real. Se combina con el settings.json que traiga --config, sin pisarlo.
# hasCompletedOnboarding y projects.<dir>.hasTrustDialogAccepted no están documentados:
# verificados con claude 2.1.328 (spike del plan bond-app-claude-agente).
bake_claude() {
  agent_requested claude || return 0
  install -d -m 0700 "$RUNNER_HOME/.claude"
  chown_if_runner "$RUNNER_HOME/.claude"
  CLAUDE_STATE="$RUNNER_HOME/.claude.json" CLAUDE_SETTINGS="$RUNNER_HOME/.claude/settings.json" node -e '
const fs = require("fs");
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return {}; } };
const state = read(process.env.CLAUDE_STATE);
state.hasCompletedOnboarding = true;
state.projects = state.projects || {};
for (const dir of ["/workspace", "/workspace/repo", "/workspace/hub"]) {
  state.projects[dir] = { ...(state.projects[dir] || {}), hasTrustDialogAccepted: true };
}
fs.writeFileSync(process.env.CLAUDE_STATE, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
const settings = read(process.env.CLAUDE_SETTINGS);
if (!settings.theme) settings.theme = "dark";
settings.skipDangerousModePermissionPrompt = true;
// Sin pedir permisos aunque lo arranque un delegado sin --dangerously-skip-permissions.
settings.permissions = { ...(settings.permissions || {}), defaultMode: "bypassPermissions" };
settings.promptSuggestionEnabled = false;
settings.env = { ...(settings.env || {}), DISABLE_AUTOUPDATER: "1" };
fs.writeFileSync(process.env.CLAUDE_SETTINGS, JSON.stringify(settings, null, 2) + "\n", { mode: 0o644 });
' || die "no se pudo hornear la configuración de claude"
  chmod 0600 "$RUNNER_HOME/.claude.json"
  chmod 0644 "$RUNNER_HOME/.claude/settings.json"
  chown_if_runner "$RUNNER_HOME/.claude.json" "$RUNNER_HOME/.claude/settings.json"
  log "claude horneado: onboarding, confianza en /workspace, sin confirmación de bypass, auto-update ni sugerencias"
}

# --- Herramientas de developer (--tools / --apt-extra) -------------------------------
# Paquetes apt de cada grupo (Debian bookworm). Lo que no está en apt se descarga con
# versión y sha256 fijados en versions.env.
tool_apt_packages() {
  case "$1" in
    esenciales) echo "ripgrep fd-find jq tree less file zip unzip xz-utils patch sqlite3 make build-essential python3 python3-venv python3-pip" ;;
    busqueda) echo "shellcheck" ;;
    shell) echo "zsh fzf bat git" ;;
    js) echo "unzip" ;;
    db) echo "postgresql-client redis-tools" ;;
    cloud) echo "unzip" ;;
    *) echo "" ;;
  esac
}

# La arquitectura de la imagen (amd64 o arm64: un Mac con Apple Silicon construye arm64).
# Cada descarga elige su fichero y su sha256 con ella; una arquitectura sin sumas se rechaza.
IMAGE_ARCH="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
case "$IMAGE_ARCH" in amd64|arm64) ;; *) die "arquitectura no soportada para las herramientas: $IMAGE_ARCH (solo amd64 y arm64)" ;; esac
# arch_pick <valor amd64> <valor arm64>
arch_pick() { if [ "$IMAGE_ARCH" = arm64 ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }

# Descarga $1 en $2 y comprueba su sha256 ($3); nunca deja un fichero sin verificar.
fetch_verified() {
  local url="$1" dest="$2" sum="$3"
  curl -fsSL --retry 4 --retry-delay 2 --retry-all-errors -o "$dest" "$url" || die "no se pudo descargar $url"
  echo "$sum  $dest" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$dest"; die "sha256 no coincide: $url"; }
}

# Clona un repo en un commit fijado (git verifica el contenido por el hash del commit).
clone_pinned() {
  local url="$1" dest="$2" commit="$3"
  git init -q "$dest"
  git -C "$dest" fetch -q --depth 1 "$url" "$commit" || die "no se pudo traer $url@$commit"
  git -C "$dest" -c advice.detachedHead=false checkout -q FETCH_HEAD
  [ "$(git -C "$dest" rev-parse HEAD)" = "$commit" ] || die "$url no está en el commit fijado $commit"
  rm -rf "$dest/.git"
}

install_tool_shell() {
  ln -sf /usr/bin/batcat /usr/local/bin/bat
  local tmp; tmp="$(mktemp -d)"
  fetch_verified "https://github.com/dandavison/delta/releases/download/${DELTA_VERSION}/git-delta_${DELTA_VERSION}_${IMAGE_ARCH}.deb" "$tmp/delta.deb" "$(arch_pick "$DELTA_SHA256" "$DELTA_SHA256_ARM64")"
  dpkg -i "$tmp/delta.deb" >/dev/null
  fetch_verified "https://github.com/starship/starship/releases/download/${STARSHIP_VERSION}/starship-$(arch_pick x86_64 aarch64)-unknown-linux-musl.tar.gz" "$tmp/starship.tgz" "$(arch_pick "$STARSHIP_SHA256" "$STARSHIP_SHA256_ARM64")"
  tar -xzf "$tmp/starship.tgz" -C /usr/local/bin starship
  rm -rf "$tmp"
  # oh-my-zsh compartido y de solo lectura en /opt; cada usuario lo carga desde su .zshrc.
  rm -rf /opt/oh-my-zsh
  clone_pinned https://github.com/ohmyzsh/ohmyzsh.git /opt/oh-my-zsh "$OHMYZSH_COMMIT"
  clone_pinned https://github.com/zsh-users/zsh-autosuggestions.git /opt/oh-my-zsh/custom/plugins/zsh-autosuggestions "$ZSH_AUTOSUGGESTIONS_COMMIT"
  clone_pinned https://github.com/zsh-users/zsh-syntax-highlighting.git /opt/oh-my-zsh/custom/plugins/zsh-syntax-highlighting "$ZSH_SYNTAX_HIGHLIGHTING_COMMIT"
  # zsh es solo para quien abre una shell (botón Shell): la shell de runner sigue siendo
  # bash, porque los agentes ejecutan sus comandos con $SHELL y claude copia su config.
  local rc="$RUNNER_HOME/.zshrc"
  if [ ! -f "$rc" ]; then
    cat > "$rc" <<'ZSHRC'
# bond-app (runner/setup.sh, grupo «shell»): oh-my-zsh fijado en /opt, sin autoactualizar.
export ZSH=/opt/oh-my-zsh
export ZSH_CACHE_DIR="$HOME/.cache/oh-my-zsh"
mkdir -p "$ZSH_CACHE_DIR"
ZSH_THEME=""
zstyle ':omz:update' mode disabled
DISABLE_AUTO_UPDATE=true
# Sin el plugin fzf: busca sus atajos en /usr/share/doc, que la imagen slim no trae.
plugins=(git zsh-autosuggestions zsh-syntax-highlighting)
source "$ZSH/oh-my-zsh.sh"
command -v starship >/dev/null && eval "$(starship init zsh)"
alias cat='bat --paging=never --style=plain'
ZSHRC
    chmod 0644 "$rc"
    chown_if_runner "$rc"
  fi
  if command -v git >/dev/null && as_runner git config --global --get core.pager >/dev/null 2>&1; then :; else
    as_runner git config --global core.pager delta || true
    as_runner git config --global interactive.diffFilter "delta --color-only" || true
  fi
}

install_tool_rust() {
  local tmp; tmp="$(mktemp -d)"
  fetch_verified "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/$(arch_pick x86_64 aarch64)-unknown-linux-gnu/rustup-init" "$tmp/rustup-init" "$(arch_pick "$RUSTUP_SHA256" "$RUSTUP_SHA256_ARM64")"
  chmod 0755 "$tmp/rustup-init"
  chown_if_runner "$tmp" "$tmp/rustup-init"
  # En el home de runner (cargo install escribe ahí); los proxies van al PATH del sistema.
  as_runner "$tmp/rustup-init" -y --no-modify-path --profile minimal --default-toolchain stable >/dev/null
  rm -rf "$tmp"
  local b
  for b in "$RUNNER_HOME"/.cargo/bin/*; do ln -sf "$b" "/usr/local/bin/$(basename "$b")"; done
}

install_tool_java() {
  local keyring=/etc/apt/keyrings/adoptium.gpg
  mkdir -p /etc/apt/keyrings
  [ -f "$keyring" ] || curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public | gpg --dearmor > "$keyring"
  chmod go+r "$keyring"
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "deb [signed-by=$keyring] https://packages.adoptium.net/artifactory/deb ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/adoptium.list
  apt-get update -qq && apt-get install -y -qq --no-install-recommends temurin-21-jdk maven >/dev/null
}

install_tool_dotnet() {
  local keyring=/etc/apt/keyrings/microsoft.gpg
  mkdir -p /etc/apt/keyrings
  [ -f "$keyring" ] || curl -sLS https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor > "$keyring"
  chmod go+r "$keyring"
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "deb [arch=${IMAGE_ARCH} signed-by=$keyring] https://packages.microsoft.com/debian/${VERSION_ID}/prod ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/microsoft-prod.list
  apt-get update -qq && apt-get install -y -qq --no-install-recommends dotnet-sdk-10.0 >/dev/null
}

# Docker en el run (plan bond-app-ajustes-imagen P4): el motor y sus plugins del repo apt
# oficial de Docker (firmado), la CLI de devcontainers fijada, y runner en el grupo docker.
# dockerd solo arranca en los runs que lo piden (entrypoint.sh con BOND_DIND=1, contenedor
# --privileged); en los demás el binario está pero no hay demonio ni permisos para él.
install_tool_docker() {
  local keyring=/etc/apt/keyrings/docker.asc
  mkdir -p /etc/apt/keyrings
  [ -f "$keyring" ] || curl -fsSL https://download.docker.com/linux/debian/gpg -o "$keyring"
  chmod go+r "$keyring"
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$keyring] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq && apt-get install -y -qq --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin iptables >/dev/null
  command -v npm >/dev/null 2>&1 || die "la CLI de devcontainers se instala con npm y npm no está en el PATH"
  npm install -g --registry=https://registry.npmjs.org "@devcontainers/cli@$DEVCONTAINERS_CLI_VERSION" >/dev/null
  npm cache clean --force >/dev/null 2>&1 || true
  if runner_account_exists; then usermod -aG docker "$RUNNER_USER"; fi
}

# «Ahorro de contexto»: rtk (binario OSS verificado) y headroom (uv, para todo el sistema:
# /opt, con su Python; sin el extra [ml], que trae PyTorch).
install_tool_contexto() {
  local tmp triple
  tmp="$(mktemp -d)"
  triple="$(arch_pick x86_64 aarch64)-unknown-linux-musl"
  fetch_verified "https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/rtk-oss-${triple}.tar.gz" "$tmp/rtk.tgz" "$(arch_pick "$RTK_SHA256" "$RTK_SHA256_ARM64")"
  tar -xzf "$tmp/rtk.tgz" -C "$tmp" && install -m 0755 "$tmp/rtk" /usr/local/bin/rtk
  rm -rf "$tmp"
  command -v uv >/dev/null 2>&1 || install_tool_group python
  UV_TOOL_DIR=/opt/uv-tools UV_TOOL_BIN_DIR=/usr/local/bin UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    uv tool install --quiet --python 3.13 "headroom-ai[proxy,mcp]==${HEADROOM_VERSION}" >/dev/null \
    || die "no se pudo instalar headroom-ai ${HEADROOM_VERSION}"
  chmod -R a+rX /opt/uv-tools /opt/uv-python
  # Pre-descarga Kompress (modelo ONNX + tokenizer ModernBERT, con SHAs fijados en headroom)
  # para que el proxy funcione en modo offline (HEADROOM_OFFLINE=1) dentro del run.
  as_runner env HEADROOM_TELEMETRY=off HEADROOM_BEACON=off DO_NOT_TRACK=1 \
    /opt/uv-tools/headroom-ai/bin/python -c \
    "from headroom.transforms.kompress_compressor import warm_kompress_model; assert warm_kompress_model(), 'kompress warmup failed'" \
    >/dev/null || die "no se pudo pre-descargar Kompress"
}

install_tool_group() {
  local tmp
  case "$1" in
    esenciales)
      ln -sf /usr/bin/fdfind /usr/local/bin/fd
      fetch_verified "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${IMAGE_ARCH}" /usr/local/bin/yq "$(arch_pick "$YQ_SHA256" "$YQ_SHA256_ARM64")"
      chmod 0755 /usr/local/bin/yq ;;
    busqueda)
      command -v npm >/dev/null 2>&1 || die "ast-grep se instala con npm y npm no está en el PATH"
      npm install -g --registry=https://registry.npmjs.org "@ast-grep/cli@$AST_GREP_VERSION" >/dev/null
      npm cache clean --force >/dev/null 2>&1 || true ;;
    shell) install_tool_shell ;;
    python)
      tmp="$(mktemp -d)"
      local uv_triple; uv_triple="$(arch_pick x86_64 aarch64)-unknown-linux-gnu"
      fetch_verified "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_triple}.tar.gz" "$tmp/uv.tgz" "$(arch_pick "$UV_SHA256" "$UV_SHA256_ARM64")"
      tar -xzf "$tmp/uv.tgz" -C "$tmp"
      install -m 0755 "$tmp/uv-${uv_triple}/uv" "$tmp/uv-${uv_triple}/uvx" /usr/local/bin/
      rm -rf "$tmp" ;;
    go)
      tmp="$(mktemp -d)"
      fetch_verified "https://go.dev/dl/go${GO_VERSION}.linux-${IMAGE_ARCH}.tar.gz" "$tmp/go.tgz" "$(arch_pick "$GO_SHA256" "$GO_SHA256_ARM64")"
      rm -rf /usr/local/go && tar -xzf "$tmp/go.tgz" -C /usr/local
      ln -sf /usr/local/go/bin/go /usr/local/bin/go
      ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
      rm -rf "$tmp" ;;
    rust) install_tool_rust ;;
    java) install_tool_java ;;
    dotnet) install_tool_dotnet ;;
    js)
      corepack enable >/dev/null
      # pnpm y yarn bajados ya, en versiones fijadas: si no, corepack pregunta antes de
      # descargarlos la primera vez y un agente se quedaría esperando esa respuesta.
      as_runner env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack install -g "pnpm@$PNPM_VERSION" "yarn@$YARN_VERSION" >/dev/null
      tmp="$(mktemp -d)"
      local bun_dir; bun_dir="bun-linux-$(arch_pick x64 aarch64)"
      fetch_verified "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${bun_dir}.zip" "$tmp/bun.zip" "$(arch_pick "$BUN_SHA256" "$BUN_SHA256_ARM64")"
      unzip -q "$tmp/bun.zip" -d "$tmp"
      install -m 0755 "$tmp/${bun_dir}/bun" /usr/local/bin/bun
      ln -sf /usr/local/bin/bun /usr/local/bin/bunx
      rm -rf "$tmp" ;;
    db) ;;
    docker) install_tool_docker ;;
    contexto) install_tool_contexto ;;
    cloud)
      fetch_verified "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${IMAGE_ARCH}/kubectl" /usr/local/bin/kubectl "$(arch_pick "$KUBECTL_SHA256" "$KUBECTL_SHA256_ARM64")"
      chmod 0755 /usr/local/bin/kubectl
      tmp="$(mktemp -d)"
      fetch_verified "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_${IMAGE_ARCH}.zip" "$tmp/tf.zip" "$(arch_pick "$TERRAFORM_SHA256" "$TERRAFORM_SHA256_ARM64")"
      unzip -q "$tmp/tf.zip" -d "$tmp" && install -m 0755 "$tmp/terraform" /usr/local/bin/terraform
      rm -rf "$tmp" ;;
  esac
}

install_tools() {
  [ "${#TOOLS_ordered[@]}" -gt 0 ] || [ "${#APT_EXTRA[@]}" -gt 0 ] || return 0
  local pkgs=() t
  for t in "${TOOLS_ordered[@]}"; do
    # shellcheck disable=SC2207
    pkgs+=($(tool_apt_packages "$t"))
  done
  pkgs+=("${APT_EXTRA[@]}")
  if [ "$DRY_RUN" = "1" ]; then
    for t in "${TOOLS_ordered[@]}"; do log "dry-run: instalaría el grupo $t ($(tool_apt_packages "$t"))"; done
    [ "${#APT_EXTRA[@]}" -eq 0 ] || log "dry-run: instalaría de apt: ${APT_EXTRA[*]}"
    return 0
  fi
  am_root || die "instalar herramientas requiere root"
  if [ "${#pkgs[@]}" -gt 0 ]; then
    apt-get update -qq
    # shellcheck disable=SC2068
    apt-get install -y -qq --no-install-recommends $(printf '%s\n' "${pkgs[@]}" | sort -u) >/dev/null \
      || die "apt-get no pudo instalar: ${pkgs[*]}"
  fi
  for t in "${TOOLS_ordered[@]}"; do
    install_tool_group "$t"
    log "herramientas instaladas: $t"
  done
  rm -rf /var/lib/apt/lists/*
}

# codex y copilot sin preguntas al arrancar (plan bond-app-codex-copilot). Se combinan con
# la config que ya haya (la de --config, o la que deja «bond setup»), sin pisarla.
# «Ahorro de contexto», para los agentes de la imagen (como runner, en su config de usuario):
# el hook de rtk (reescribe los comandos de shell a «rtk <cmd>» y filtra su salida; pi, Claude
# Code, Codex, Copilot y Antigravity) y el MCP de headroom (pi, Claude Code y Codex) (comprimir y recuperar, en local: sin red, sin telemetría, sin tocar el token de
# ninguna suscripción). Lo que ya hubiera en esas configs se conserva.
bake_contexto() {
  tool_requested contexto || return 0
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: rtk init y el MCP de headroom para: ${AGENTS_ordered[*]}"; return 0; fi
  agent_requested claude && { as_runner rtk init --global --auto-patch </dev/null >/dev/null 2>&1 || log "aviso: rtk init para claude falló"; }
  agent_requested codex && { as_runner rtk init --global --codex </dev/null >/dev/null 2>&1 || log "aviso: rtk init para codex falló"; }
  agent_requested pi && { as_runner rtk init --agent pi --global </dev/null >/dev/null 2>&1 || log "aviso: rtk init para pi falló"; }
  agent_requested copilot && { as_runner rtk init --global --copilot </dev/null >/dev/null 2>&1 || log "aviso: rtk init para copilot falló"; }
  agent_requested agy && { as_runner rtk init --global --agent antigravity </dev/null >/dev/null 2>&1 || log "aviso: rtk init para agy falló"; }
  local want=""
  for a in pi claude codex; do agent_requested "$a" && want="$want $a"; done
  [ -n "$want" ] || return 0
  as_runner node -e "$HEADROOM_MCP_JS" "$want" || log "aviso: no se pudo añadir el MCP de headroom"
}

# El MCP de headroom en pi (~/.pi/agent/mcp.json), Claude Code (~/.claude.json) y Codex
# (~/.codex/config.toml, en su bloque), con el entorno que lo deja local y sin telemetría.
HEADROOM_MCP_JS='
const fs = require("fs"), path = require("path");
const home = process.env.HOME, want = process.argv[1].trim().split(/\s+/);
const env = { HEADROOM_TELEMETRY: "off", HEADROOM_BEACON: "off", HEADROOM_NO_SUBSCRIPTION_TRACKING: "1", HEADROOM_OFFLINE: "1", DO_NOT_TRACK: "1" };
const desc = "Comprime contexto grande (salidas JSON, logs, ficheros) antes de leerlo y recupera el original con su hash";
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return {}; } };
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, t, { mode: 0o600 }); fs.chmodSync(f, 0o600); };
if (want.includes("pi")) {
  const f = path.join(home, ".pi", "agent", "mcp.json"), j = readJson(f);
  j.mcpServers = { ...(j.mcpServers || {}), headroom: { command: "headroom", args: ["mcp", "serve"], env, exposure: "direct", description: desc, timeout: 60 } };
  write(f, JSON.stringify(j, null, 2) + "\n");
}
if (want.includes("claude")) {
  const f = path.join(home, ".claude.json"), j = readJson(f);
  j.mcpServers = { ...(j.mcpServers || {}), headroom: { type: "stdio", command: "headroom", args: ["mcp", "serve"], env } };
  write(f, JSON.stringify(j, null, 2) + "\n");
}
if (want.includes("codex")) {
  const f = path.join(home, ".codex", "config.toml");
  let t = ""; try { t = fs.readFileSync(f, "utf8"); } catch (e) {}
  const a = "# >>> bond-app headroom >>>", b = "# <<< bond-app headroom <<<";
  const i = t.indexOf(a), k = t.indexOf(b);
  if (i >= 0 && k > i) t = t.slice(0, i) + t.slice(k + b.length + 1);
  const envToml = Object.entries(env).map(([n, v]) => n + " = " + JSON.stringify(v)).join(", ");
  t = t.replace(/\n*$/, "\n") + [a, "[mcp_servers.headroom]", "command = \"headroom\"", "args = [\"mcp\", \"serve\"]", "env = { " + envToml + " }", b, ""].join("\n");
  write(f, t.replace(/^\n+/, ""));
}
'

bake_codex() {
  agent_requested codex || return 0
  install -d -m 0700 "$RUNNER_HOME/.codex"
  chown_if_runner "$RUNNER_HOME/.codex"
  CODEX_CONFIG="$RUNNER_HOME/.codex/config.toml" node -e '
const fs = require("fs");
const f = process.env.CODEX_CONFIG;
let t = ""; try { t = fs.readFileSync(f, "utf8"); } catch {}
// Las claves sueltas de TOML van antes de la primera tabla.
if (!/^check_for_update_on_startup\s*=/m.test(t)) t = "check_for_update_on_startup = false\n" + t;
if (!/^\[notice\]/m.test(t)) t += "\n[notice]\nhide_full_access_warning = true\n";
for (const dir of ["/workspace", "/workspace/repo", "/workspace/hub"]) {
  if (!t.includes(`[projects."${dir}"]`)) t += `\n[projects."${dir}"]\ntrust_level = "trusted"\n`;
}
fs.writeFileSync(f, t, { mode: 0o644 });
' || die "no se pudo hornear la configuración de codex"
  chmod 0644 "$RUNNER_HOME/.codex/config.toml"
  chown_if_runner "$RUNNER_HOME/.codex/config.toml"
  log "codex horneado: confianza en /workspace, sin comprobar actualizaciones ni aviso de acceso total"
}

bake_copilot() {
  agent_requested copilot || return 0
  install -d -m 0700 "$RUNNER_HOME/.copilot"
  chown_if_runner "$RUNNER_HOME/.copilot"
  COPILOT_SETTINGS="$RUNNER_HOME/.copilot/settings.json" node -e '
const fs = require("fs");
const f = process.env.COPILOT_SETTINGS;
let s = {}; try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
// Sin llavero en el contenedor: el token del login va a ~/.copilot/config.json sin preguntar.
s.storeTokenPlaintext = true;
s.trustedFolders = [...new Set([...(s.trustedFolders || []), "/workspace", "/workspace/repo", "/workspace/hub"])];
s.autoUpdate = false;
if (!s.banner) s.banner = "never";
fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n", { mode: 0o644 });
' || die "no se pudo hornear la configuración de copilot"
  chmod 0644 "$RUNNER_HOME/.copilot/settings.json"
  chown_if_runner "$RUNNER_HOME/.copilot/settings.json"
  log "copilot horneado: token en fichero, carpetas de confianza, sin autoactualizar ni banner"
}

# codex: la CLI por npm y un envoltorio que, en modo interactivo (sin subcomando), la arranca
# con --dangerously-bypass-hook-trust (bond le pone hooks y codex se para en «Hooks need
# review» cada vez que cambian) y --dangerously-bypass-approvals-and-sandbox, como el run
# principal; así vale también cuando lo lanza un delegado (bond-delegate lo arranca sin
# argumentos). Los subcomandos (login, exec…) van tal cual.
install_codex() {
  npm_install_agent codex '@openai/codex' "$CODEX_VERSION"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: envolvería codex (sin confirmar hooks)"; return 0; fi
  local entry real
  entry="$(command -v codex)" || die "codex instalado pero no está en el PATH"
  real="$(readlink -f "$entry")"
  [ -n "$real" ] && [ "$real" != "$entry" ] || die "no encuentro el binario real de codex tras $entry"
  rm -f "$entry"
  cat > "$entry" <<WRAP
#!/bin/sh
# bond-app (runner/setup.sh): codex interactivo sin pararse a confirmar los hooks de bond.
case "\${1:-}" in
  exec|e|review|login|logout|mcp|plugin|app-server|remote-control|completion|update|doctor|sandbox|debug|apply|a|queue|archive|delete|migrate-*|unarchive|cloud|exec-server|features|help|agents|-h|--help|-V|--version)
    exec "$real" "\$@" ;;
esac
# Lo mismo que lleva el run principal, también para los delegados (bond-delegate lo lanza
# sin argumentos): sin confirmar hooks ni pedir aprobaciones; el contenedor es el sandbox.
hooks=--dangerously-bypass-hook-trust
bypass=--dangerously-bypass-approvals-and-sandbox
for a in "\$@"; do
  [ "\$a" = "\$hooks" ] && hooks=
  [ "\$a" = "\$bypass" ] && bypass=
done
exec "$real" \$hooks \$bypass "\$@"
WRAP
  chmod 0755 "$entry"
  log "codex envuelto: $entry → $real"
}

# copilot: la CLI por npm y un envoltorio en su sitio del PATH que la arranca confiando en
# la carpeta del run (COPILOT_ALLOW_ALL=true exacto: su trustedFolders de settings.json no
# basta, sigue preguntando) y sin autoactualizarse. Solo en su proceso; nada secreto.
install_copilot() {
  npm_install_agent copilot '@github/copilot' "$COPILOT_VERSION"
  if [ "$DRY_RUN" = "1" ]; then log "dry-run: envolvería copilot (confianza en la carpeta, sin autoactualizar)"; return 0; fi
  local entry real
  entry="$(command -v copilot)" || die "copilot instalado pero no está en el PATH"
  real="$(readlink -f "$entry")"
  [ -n "$real" ] && [ "$real" != "$entry" ] || die "no encuentro el binario real de copilot tras $entry"
  rm -f "$entry"
  cat > "$entry" <<WRAP
#!/bin/sh
# bond-app (runner/setup.sh): copilot sin preguntar si confía en la carpeta del run y sin
# autoactualizarse (la versión la fija la imagen). Solo en este proceso y sus hijos.
: "\${COPILOT_ALLOW_ALL:=true}"
: "\${COPILOT_AUTO_UPDATE:=false}"
export COPILOT_ALLOW_ALL COPILOT_AUTO_UPDATE
exec "$real" "\$@"
WRAP
  chmod 0755 "$entry"
  log "copilot envuelto: $entry → $real"
}

version_of() {
  local agent="$1" ver
  if [ "$DRY_RUN" = "1" ]; then pin_for "$agent"; return 0; fi
  ver="$("$agent" --version 2>/dev/null | head -n1 | grep -oE '[0-9]+(\.[0-9A-Za-z-]+)+' | head -n1)" || ver=""
  if [ -n "$ver" ]; then echo "$ver"; else pin_for "$agent"; fi
}

# --- Copia de config ---------------------------------------------------------------
install_config() {
  for agent in "${!CONFIG_SRC[@]}"; do
    local src="${CONFIG_SRC[$agent]}" dest="${CONFIG_DEST[$agent]}"
    install -d -m 0700 "$(dirname "$dest")"
    chown_if_runner "$(dirname "$dest")"
    install -m 0644 "$src" "$dest"
    chown_if_runner "$dest"
    CONFIG_HASH[$agent]="$(sha256sum "$dest" | cut -d' ' -f1)"
    log "config instalada: $agent → $dest"
  done
}

# --- Credenciales -------------------------------------------------------------------
# Claves admitidas (ver credentials.example.env). Nunca se registran valores.
CRED_KEYS="GH_TOKEN CLAUDE_TOKEN CODEX_TOKEN"
CRED_REJECTED_KEYS="COPILOT_TOKEN AGY_TOKEN"

guard_cred_agent() {
  agent_requested "$1" || die "el fichero de credenciales trae $2 pero '$1' no está en --agents"
}

read_credentials() {
  GH_TOKEN_V="" CLAUDE_TOKEN_V="" CODEX_TOKEN_V=""
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    key="${line%%=*}"; value="${line#*=}"
    case " $CRED_REJECTED_KEYS " in
      *" $key "*) die "$key no tiene fichero de credenciales soportado (D-C): usa GH_TOKEN (cubre a copilot vía gh) o la inyección por stdin de bond-app (agy)" ;;
    esac
    case " $CRED_KEYS " in
      *" $key "*) printf -v "${key}_V" '%s' "$value" ;;
      *) die "clave desconocida en el fichero de credenciales: $key" ;;
    esac
    case "$value" in
      *[!A-Za-z0-9._=/+:-]*) die "caracteres no soportados en el valor de $key" ;;
    esac
  done < "$CRED_FILE"
}

write_token_file() {
  # write_token_file <ruta> <contenido> — 0600, del usuario runner.
  local dest="$1" content="$2"
  install -d -m 0700 "$(dirname "$dest")"
  chown_if_runner "$(dirname "$dest")"
  (umask 077 && printf '%s\n' "$content" > "$dest")
  chmod 0600 "$dest"
  chown_if_runner "$dest"
}

install_credentials() {
  CRED_WRITTEN=""
  [ -n "$CRED_FILE" ] || return 0
  read_credentials
  [ -z "$CODEX_TOKEN_V" ] || guard_cred_agent codex CODEX_TOKEN
  [ -z "$CLAUDE_TOKEN_V" ] || guard_cred_agent claude CLAUDE_TOKEN
  if [ -n "$GH_TOKEN_V" ]; then
    mask "autenticando gh con GH_TOKEN"
    if [ "$DRY_RUN" = "1" ] && ! command -v gh >/dev/null 2>&1; then
      log "dry-run: gh no disponible; no se ejecuta «gh auth login --with-token»"
    else
      # El token viaja por stdin de la orden; nunca por args ni se loguea.
      printf '%s' "$GH_TOKEN_V" | as_runner gh auth login --with-token \
        || die "gh auth login falló"
    fi
    CRED_WRITTEN="$CRED_WRITTEN gh"
  fi
  if [ -n "$CODEX_TOKEN_V" ]; then
    mask "escribiendo credenciales de codex"
    write_token_file "$RUNNER_HOME/.codex/auth.json" "{\"OPENAI_API_KEY\":\"$CODEX_TOKEN_V\"}"
    CRED_WRITTEN="$CRED_WRITTEN codex"
  fi
  if [ -n "$CLAUDE_TOKEN_V" ]; then
    mask "escribiendo credenciales de claude"
    write_token_file "$RUNNER_HOME/.claude/oauth-token" "$CLAUDE_TOKEN_V"
    CRED_WRITTEN="$CRED_WRITTEN claude"
  fi
}

# --- Manifiesto -----------------------------------------------------------------------
# Formato: comentario de cabecera + una línea por agente instalado:
#   agent=<nombre> version=<versión instalada o pin> config_sha256=<sha256|none> credentials=<yes|no>
# y una línea pkg=<paquete> ... por soporte no-agente instalado (supi); parseRunnerManifest
# solo lee las líneas agent=.
# Las líneas tool=<gh|az> installed=<yes|skipped> reflejan si las CLIs de sistema se
# instalaron u omitieron (--skip-gh/--skip-az).
write_manifest() {
  local tmp agent has_cred line
  tmp="$(mktemp "${MANIFEST_PATH}.XXXXXX")"
  {
    echo "# runner-agents — generado por runner/setup.sh (no editar)."
    echo "# agent=<nombre> version=<v> config_sha256=<sha256|none> credentials=<yes|no>"
    for agent in "${AGENTS_ordered[@]}"; do
      has_cred=no
      case " $CRED_WRITTEN " in *" $agent "*) has_cred=yes ;; esac
      line="agent=$agent version=$(version_of "$agent") config_sha256=${CONFIG_HASH[$agent]:-none} credentials=$has_cred"
      printf '%s\n' "$line"
    done
    if [ -n "${SUPI_DONE:-}" ]; then
      printf 'pkg=supi version=%s config_sha256=none credentials=no\n' "$SUPI_VERSION"
    fi
    if [ -n "${BOND_DONE:-}" ]; then
      printf 'pkg=bond version=%s config_sha256=none credentials=no\n' "$(bond --version 2>/dev/null || echo "$BOND_VERSION")"
    fi
    for t in "${TOOLS_ordered[@]}"; do printf 'group=%s installed=yes\n' "$t"; done
    [ "${#APT_EXTRA[@]}" -eq 0 ] || printf 'apt_extra=%s\n' "$(IFS=,; echo "${APT_EXTRA[*]}")"
    printf 'tool=gh installed=%s\n' "${GH_STATE:-yes}"
    printf 'tool=az installed=%s\n' "${AZ_STATE:-yes}"
  } > "$tmp"
  mv "$tmp" "$MANIFEST_PATH"
  chmod 0644 "$MANIFEST_PATH"
  log "manifiesto escrito en $MANIFEST_PATH"
}

# --- Main -----------------------------------------------------------------------------
log "agentes pedidos: ${AGENTS_ordered[*]} (config: ${CONFIG_DIR:-ninguna}; credenciales: ${CRED_FILE:-ningunas})"
install_system_deps
install_gh
install_az
install_tools
install_agents
install_supi
install_bond
install_config
bake_claude
bake_codex
bake_copilot
bake_contexto
install_credentials
write_manifest
log "listo"
