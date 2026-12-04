import {
  SETUP_AGENTS,
  type AgentCredentialSummary,
  type GitHubCredentialSummary,
  type RunnerImageInfo,
  type SetupState,
} from '../types.ts';
import { TOOL_CATALOG } from '../runner/tool-catalog.ts';

/**
 * W-P1 (wizard): the aggregate the orchestrator serves at GET/PUT /api/v1/setup.
 * Pure functions here so the calculation of `complete` is unit-testable without HTTP
 * or docker; the orchestrator gathers the inputs and calls buildSetupState.
 */

/**
 * Parse the /opt/runner-agents manifest written by runner/setup.sh: comment lines
 * start with '#'; one agent per line as `agent=<name> version=<v> config_sha256=<h|none>
 * credentials=<yes|no>`. Returns the agent names in manifest order.
 */
export function parseRunnerManifest(manifest: string): string[] {
  const agents: string[] = [];
  for (const line of manifest.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^agent=([A-Za-z0-9_.-]+)(\s|$)/);
    if (match) agents.push(match[1]);
  }
  return agents;
}

/**
 * Plan bond-app-ajustes-imagen P2: the developer tool groups (`group=<id> installed=yes`)
 * and extra apt packages (`apt_extra=a,b`) a manifest records. An image built before the
 * catalog has neither: no tools.
 */
export function parseRunnerManifestTools(manifest: string): { tools: string[]; apt_extra: string[] } {
  const tools: string[] = [];
  let aptExtra: string[] = [];
  for (const line of manifest.split('\n')) {
    const trimmed = line.trim();
    const group = trimmed.match(/^group=([A-Za-z0-9_.-]+)(\s|$)/);
    if (group) tools.push(group[1]);
    const apt = trimmed.match(/^apt_extra=(\S+)$/);
    if (apt) aptExtra = apt[1].split(',').filter(Boolean);
  }
  return { tools, apt_extra: aptExtra };
}

/** What the image lacks against the selection (agents and tool groups) and what it has extra. */
export function imageDrift(
  image: RunnerImageInfo,
  selection: { agents_selected: string[]; tools_selected: string[]; apt_extra: string[] },
  recipe?: string
): { stale: boolean; missing_agents: string[]; missing_tools: string[]; extra_tools: string[]; apt_changed: boolean; recipe_changed: boolean } {
  if (!image.present) return { stale: false, missing_agents: [], missing_tools: [], extra_tools: [], apt_changed: false, recipe_changed: false };
  const agents = image.agents ?? [];
  const tools = image.tools ?? [];
  const missing_agents = agents.length ? selection.agents_selected.filter((a) => !agents.includes(a)) : [];
  const missing_tools = selection.tools_selected.filter((t) => !tools.includes(t));
  const extra_tools = tools.filter((t) => !selection.tools_selected.includes(t));
  const have = [...(image.apt_extra ?? [])].sort().join(',');
  const want = [...selection.apt_extra].sort().join(',');
  const apt_changed = have !== want;
  // Only when the current recipe is known: an image without the label is older than it.
  const recipe_changed = Boolean(recipe) && image.recipe !== recipe;
  return {
    stale: missing_agents.length > 0 || missing_tools.length > 0 || extra_tools.length > 0 || apt_changed || recipe_changed,
    missing_agents,
    missing_tools,
    extra_tools,
    apt_changed,
    recipe_changed,
  };
}

export interface SetupStateInputs {
  setup_done: boolean;
  agents_selected: string[];
  /** Credential summaries (any agents); the aggregate keeps the SETUP_AGENTS ones. */
  credentials: AgentCredentialSummary[];
  github: GitHubCredentialSummary;
  image: RunnerImageInfo;
  /** W-P4: the suggestions model (supi) stored in the setup state; null = «sin sugerencias». */
  suggestions_model?: string | null;
  /** D-M1: the default working model for pi; null = provider baked default. */
  default_model?: string | null;
  /** P3: full model ids configured for pi (provider/id). */
  models?: string[];
  /** Plan bond-app-ajustes-imagen P2: chosen tool groups and extra apt packages. */
  tools_selected?: string[];
  apt_extra?: string[];
  /** Fingerprint of the current runner recipe (runnerRecipeHash); compared with the image's. */
  recipe?: string;
}

/**
 * `complete` answers «can a run actually start here?»: a GitHub credential, at least one
 * agent with a stored credential, and the runner image present. setup_done is an explicit
 * flag only (the wizard's «Finalizar»), never part of the calculation.
 */
