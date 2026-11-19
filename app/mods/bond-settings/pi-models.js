// bond-settings: builder de la config de pi (W-P3). El paso 2 del wizard pregunta
// cuatro campos de un endpoint «modelo local / OpenAI-compatible» —nombre del provider,
// base URL, API key opcional y modelos (ids, uno por línea)— y aquí se construye la
// entrada `providers.<nombre>` de `models.json`, que es lo que guarda
// PUT /settings/credentials/pi (runner/setup.sh la hornea en ~/.pi/agent/models.json).
//
// Puro JavaScript, sin imports de herdr ni gpui, para que Node pueda importarlo en
// tests (tests/unit/pi-models-builder.test.ts).
//
// El esquema es el mínimo estable documentado por pi (docs de models.json): un provider
// nuevo necesita `baseUrl` y `api`; cada modelo, el mínimo con lo que pi exige o fija
// mal por defecto: `cost` a 0 (los cuatro campos), `input` texto+imagen, ventana de
// contexto y salida máxima. Todo lo demás (headers, compat, sampling…) se cubre
// pegando el JSON completo en el modo avanzado del diálogo.

/** Ventana de contexto con la que se emite cada modelo (plan W-P3). */
export const PI_CONTEXT_WINDOW = 131072;
/** Máximo de tokens de salida con el que se emite cada modelo (plan W-P3). */
export const PI_MAX_TOKENS = 8192;

/** Los ids de `models.json` suelen ir en minúsculas; se conservan tal cual los escribe. */
const URL_RE = /^(https?:\/\/)([^\s/]+)(\/[^\s]*)?$/i;

/** Texto del textarea de modelos → ids únicos, en orden, sin líneas vacías. */
export function parseModelIds(text) {
  const seen = new Set();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const id = line.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

/**
 * Valida y normaliza la base URL. Devuelve null si no es http(s) con host.
 * Sin ruta (o ruta "/") se añade "/v1", que es donde sirven Ollama, LM Studio, vLLM
 * y compañía; con ruta se respeta tal cual, solo se quita la barra final.
 */
export function normalizeBaseUrl(raw) {
  const url = String(raw ?? "").trim();
  const m = URL_RE.exec(url);
  if (!m) return null;
  const [, scheme, host, path] = m;
  if (!host) return null;
  if (!path || path === "/") return `${scheme}${host}/v1`;
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * Construye el documento `models.json` para un provider OpenAI-compatible.
 * Devuelve { error } si algo no valida, o { name, configJson } con el documento ya
 * serializado (lo que se envía como config_json a PUT /settings/credentials/pi).
 */
export function buildPiModelsDoc({ name, baseUrl, apiKey, modelsText } = {}) {
  const pname = String(name ?? "").trim();
  if (!pname) return { error: "El provider necesita un nombre." };
  if (/\s/.test(pname)) return { error: "El nombre del provider no puede llevar espacios." };
  const url = normalizeBaseUrl(baseUrl);
  if (!url) return { error: "La base URL tiene que empezar por http:// o https://." };
  const models = parseModelIds(modelsText);
  if (models.length === 0) return { error: "Escribe al menos un modelo, uno por línea." };
  const entry = { baseUrl: url, api: "openai-completions" };
  const key = String(apiKey ?? "").trim();
  if (key) entry.apiKey = key; // vacía → campo ausente, no vacío (criterio 2)
  entry.models = models.map((id) => ({
    id,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: PI_CONTEXT_WINDOW,
    maxTokens: PI_MAX_TOKENS,
  }));
  const doc = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: { [pname]: entry },
  };
  return { error: null, name: pname, configJson: JSON.stringify(doc, null, 2) };
}

/** null si `text` es JSON válido; si no, el mensaje de error para el diálogo. */
export function validateConfigJson(text) {
  try {
    JSON.parse(String(text ?? ""));
    return null;
  } catch (e) {
    return `JSON no válido: ${String(e?.message ?? e)}`;
  }
}
