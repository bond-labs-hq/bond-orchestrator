// bond-app API client for the bond-* mods (same file in each mod: mods cannot import
// from another mod's folder). It reads the D13 token from its file, never stores it on
// disk, and calls the orchestrator's local API with `Authorization: Bearer`.
import { readTextFile, home, hc } from "herdr";
import { CONFIG } from "./config.js";

let token = null;

function tokenPath() {
  return CONFIG.tokenFile || `${home()}/.bond-app/token`;
}

async function getToken() {
  if (token) return token;
  const path = tokenPath();
  const text = await readTextFile(path);
  if (!text || !text.trim()) {
    throw new Error(`no hay token en ${path}: ¿está arrancado el orquestador (npm start)?`);
  }
  token = text.trim();
  return token;
}

/** Call the API: `api("/tickets")`, `api("/runs", { method: "POST", body: {...} })`. */
export async function api(path, opts = {}) {
  const auth = await getToken();
  const headers = { Authorization: `Bearer ${auth}` };
  const init = { method: opts.method || "GET", headers };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${CONFIG.api}${path}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    // A rotated token (orchestrator data dir recreated): read it again next time.
    if (res.status === 401) token = null;
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data;
}

/** `hc get <address> --json` -> { state, status } of a run's agent terminal. */
export async function hcGet(address) {
  const r = await hc(["get", address, "--json"]);
  if (r.code !== 0) throw new Error(r.stderr || `hc get ${address} failed`);
  const info = JSON.parse(r.stdout);
  // hc 0.1.20 reports the agent status as {app, state}; older cores as a string.
  const st = info.status;
  const status = typeof st === "string" ? st : st && typeof st.state === "string" ? st.state : null;
  return { state: info.state ?? null, status };
}

/** P6: is the orchestrator up? GET /health needs no token, so a token problem is not «down». */
export async function health() {
  const res = await fetch(`${CONFIG.api}/health`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return true;
}

/** The API's base URL, for messages. */
export function apiUrl() {
  return CONFIG.api;
}