export function buildSetupState(inputs: SetupStateInputs): SetupState {
  const configuredByAgent = new Map(inputs.credentials.map((c) => [c.agent, c.configured]));
  const agents = SETUP_AGENTS.map((agent) => ({
    agent,
    configured: configuredByAgent.get(agent) ?? false,
  }));
  const anyAgentConfigured = agents.some((a) => a.configured);
  const githubConfigured = inputs.github.configured;

  return {
    complete: githubConfigured && anyAgentConfigured && inputs.image.present,
    setup_done: inputs.setup_done,
    agents_selected: inputs.agents_selected,
    agents,
    github: {
      configured: githubConfigured,
      ...(inputs.github.login !== undefined ? { login: inputs.github.login } : {}),
    },
    image: {
      ...inputs.image,
      ...imageDrift(inputs.image, {
        agents_selected: inputs.agents_selected,
        tools_selected: inputs.tools_selected ?? [],
        apt_extra: inputs.apt_extra ?? [],
      }, inputs.recipe),
    },
    tools_selected: inputs.tools_selected ?? [],
    apt_extra: inputs.apt_extra ?? [],
    catalog: TOOL_CATALOG.map((g) => ({ ...g })),
    suggestions_model: inputs.suggestions_model ?? null,
    default_model: inputs.default_model ?? null,
    models: inputs.models ?? [],
  };
}

// --- W-P4: model list proxied from the provider -----------------------------------------

/** Timeout of the provider GET {base}/models proxy (plan W-P4: ~5 s). */
export const PROVIDER_MODELS_TIMEOUT_MS = 5000;

/** Upper bound of ids returned by the proxy; a provider listing thousands gets the first ones. */
export const PROVIDER_MODELS_MAX = 500;

/** The proxy failed (bad base_url, unreachable provider, bad response). The message never
 * carries the API key; the base URL is not echoed either (it may embed credentials). */
export class ProviderModelsError extends Error {}

const PROVIDER_URL_RE = /^(https?:\/\/)([^\s/@]+)(\/[^\s]*)?$/i;

/**
 * Same normalization the builder dialog uses (Bond's bond-settings mod, pi-models.js):
 * http(s) with host; no path (or "/") gets "/v1" — where Ollama, LM Studio, vLLM and
 * friends serve —; a path is kept as entered, minus a trailing slash. Returns null if
 * the text is not an http(s) URL.
 */
export function normalizeProviderBase(raw: string): string | null {
  const url = String(raw ?? '').trim();
  const m = PROVIDER_URL_RE.exec(url);
  if (!m || !m[2]) return null;
  const [, scheme, host, path] = m;
  if (!path || path === '/') return `${scheme}${host}/v1`;
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/**
 * Sanitize a provider's /models answer into a deduped list of non-empty ids. Accepts the
 * OpenAI-compatible shapes seen in the wild: {data:[{id}]}, {models:[{id|name}]}, or a
 * bare array of strings/objects. Non-strings without id/name are dropped.
 */
export function sanitizeModelIds(doc: unknown): string[] {
  const record = doc as Record<string, unknown> | null;
  const arr = Array.isArray(doc)
    ? doc
    : Array.isArray(record?.data)
      ? (record!.data as unknown[])
      : Array.isArray(record?.models)
        ? (record!.models as unknown[])
        : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    let id = '';
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      id = typeof rec.id === 'string' ? rec.id : typeof rec.name === 'string' ? rec.name : '';
    }
    id = id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= PROVIDER_MODELS_MAX) break;
  }
  return out;
}

/**
 * W-P4: ask an OpenAI-compatible provider for its model ids (GET {base}/models). The
 * optional API key travels only as this request's Bearer header; it is never logged and
 * never appears in an error message (the proxy runs in the orchestrator, so the browser
 * never sees the key either). Throws ProviderModelsError with a short, safe message.
 */
export async function listProviderModels(opts: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const base = normalizeProviderBase(opts.baseUrl);
  if (!base) throw new ProviderModelsError("'base_url' must be an http(s) URL");
  const timeoutMs = opts.timeoutMs ?? PROVIDER_MODELS_TIMEOUT_MS;
  const key = opts.apiKey?.trim() ?? '';
  let res: Response;
  try {
    res = await fetch(`${base}/models`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
    });
  } catch (err) {
    const name = (err as Error)?.name ?? '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new ProviderModelsError('the provider timed out');
    }
    throw new ProviderModelsError('could not reach the provider');
  }
  if (!res.ok) throw new ProviderModelsError(`the provider answered HTTP ${res.status}`);
  let doc: unknown;
  try {
    doc = await res.json();
  } catch {
    throw new ProviderModelsError('the provider answer was not JSON');
  }
  const models = sanitizeModelIds(doc);
  if (models.length === 0) throw new ProviderModelsError('the provider returned no models');
  return models;
}
