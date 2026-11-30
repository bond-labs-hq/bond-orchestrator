/**
 * «Comprimir contexto (headroom)»: pi's own model providers (an OpenAI-compatible server with an
 * API key, like a self-hosted llama-swap) go through a headroom proxy inside the run, which
 * compresses what reaches the model. Never a subscription login (Claude, ChatGPT/Codex,
 * Copilot): routing one through a third-party proxy risks the account (decision 2026-11-30).
 * The other agents have headroom's MCP instead (the image's «Ahorro de contexto» group).
 */

/** The environment every headroom process runs with: local only, no telemetry, never a subscription token. */
export const HEADROOM_ENV: Record<string, string> = {
  HEADROOM_TELEMETRY: 'off',
  HEADROOM_BEACON: 'off',
  HEADROOM_NO_SUBSCRIPTION_TRACKING: '1',
  HEADROOM_OFFLINE: '1',
  DO_NOT_TRACK: '1',
};

// Default port of `headroom proxy` and `headroom mcp serve` (`HEADROOM_PROXY_URL`), so the MCP's
// `headroom_stats` / `headroom_retrieve` tools reach the first provider's proxy out of the box.
export const HEADROOM_BASE_PORT = 8787;

export interface HeadroomProxyPlan {
  /** pi's models.json with those providers pointing at their proxy. */
  modelsJson: string;
  proxies: Array<{ provider: string; port: number; upstream: string }>;
  /** Providers left as they are, and why. */
  skipped: Array<{ provider: string; why: string }>;
}

/**
 * Which providers of pi's models.json go through headroom: an OpenAI-style API, an http(s)
 * base URL and an API key of their own. Each one gets a port; its baseUrl becomes the proxy's.
 */
export function planHeadroomForPi(modelsJson: string, basePort = HEADROOM_BASE_PORT): HeadroomProxyPlan | null {
  let parsed: { providers?: Record<string, Record<string, unknown>> };
  try {
    parsed = JSON.parse(modelsJson);
  } catch {
    return null;
  }
  const providers = parsed?.providers;
  if (!providers || typeof providers !== 'object') return null;
  const proxies: HeadroomProxyPlan['proxies'] = [];
  const skipped: HeadroomProxyPlan['skipped'] = [];
  const out = { ...parsed, providers: { ...providers } };
  for (const [name, p] of Object.entries(providers)) {
    const api = String(p?.api ?? '');
    const base = String(p?.baseUrl ?? '');
    if (!api.startsWith('openai')) { skipped.push({ provider: name, why: `API ${api || 'desconocida'}` }); continue; }
    if (!/^https?:\/\/[^\s]+$/.test(base)) { skipped.push({ provider: name, why: 'sin baseUrl' }); continue; }
    if (!p?.apiKey) { skipped.push({ provider: name, why: 'sin clave de API propia' }); continue; }
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(base)) { skipped.push({ provider: name, why: 'ya es local' }); continue; }
    const port = basePort + proxies.length;
    proxies.push({ provider: name, port, upstream: base.replace(/\/+$/, '') });
    out.providers[name] = { ...p, baseUrl: `http://127.0.0.1:${port}/v1` };
  }
  return { modelsJson: JSON.stringify(out, null, 2) + '\n', proxies, skipped };
}

/** Starts one proxy in the run (as runner, detached; waits for /health). argv: port, upstream. */
export const HEADROOM_PROXY_SCRIPT = [
  'set -eu',
  'command -v headroom >/dev/null 2>&1 || { echo "headroom no está en la imagen (grupo «Ahorro de contexto»)" >&2; exit 30; }',
  'port="$1"; upstream="$2"',
  'mkdir -p "$HOME/.headroom/logs"',
  // Already up (a handoff to pi re-applies the plan): nothing to start.
  'curl -fsS -o /dev/null "http://127.0.0.1:$port/health" 2>/dev/null && exit 0',
  ...Object.entries(HEADROOM_ENV).map(([k, v]) => `export ${k}=${v}`),
  'nohup headroom proxy --host 127.0.0.1 --port "$port" --openai-api-url "$upstream" --no-telemetry > "$HOME/.headroom/logs/bond-app-proxy-$port.log" 2>&1 &',
  'i=0; while [ "$i" -lt 60 ]; do curl -fsS -o /dev/null "http://127.0.0.1:$port/health" 2>/dev/null && exit 0; i=$((i+1)); sleep 1; done',
  'echo "el proxy de headroom no arrancó en el puerto $port" >&2; tail -n 5 "$HOME/.headroom/logs/bond-app-proxy-$port.log" >&2; exit 31',
].join('\n');
