/**
 * Plan bond-app-ajustes-imagen P2: the developer tool groups the runner image can carry
 * (runner/setup.sh --tools). runner/setup.sh has the same list (SUPPORTED_TOOLS) and does
 * the installing; a unit test keeps both in sync. Sizes are rough figures for Ajustes, so
 * the person sees what a heavy group costs before rebuilding. The three defaults were
 * measured together (2026-11-24): about 620 MB on top of the image without tools.
 */
export interface ToolGroup {
  id: string;
  label: string;
  description: string;
  /** Part of the catalog's default selection. */
  default: boolean;
  /** Rough size it adds to the image, in MB. */
  size_mb: number;
}

export const TOOL_CATALOG: readonly ToolGroup[] = [
  {
    id: 'esenciales',
    label: 'Esenciales para agentes',
    description: 'ripgrep, fd, jq, yq, tree, less, file, zip/unzip, xz, patch, sqlite3, make, build-essential, python3 + venv',
    default: true,
    size_mb: 480,
  },
  { id: 'busqueda', label: 'Búsqueda de código', description: 'ast-grep y shellcheck', default: true, size_mb: 60 },
  {
    id: 'shell',
    label: 'Shell para humanos',
    description: 'zsh + oh-my-zsh (autosuggestions, syntax-highlighting), fzf, bat, delta y starship; solo para el botón Shell',
    default: true,
    size_mb: 80,
  },
  { id: 'python', label: 'Python', description: 'uv (incluye pip, venv y versiones de Python)', default: false, size_mb: 45 },
  { id: 'go', label: 'Go', description: 'toolchain de Go fijado', default: false, size_mb: 250 },
  { id: 'rust', label: 'Rust', description: 'rustup + toolchain estable (perfil mínimo)', default: false, size_mb: 600 },
  { id: 'java', label: 'Java', description: 'Temurin 21 y Maven', default: false, size_mb: 400 },
  { id: 'dotnet', label: '.NET', description: 'SDK 10', default: false, size_mb: 750 },
  { id: 'js', label: 'JS extra', description: 'pnpm y yarn (corepack) y bun', default: false, size_mb: 100 },
  { id: 'db', label: 'Clientes de bases de datos', description: 'postgresql-client y redis-tools', default: false, size_mb: 30 },
  { id: 'cloud', label: 'Cloud', description: 'azure-cli, kubectl y terraform', default: false, size_mb: 1200 },
  {
    id: 'docker',
    label: 'Docker en el run',
    description: 'docker, buildx, compose y la CLI de devcontainers; solo arranca en los tickets con «Docker en el run» (contenedor privilegiado)',
    default: false,
    size_mb: 450,
  },
  {
    id: 'contexto',
    label: 'Ahorro de contexto',
    description: 'rtk (filtra la salida de los comandos de shell; pi, Claude Code, Codex, Copilot y agy) y headroom (MCP para comprimir contexto en pi, Claude Code y Codex; proxy solo para pi con modelo propio); sin telemetría y sin tocar el login de ninguna suscripción',
    default: false,
    size_mb: 1020,
  },
];

export const TOOL_IDS: readonly string[] = TOOL_CATALOG.map((g) => g.id);
export const DEFAULT_TOOLS: readonly string[] = TOOL_CATALOG.filter((g) => g.default).map((g) => g.id);

/** Debian package names (lowercase, digits, + - .), as setup.sh checks them. */
export const APT_PACKAGE_RE = /^[a-z0-9][a-z0-9+.-]{1,62}$/;
export const APT_EXTRA_MAX = 30;

/** Validates a tool group list: known ids, no duplicates (empty is fine: no tools). */
export function validateToolGroups(tools: unknown): string[] {
  if (!Array.isArray(tools)) throw new TypeError("'tools' must be an array of tool group ids");
  const out: string[] = [];
  for (const t of tools) {
    if (typeof t !== 'string' || !TOOL_IDS.includes(t)) {
      throw new TypeError(`unknown tool group '${String(t)}': the catalog has ${TOOL_IDS.join(', ')}`);
    }
    if (out.includes(t)) throw new TypeError(`duplicate tool group '${t}'`);
    out.push(t);
  }
  // Catalog order, so the same selection always builds (and compares) the same.
  return TOOL_IDS.filter((id) => out.includes(id));
}

/** Validates extra apt packages: Debian names only, deduped, at most APT_EXTRA_MAX. */
export function validateAptExtra(pkgs: unknown): string[] {
  if (!Array.isArray(pkgs)) throw new TypeError("'apt_extra' must be an array of Debian package names");
  const out: string[] = [];
  for (const p of pkgs) {
    const name = typeof p === 'string' ? p.trim() : '';
    if (!APT_PACKAGE_RE.test(name)) throw new TypeError(`invalid Debian package name '${String(p)}'`);
    if (!out.includes(name)) out.push(name);
  }
  if (out.length > APT_EXTRA_MAX) throw new TypeError(`'apt_extra' takes at most ${APT_EXTRA_MAX} packages`);
  return out.sort();
}
