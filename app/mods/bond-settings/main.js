// bond-settings: bond-app's settings in herdr-app (P3 criterion 5, D7). Which agents have
// a credential and which don't, renewing one, and rebuilding the runner image, with the
// same API the web board of P2 used.
//
// P6: a side panel of the bond layout that folds away (node `settings`, toggled from the
// title bar or the status bar; its ✕ hides it). The versions moved to the status bar.
//
// W-P2: the setup wizard lives here too (D-W1): { view: "wizard", step } opened as an
// overlay — 1 agents, 2 credentials, 3 GitHub, 4 image — and the panel gained a
// «Configuración» section (GET/PUT /setup) with «Reabrir asistente» (D-W2).
//
// W-P3: pi's credential dialog is a builder, not a JSON paste: «modelo local /
// OpenAI-compatible» asks provider name, base URL, optional API key and model ids and
// builds the models.json itself (pi-models.js); the full-JSON paste stays as «modo
// avanzado», and any pasted JSON is parsed before saving.
//
// W-P4: nobody types model ids. With a base URL, «Cargar del provider» asks the
// orchestrator to proxy GET {base}/models (POST /setup/models — the key never goes to
// the log) and the ids arrive as a checkbox list; if the network fails the textarea
// stays the way in. Among the checked ones one model is picked «para sugerencias»
// (heuristic free → cheap → first, or «sin sugerencias»); the choice is saved with
// PUT /setup { suggestions_model } and the orchestrator injects it per run as
// ~/.pi/agent/supi/config.json next to the models.json.
//
// Props: none (the panel), or { view: "credential", agent, provider } /
// { view: "rebuild" } / { view: "wizard", step } when this mod is opened as a
// dialog or overlay by itself or by bond-board.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { props, theme, openOverlay, closeOverlay, notify, shared, setShared, exec, run } from "herdr";
import { api, diagnose, health, resetToken, startCommand, apiUrl } from "./api.js";
import { UI } from "./brand.js";
import { buildPiModelsDoc, validateConfigJson, normalizeBaseUrl, parseModelIds, suggestSuggestionModel, suggestDefaultModel, toggleModelLine } from "./pi-models.js";

const RELOAD_KEY = "bond.settings.reload";

/** DOM-safe id fragment for a provider model id (they carry :, / and spaces). */
const slug = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, "_");

/**
 * Agents whose credential comes from a login driven in a throwaway container (the
 * orchestrator's /settings/<agent>/login/* API) instead of a pasted config.
 */
const LOGIN_TEXT = {
  agy: {
    button: "Login OAuth…",
    title: "Login OAuth de agy",
    intro: "Login OAuth para agy en un contenedor efímero. Al autenticar, la sesión se guarda en el orquestador (0600) y se inyecta en cada run.",
    starting: "Iniciando contenedor y agy…",
    startingSub: "Generando la URL de autorización de Google…",
    placeholder: "pega aquí el código de autorización",
    step2: "2. Pega el código de autorización:",
    authenticating: "Verificando código y autenticando con agy…",
    success: (email) => `✓ Autenticado con éxito${email ? `: ${email}` : ""}`,
    successSub: "La sesión ha quedado guardada en el orquestador (0600). El contenedor efímero se ha destruido.",
  },
  claude: {
    button: "Login con Claude…",
    title: "Login con Claude",
    intro: "«claude setup-token» en un contenedor efímero: un token de un año que solo sirve para inferencia con tu suscripción. Se guarda en el orquestador (0600) y se inyecta en cada run. Se revoca en claude.ai/settings/claude-code.",
    starting: "Iniciando contenedor y claude…",
    startingSub: "Generando la URL de autorización de Anthropic…",
    placeholder: "pega aquí el código que muestra la página",
    step2: "2. Autoriza y pega el código que te muestra la página:",
    authenticating: "Verificando código y obteniendo el token…",
    success: () => `✓ Token guardado · caduca el ${new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)}`,
    successSub: "El token no sale del orquestador ni se muestra aquí. El contenedor efímero se ha destruido. Para revocarlo: claude.ai/settings/claude-code.",
  },
};

/** « · caduca el AAAA-MM-DD» for credentials with a known expiry (claude's setup-token). */
const expiryText = (iso) => (iso ? ` · caduca el ${String(iso).slice(0, 10)}` : "");

export default class BondSettings extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.view ?? "panel";
    this.busy = false;
    this.error = null;
    this.handle = cx.focus_handle();
    if (this.view === "credential") {
      // W-P3: pi gets the provider builder by default (the user rejected making people
      // hand-write models.json); the raw JSON paste stays as «modo avanzado». The other
      // agents only have the paste, as before.
      this.isPi = p.agent === "pi";
      this.advanced = !this.isPi;
      this.piName = InputState.new({ placeholder: "sin espacios; p. ej. lan u ollama", value: p.provider ?? "" });
      this.piUrl = InputState.new({ placeholder: "p. ej. http://192.168.1.20:11434/v1" });
      this.piKey = InputState.new({ placeholder: "vacío si el endpoint no la pide" });
      this.piModels = TextareaState.new({ placeholder: "un id por línea; p. ej. qwen2.5-coder:7b" });
      this.piModels.set_rows(4);
      // W-P4: the model multiselector. The textarea stays the source of truth of the
      // checked ids (criterion 2: only the marked models reach models.json); «Cargar del
      // provider» fills the list through the orchestrator's proxy.
      this.piModelList = null; // ids loaded from the provider
      this.piListBusy = false;
      this.piListError = null; // network problems: aviso, and manual entry stays open
      this.piSuggest = undefined; // undefined = untouched (the heuristic proposes); "" = «sin sugerencias»
      this.piSavedSuggestions = null; // suggestions_model as the orchestrator has it (GET /setup)
      this.piDefault = undefined; // undefined = untouched; "" = «sin modelo por defecto»
      this.piSavedDefault = null; // default_model as the orchestrator has it (GET /setup)
      this.piProviderName = String(p.provider ?? "").trim(); // fallback prefix for full ids
      // W-P5: the list loads by itself when the URL field loses focus (no button), and
      // a small animated line marks the wait.
      this.piLoadedUrl = null; // base URL the current list (or its error) reflects
      this.piSpin = 0;
      this.piUrl.on("blur", (_ev, cx) => {
        const url = normalizeBaseUrl(this.piUrl.value());
        if (!url || url === this.piLoadedUrl || this.piListBusy) return;
        this.loadPiModels(cx);
      });
      cx.timer.every(220, (cx) => {
        if (!this.piListBusy) return;
        this.piSpin = (this.piSpin + 1) % 4;
        cx.notify();
      });
      cx.spawn(async (cx) => {
        try {
          const s = await api("/setup");
          if (typeof s?.suggestions_model === "string") this.piSavedSuggestions = s.suggestions_model;
          if (typeof s?.default_model === "string") this.piSavedDefault = s.default_model;
          if (Array.isArray(s?.models) && s.models.length > 0 && !this.piModels.value().trim()) {
            let currentProv = this.piName.value().trim() || this.piProviderName;
            if (!currentProv) {
              const firstSlash = s.models[0].indexOf("/");
              if (firstSlash > 0) {
                currentProv = s.models[0].slice(0, firstSlash);
                this.piName.set_value(currentProv);
                this.piProviderName = currentProv;
              }
            }
            const bareModels = s.models.map((m) => {
              if (currentProv && m.startsWith(`${currentProv}/`)) {
                return m.slice(currentProv.length + 1);
              }
              const slash = m.indexOf("/");
              return slash >= 0 ? m.slice(slash + 1) : m;
            });
            this.piModels.set_value(bareModels.join("\n"));
          }
          cx.notify();
        } catch {
          /* orchestrator unreachable: the form works without the saved choice */
        }
      });
      this.provider = InputState.new({ placeholder: "proveedor (opcional)", value: p.provider ?? "" });
      this.config = TextareaState.new({ placeholder: "config JSON del agente: sustituye a la anterior" });
      this.config.set_rows(8);
      if (this.advanced) this.config.focus();
      else this.piName.focus();
      return;
    }
    if (this.view === "rebuild") return;
    if (this.view === "agy-login") {
      this.loginAgent = p.agent === "claude" ? "claude" : "agy";
      this.agyStatus = "starting";
      this.agyUrl = null;
      this.agyEmail = null;
      this.agyError = null;
      this.agyCode = InputState.new({ placeholder: LOGIN_TEXT[this.loginAgent].placeholder });
      this.agyBusy = false;
      this.startAgyLogin(cx);
      cx.timer.every(800, (cx) => {
        if (this.agyStatus === "success" || this.agyStatus === "error") return;
        this.pollAgyStatus(cx);
      });
      return;
    }

    this.creds = [];
    this.loadError = null;
    this.github = null; // what the orchestrator has stored: { configured, login }
    this.ghLocal = null; // the host's gh session: { installed, login, ok }
    this.ghBusy = false;
    this.setup = null; // W-P2 «Configuración»: el agregado de GET /setup
    this.conn = null; // «Orquestador»: { state, detail } de diagnose()
    this.connBusy = null; // "reconnect" | "restart" | "start" mientras dura la acción
    if (this.view === "wizard") {
      // W-P2: the four wizard steps. Every piece of progress lives in the orchestrator
      // (selection, credentials, gh), so Esc never loses anything: it reopens from
      // Ajustes showing the real state (D-W2).
      this.step = Math.min(4, Math.max(1, Number(p.step) || 1));
      this.wizSelection = null; // what the user ticked in step 1; null until they touch it
      this.rbBusy = false;
      this.loadWizard(cx);
      cx.timer.every(2000, (cx) => this.loadWizard(cx));
      return;
    }
    this.seenReload = shared(RELOAD_KEY) ?? null;
    this.load(cx);
    cx.timer.every(1000, (cx) => {
      const marker = shared(RELOAD_KEY) ?? null;
      if (marker !== this.seenReload) {
        this.seenReload = marker;
        this.load(cx);
      }
    });
    cx.timer.every(15000, (cx) => this.load(cx));
  }

  load(cx) {
    cx.spawn(async (cx) => {
      if (!this.connBusy) this.conn = await diagnose();
      try {
        this.creds = (await api("/settings/credentials")) ?? [];
        this.github = (await api("/settings/github")) ?? { configured: false };
        this.setup = (await api("/setup")) ?? null;
        this.loadError = null;
      } catch (e) {
        this.loadError = String(e?.message ?? e);
      }
      this.ghLocal = await this.ghSession();
      cx.notify();
    });
  }

  // W-P2: the wizard re-reads everything it shows (the aggregate, the credential dates,
  // gh), so a credential saved in its own dialog shows up here without reopening.
  loadWizard(cx) {
    cx.spawn(async (cx) => {
      try {
        this.setup = (await api("/setup")) ?? null;
        this.creds = (await api("/settings/credentials")) ?? [];
        this.github = (await api("/settings/github")) ?? { configured: false };
        this.loadError = null;
      } catch (e) {
        this.loadError = String(e?.message ?? e);
      }
      this.ghLocal = await this.ghSession();
      cx.notify();
    });
  }

  // D20: the host's gh session, without its token (`gh auth status --json` never prints it).
  async ghSession() {
    try {
      const r = await exec("gh", ["auth", "status", "--active", "--hostname", "github.com", "--json", "hosts"]);
      if (r.code !== 0) return { installed: true, ok: false, login: null };
      const host = (JSON.parse(r.stdout)?.hosts?.["github.com"] ?? [])[0] ?? null;
      return { installed: true, ok: host?.state === "success", login: host?.login ?? null };
    } catch {
      return { installed: false, ok: false, login: null };
    }
  }

  // «Usar mi sesión de gh»: read `gh auth token` on the host and hand it straight to the
  // orchestrator. The token lives only in this function: never stored, shown or logged.
  useGhSession(cx) {
    if (this.ghBusy) return;
    this.ghBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["auth", "token", "--hostname", "github.com"]);
        if (r.code !== 0 || !r.stdout.trim()) {
          throw new Error("gh no tiene sesión: pulsa «Iniciar sesión» y vuelve aquí");
        }
        const login = this.ghLocal?.login ?? null;
        this.github = await api("/settings/github", { method: "PUT", body: { token: r.stdout.trim(), login } });
        notify({ title: "GitHub conectado", body: login ? `Sesión de ${login}` : "", level: "success" });
      } catch (e) {
        notify({ title: "No se pudo usar la sesión de gh", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.ghBusy = false;
      }
      cx.notify();
    });
  }

  removeGithub(cx) {
    cx.spawn(async (cx) => {
      try {
        this.github = await api("/settings/github", { method: "DELETE" });
        notify({ title: "Credencial de GitHub quitada", level: "info" });
      } catch (e) {
        notify({ title: "No se pudo quitar", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  ghLogin() {
    // A herdr-app terminal with gh's own browser login; then «Usar mi sesión de gh».
    run("tab.new", { name: "gh auth login", argv: ["gh", "auth", "login", "--web"] });
  }

  githubSection() {
    const t = theme();
    const gh = this.github;
    const local = this.ghLocal;
    const stored = gh?.configured
      ? `credencial guardada${gh.login ? ` · ${gh.login}` : ""}`
      : "sin credencial: lanzar un run no funcionará";
    const localLine = !local
      ? "comprobando gh…"
      : !local.installed
        ? "gh no está instalado en este equipo"
        : local.ok
          ? `sesión de gh: ${local.login ?? "activa"}`
          : "gh no tiene sesión";
    return v_flex().gap(4)
      .child(div().pt(8).text_size(11).font_semibold().text_color(t.muted).child("GITHUB (D20)"))
      .child(div().text_size(11.5).text_color(gh?.configured ? t.working : t.blocked).child(stored))
      .child(div().text_size(11).text_color(t.dim).child(localLine))
      .child(h_flex().gap(6).flex_wrap()
        .when(Boolean(local?.ok), (el) => el.child(this.button("gh-use", this.ghBusy ? "Guardando…" : "Usar mi sesión de gh", true, (cx) => this.useGhSession(cx))))
        .when(Boolean(local?.installed) && !local?.ok, (el) => el.child(this.button("gh-login", "Iniciar sesión", true, () => this.ghLogin())))
        .when(Boolean(gh?.configured), (el) => el.child(this.button("gh-remove", "Quitar", false, (cx) => this.removeGithub(cx)))))
      .child(div().text_size(11).text_color(t.dim)
        .child("El token sale de `gh auth token` y lo guarda el orquestador; llega a cada run por stdin, nunca a la imagen."));
  }

  saveCredential(cx) {
    if (this.busy) return;
    const p = props();
    let configJson;
    let provider;
    if (this.isPi && !this.advanced) {
      // W-P3: the builder produces the very document PUT /settings/credentials/pi
      // already accepts; nothing goes to the network here — an unreachable LAN URL is
      // saved as entered.
      const built = buildPiModelsDoc({
        name: this.piName.value(),
        baseUrl: this.piUrl.value(),
        apiKey: this.piKey.value(),
        modelsText: this.piModels.value(),
      });
      if (built.error) {
        this.error = built.error;
        cx.notify();
        return;
      }
      configJson = built.configJson;
      provider = built.name;
    } else {
      configJson = this.config.value().trim();
      if (!configJson) {
        this.error = "La config no puede estar vacía.";
        cx.notify();
        return;
      }
      const badJson = validateConfigJson(configJson); // criterion 4: invalid JSON never leaves the dialog
      if (badJson) {
        this.error = badJson;
        cx.notify();
        return;
      }
      provider = this.provider.value().trim() || undefined;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await api(`/settings/credentials/${encodeURIComponent(p.agent)}`, {
          method: "PUT",
          body: { config_json: configJson, provider },
        });
        // W-P4: the suggestions model travels in PUT /setup next to the credential. It
        // is only sent when there is something to say (checked models or an explicit
        // pick), so «Renovar» without touching the selector never erases the stored one.
        if (this.isPi && !this.advanced && (this.checkedModels().length > 0 || this.piSuggest !== undefined)) {
          const cur = this.currentSuggest();
          try {
            await api("/setup", { method: "PUT", body: { suggestions_model: cur ? this.piFullId(cur) : null } });
          } catch (e) {
            notify({ title: "Credencial guardada, pero no el modelo de sugerencias", body: String(e?.message ?? e), level: "warning" });
          }
        }
        if (this.isPi && !this.advanced && (this.checkedModels().length > 0 || this.piDefault !== undefined)) {
          const curDef = this.currentDefault();
          const models = this.checkedModels().map((id) => this.piFullId(id));
          try {
            await api("/setup", {
              method: "PUT",
              body: {
                default_model: curDef ? this.piFullId(curDef) : null,
                models,
              },
            });
          } catch (e) {
            notify({ title: "Credencial guardada, pero no el modelo por defecto", body: String(e?.message ?? e), level: "warning" });
          }
        }
        notify({ title: `Credencial de ${p.agent} guardada`, level: "success" });
        setShared(RELOAD_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  // ---- W-P4: model multiselector and suggestions pick (pi dialog) -----------------------

  /** The checked model ids: the textarea lines, same list the builder will serialize. */
  checkedModels() {
    return parseModelIds(this.piModels.value());
  }

  // W-P5: pi habilita modelos como `<provider>/<id>` y supi espera ese id completo;
  // el diálogo trabaja con ids pelados y aquí se prefija con el nombre del provider.
  piFullId(id) {
    const name = this.piName.value().trim() || this.piProviderName || "pi";
    return `${name}/${id}`;
  }

  /** Current suggestions pick: the explicit one (only while its model stays checked),
   * else the saved one if still checked, else the heuristic proposal
   * (free → cheap → first) over the checked models. */
  currentSuggest() {
    const checked = this.checkedModels();
    if (this.piSuggest !== undefined) {
      if (!this.piSuggest) return null; // «sin sugerencias» explícito
      // W-P5: la elección explícita manda sobre los marcados; si su modelo se desmarcó,
      // se cae al guardado/heurística en vez de quedarse anclado en el primero.
      if (checked.includes(this.piSuggest)) return this.piSuggest;
    }
    if (this.piSavedSuggestions) {
      const saved = checked.find((id) => this.piFullId(id) === this.piSavedSuggestions || id === this.piSavedSuggestions);
      if (saved) return saved;
    }
    return suggestSuggestionModel(checked);
  }

  /** D-M1: current default working model for pi: explicit choice if still checked,
   * else saved choice if still checked, else heuristic (tools first, else first). */
  currentDefault() {
    const checked = this.checkedModels();
    if (this.piDefault !== undefined) {
      if (!this.piDefault) return null; // «sin modelo por defecto» explícito
      if (checked.includes(this.piDefault)) return this.piDefault;
    }
    if (this.piSavedDefault) {
      const saved = checked.find((id) => this.piFullId(id) === this.piSavedDefault || id === this.piSavedDefault);
      if (saved) return saved;
    }
    return suggestDefaultModel(checked);
  }

  // Ask the orchestrator to proxy GET {base}/models (POST /setup/models). The provider
  // is never reached from here directly, and a failure is only an aviso: the textarea
  // stays the manual way in (criterion 1).
  loadPiModels(cx) {
    if (this.piListBusy) return;
    const url = normalizeBaseUrl(this.piUrl.value());
    if (!url) {
      this.piListError = "Pon antes una base URL http(s) válida.";
      cx.notify();
      return;
    }
    this.piListBusy = true;
    this.piListError = null;
    this.piUrl.set_loading(true);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const body = { base_url: url };
        const key = this.piKey.value().trim();
        if (key) body.api_key = key; // only in this request's body; never logged
        const res = await api("/setup/models", { method: "POST", body });
        this.piModelList = Array.isArray(res?.models) ? res.models : [];
        if (this.piModelList.length === 0) this.piListError = "El provider no devolvió modelos: escríbelos a mano.";
      } catch (e) {
        this.piListError = `No se pudieron listar los modelos (${String(e?.message ?? e)}). Escribe los ids a mano, uno por línea:`;
        this.piModelList = null;
      } finally {
        this.piLoadedUrl = url; // same URL blurring again must not nag-reload
        this.piListBusy = false;
        this.piUrl.set_loading(false);
        cx.notify();
      }
    });
  }

  // A checkbox adds or removes the id's line in the textarea (source of truth).
  togglePiModel(cx, id) {
    this.piModels.set_value(toggleModelLine(this.piModels.value(), id));
    cx.notify();
  }

  setPiSuggest(cx, id) {
    this.piSuggest = id ?? "";
    cx.notify();
    // W-P5: la elección se persiste al hacer clic (no solo al Guardar), así al reabrir
    // el diálogo sale marcada la misma y no la primera.
    cx.spawn(async () => {
      const cur = this.currentSuggest();
      try {
        await api("/setup", { method: "PUT", body: { suggestions_model: cur ? this.piFullId(cur) : null } });
      } catch {
        /* orquestador no alcanza: Guardar lo reintenta */
      }
    });
  }

  setPiDefault(cx, id) {
    this.piDefault = id ?? "";
    cx.notify();
    cx.spawn(async () => {
      const cur = this.currentDefault();
      const models = this.checkedModels().map((m) => this.piFullId(m));
      try {
        await api("/setup", {
          method: "PUT",
          body: {
            default_model: cur ? this.piFullId(cur) : null,
            models,
          },
        });
      } catch {
        /* orquestador no alcanza: Guardar lo reintenta */
      }
    });
  }

  rebuild(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await api("/system/rebuild", { method: "POST", body: {} });
        notify({ title: "Imagen reconstruida", body: String(res?.image ?? ""), level: "success" });
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  // ---- W-P2: wizard (D-W1) -----------------------------------------------------------

  // What the orchestrator is missing; empty when complete. Used by the panel section and
  // by step 4 so the person sees what «Finalizar» would be leaving pending.
  pendingParts(s) {
    if (!s) return ["sin datos del orquestador"];
    const parts = [];
    if (!s.agents_selected.length) parts.push("sin agentes elegidos");
    if (!(s.agents ?? []).some((a) => a.configured)) parts.push("ningún agente con credencial");
    if (!s.github?.configured) parts.push("GitHub");
    if (!s.image?.present) parts.push("imagen del runner");
    return parts;
  }

  selectedAgents() {
    return this.wizSelection ?? (this.setup?.agents_selected ?? []);
  }

  anyCredential() {
    return (this.setup?.agents ?? []).some((a) => a.configured);
  }

  toggleAgent(cx, name) {
    const sel = [...this.selectedAgents()];
    const i = sel.indexOf(name);
    if (i >= 0) sel.splice(i, 1);
    else sel.push(name);
    this.wizSelection = sel;
    this.error = null;
    cx.notify();
    // Criterio 2 del plan W-P2: cada clic guarda (PUT /setup), no esperar a finalizar;
    // cerrar con Esc nunca pierde la selección.
    if (!this.setup || this.busy) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        this.setup = await api("/setup", { method: "PUT", body: { agents_selected: sel } });
        this.wizSelection = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  wizBack(cx) {
    this.step = Math.max(1, this.step - 1);
    this.error = null;
    cx.notify();
  }

  wizNext(cx) {
    if (this.busy || !this.setup) return;
    if (this.step === 1) {
      const sel = this.selectedAgents();
      if (sel.length === 0) {
        this.error = "Elige al menos un agente para continuar.";
        cx.notify();
        return;
      }
      // Criterio 2: la selección ya se guardó con cada clic; si alguno falló,
      // se reintenta aquí antes de colar al paso 2.
      if (this.wizSelection === null) {
        this.step = 2;
        this.error = null;
        cx.notify();
        return;
      }
      this.busy = true;
      this.error = null;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          this.setup = await api("/setup", { method: "PUT", body: { agents_selected: sel } });
          this.wizSelection = null;
          this.step = 2;
        } catch (e) {
          this.error = String(e?.message ?? e);
        }
        this.busy = false;
        cx.notify();
      });
      return;
    }
    if (this.step === 2 && !this.anyCredential()) {
      // criterion 3: «Finalizar» exige al menos un agente con credencial; no dejar
      // colar eso tan tarde.
      this.error = "Finalizar exige al menos un agente con credencial: guarda una arriba.";
      cx.notify();
      return;
    }
    this.step = Math.min(4, this.step + 1);
    this.error = null;
    cx.notify();
  }

  wizFinish(cx) {
    if (this.busy) return;
    if (!this.anyCredential()) {
      this.error = "Finalizar exige al menos un agente con credencial.";
      cx.notify();
      return;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // criterion 5: setup_done only via this explicit write (W-P1); the wizard never
        // bothers again, Ajustes keeps showing and editing the state.
        this.setup = await api("/setup", { method: "PUT", body: { setup_done: true } });
        notify({ title: "Configuración guardada", body: "Ajustes siempre muestra y edita el estado.", level: "success" });
        setShared(RELOAD_KEY, Date.now());
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Step 4 rebuild (image plan P2): carries the agents chosen in step 1 so the image is
  // built with runner/setup.sh installing exactly those; it keeps the wizard open to
  // finish after.
  wizRebuild(cx) {
    if (this.rbBusy) return;
    const agents = this.selectedAgents();
    if (!agents.length) {
      this.error = "Elige al menos un agente en el paso 1 antes de reconstruir.";
      cx.notify();
      return;
    }
    this.rbBusy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await api("/system/rebuild", { method: "POST", body: { agents } });
        notify({ title: "Imagen reconstruida", body: String(res?.image ?? ""), level: "success" });
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.rbBusy = false;
      try {
        this.setup = (await api("/setup")) ?? this.setup;
      } catch {}
      cx.notify();
    });
  }

  key(e, cx) {
    if (e.key === "escape") {
      closeOverlay(props().overlay);
      if (this.view === "agy-login") {
        this.cancelAgyLogin(cx, false);
      }
      cx.stop_propagation();
    }
  }

  button(id, text, primary, action) {
    const t = theme();
    return h_flex().id(id).h(UI.button).px(10).items_center().rounded(UI.radius).border_1()
      .border_color(primary ? t.solid : t.border).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(UI.text.small).font_family("JetBrains Mono").font_medium()
      .cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => action(cx)).child(text);
  }

  // «Orquestador»: why the mods can't talk to it and the way out. «Reconectar» forgets the
  // cached token and checks again; «Reiniciar» asks the orchestrator to stop like Ctrl+C
  // and start again with the same command and environment (POST /system/restart);
  // «Arrancar», when it does not answer, opens a tab with the command app:install wrote.
  orchestratorSection() {
    const t = theme();
    const c = this.conn;
    const labels = { ok: "Conectado", down: "No responde", "no-token": "Sin fichero de token", "bad-token": "El token no es de este orquestador", error: "Error al hablar con la API" };
    const busy = { reconnect: "Reconectando…", restart: "Reiniciando…", start: "Arrancando…" }[this.connBusy];
    const status = busy ?? (!c ? "Comprobando…" : labels[c.state] ?? c.state);
    const tone = busy || !c ? t.dim : c.state === "ok" ? t.working : t.blocked;
    const canRestart = c?.state === "ok" || c?.state === "error";
    const needsStart = c?.state === "down" || c?.state === "no-token";
    return v_flex().gap(4)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("ORQUESTADOR"))
      .child(div().id("conn-status").text_size(11.5).font_semibold().text_color(tone).child(status))
      .when(Boolean(c?.detail) && !busy, (el) => el.child(div().text_size(11).text_color(t.dim).child(c.detail)))
      .child(h_flex().gap(6).pt(2)
        .child(this.button("conn-reconnect", "Reconectar", false, (cx) => this.reconnect(cx)))
        .when(canRestart, (el) => el.child(this.button("conn-restart", "Reiniciar orquestador", false, (cx) => this.restartOrchestrator(cx))))
        .when(needsStart, (el) => el.child(this.button("conn-start", "Arrancar orquestador", true, (cx) => this.startOrchestrator(cx)))))
      .when(c?.state === "bad-token", (el) => el.child(div().text_size(11).text_color(t.dim)
        .child("Reinstala apuntando a su token: npm run app:install -- --token-file <data-dir>/token")))
      .child(div().text_size(11).text_color(t.dim)
        .child("Reiniciar no para los runs: los que tienen el contenedor vivo siguen y el orquestador los reconcilia al volver."));
  }

  reconnect(cx) {
    if (this.connBusy) return;
    this.connBusy = "reconnect";
    resetToken();
    cx.notify();
    cx.spawn(async (cx) => {
      this.conn = await diagnose();
      this.connBusy = null;
      this.load(cx);
      notify({ title: "Orquestador", body: this.conn.state === "ok" ? "Conectado" : this.conn.detail, level: this.conn.state === "ok" ? "success" : "error" });
      cx.notify();
    });
  }

  /** Waits until /health is `up` (true) or not (false), up to `ms`. */
  async waitHealth(cx, up, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      let ok = false;
      try {
        await health();
        ok = true;
      } catch {}
      if (ok === up) return true;
      await cx.sleep(500);
    }
    return false;
  }

  restartOrchestrator(cx) {
    if (this.connBusy) return;
    this.connBusy = "restart";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await api("/system/restart", { method: "POST" });
        // It answers first and goes down right after; then the new process comes up.
        await this.waitHealth(cx, false, 10000);
        const back = await this.waitHealth(cx, true, 30000);
        if (!back) throw new Error(`no ha vuelto en 30 s: mira <data-dir>/orchestrator.log (${apiUrl()})`);
        resetToken();
        notify({ title: "Orquestador reiniciado", body: apiUrl(), level: "success" });
      } catch (e) {
        notify({ title: "No se pudo reiniciar", body: String(e?.message ?? e), level: "error" });
      }
      this.connBusy = null;
      this.load(cx);
      cx.notify();
    });
  }

  startOrchestrator(cx) {
    if (this.connBusy) return;
    this.connBusy = "start";
    cx.notify();
    run("tab.new", { name: "bond-app", argv: startCommand(), focus: false });
    cx.spawn(async (cx) => {
      const up = await this.waitHealth(cx, true, 30000);
      resetToken();
      if (!up) notify({ title: "El orquestador no arranca", body: "Mira la pestaña «bond-app»", level: "error" });
      this.connBusy = null;
      this.load(cx);
      cx.notify();
    });
  }

  // W-P2: «Configuración» in the Ajustes panel: the aggregated state at a glance, with
  // «Reabrir asistente» always visible (D-W2). Each piece is edited by the sections below.
  setupSection() {
    const t = theme();
    const s = this.setup;
    const pend = this.pendingParts(s);
    const mark = (name) => {
      const a = s?.agents?.find((x) => x.agent === name);
      return `${name}${a?.configured ? " ✓" : " ✗"}`;
    };
    return v_flex().gap(4)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("CONFIGURACIÓN (W-P2)"))
      .child(div().id("setup-status").text_size(11.5).font_semibold()
        .text_color(!s ? t.dim : s.complete ? t.working : t.blocked)
        .child(!s ? "Sin datos del orquestador" : s.complete ? "Configuración completa" : `Pendiente: ${pend.join(" · ")}`))
      .when(Boolean(s), (el) => el
        .child(div().text_size(11).text_color(t.dim)
          .child(`Agentes elegidos: ${s.agents_selected.length ? s.agents_selected.map(mark).join("  ") : "ninguno"}`))
        .child(div().text_size(11).text_color(t.dim).child(`Asistente: ${s.setup_done ? "terminado" : "sin terminar"}`)))
      .child(h_flex().pt(2)
        .child(this.button("wiz-reopen", "Reabrir asistente", false, () => openOverlay({
          mod: "bond-settings", kind: "dialog", modal: true, width: 560, height: 0.92,
          props: { view: "wizard", step: 1 },
        }))))
      .child(div().text_size(11).text_color(t.dim).child("Cada pieza se edita abajo: gh, credenciales y rebuild."));
  }

  startAgyLogin(cx) {
    this.agyStatus = "starting";
    this.agyUrl = null;
    this.agyEmail = null;
    this.agyError = null;
    this.agyBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await api(`/settings/${this.loginAgent ?? "agy"}/login/start`, { method: "POST" });
        if (res?.status) this.agyStatus = res.status;
        if (res?.url) this.agyUrl = res.url;
        if (res?.email) this.agyEmail = res.email;
        if (res?.error) this.agyError = res.error;
      } catch (e) {
        this.agyStatus = "error";
        this.agyError = String(e?.message ?? e);
      } finally {
        this.agyBusy = false;
        cx.notify();
      }
    });
  }

  pollAgyStatus(cx) {
    cx.spawn(async (cx) => {
      try {
        const res = await api(`/settings/${this.loginAgent ?? "agy"}/login/status`);
        if (!res) return;
        let changed = false;
        if (res.status && res.status !== this.agyStatus) {
          this.agyStatus = res.status;
          changed = true;
        }
        if (res.url && res.url !== this.agyUrl) {
          this.agyUrl = res.url;
          changed = true;
        }
        if (res.email && res.email !== this.agyEmail) {
          this.agyEmail = res.email;
          changed = true;
        }
        if (res.error && res.error !== this.agyError) {
          this.agyError = res.error;
          changed = true;
        }
        if (changed) {
          if (this.agyStatus === "waiting_code") {
            this.agyCode.focus();
          }
          cx.notify();
        }
      } catch {}
    });
  }

  submitAgyCode(cx) {
    const code = this.agyCode.value().trim();
    if (!code) {
      this.agyError = "El código no puede estar vacío.";
      cx.notify();
      return;
    }
    this.agyBusy = true;
    this.agyError = null;
    this.agyStatus = "authenticating";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await api(`/settings/${this.loginAgent ?? "agy"}/login/code`, {
          method: "POST",
          body: { code },
        });
        if (res?.status) this.agyStatus = res.status;
        if (res?.email) this.agyEmail = res.email;
        if (res?.error) this.agyError = res.error;
      } catch (e) {
        this.agyStatus = "error";
        this.agyError = String(e?.message ?? e);
      } finally {
        this.agyBusy = false;
        cx.notify();
      }
    });
  }

  cancelAgyLogin(cx, close = true) {
    const p = props() ?? {};
    cx.spawn(async (cx) => {
      try {
        await api(`/settings/${this.loginAgent ?? "agy"}/login/cancel`, { method: "POST" });
      } catch {}
      if (close && p.overlay) {
        closeOverlay(p.overlay);
      }
    });
  }

  copyToClipboard(text, cx) {
    if (!text) return;
    try {
      if (cx && typeof cx.write_to_clipboard === "function") {
        cx.write_to_clipboard(text);
        notify({ title: "URL copiada", body: "Pégala en tu navegador para autorizar", level: "info" });
        return;
      }
    } catch {}
    try {
      exec("wl-copy", [text]).catch(() => {
        exec("xclip", ["-selection", "clipboard"]).catch(() => {});
      });
    } catch {}
    notify({ title: "URL copiada", body: "Pégala en tu navegador para autorizar", level: "info" });
  }

  finishAgyLogin(cx) {
    const p = props() ?? {};
    cx.spawn(async (cx) => {
      try {
        await api(`/settings/${this.loginAgent ?? "agy"}/login/finish`, { method: "POST" });
      } catch {}
      if (p.overlay) {
        closeOverlay(p.overlay);
      }
    });
  }

  renderAgyLogin(p) {
    const t = theme();
    const L = LOGIN_TEXT[this.loginAgent ?? "agy"];
    const children = [];

    children.push(div().text_size(11.5).text_color(t.dim).child(L.intro));

    if (this.agyStatus === "starting") {
      children.push(
        v_flex().gap(6).py(12).items_center()
          .child(div().text_size(12).text_color(t.muted).child(L.starting))
          .child(div().text_size(11).text_color(t.dim).child(L.startingSub))
      );
    } else if (this.agyStatus === "waiting_code") {
      children.push(
        v_flex().gap(8)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("1. Abre este enlace en tu navegador:"))
          .child(
            h_flex().gap(6).items_center()
              .child(
                div().flex_1().p(8).rounded(UI.radius).border_1().border_color(t.border).bg(t.background).text_size(11).truncate()
                  .child(this.agyUrl || "Cargando URL…")
              )
              .when(Boolean(this.agyUrl), (el) =>
                el.child(
                  this.button("agy-copy-url", "Copiar", false, (cx) => {
                    this.copyToClipboard(this.agyUrl, cx);
                  })
                )
              )
          )
          .child(div().text_size(12).font_semibold().text_color(t.foreground).pt(4).child(L.step2))
          .child(
            Input.new(this.agyCode).h(32).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5)
          )
      );
    } else if (this.agyStatus === "authenticating") {
      children.push(
        v_flex().gap(6).py(12).items_center()
          .child(div().text_size(12).text_color(t.muted).child(L.authenticating))
          .child(div().text_size(11).text_color(t.dim).child("Guardando sesión en el orquestador…"))
      );
    } else if (this.agyStatus === "success") {
      children.push(
        v_flex().gap(8).py(8)
          .child(div().text_size(13).font_semibold().text_color(t.working).child(L.success(this.agyEmail)))
          .child(div().text_size(11.5).text_color(t.dim).child(L.successSub))
      );
    }

    if (this.agyError) {
      children.push(
        div().pt(4).text_size(11.5).text_color(t.blocked).child(`Error: ${this.agyError}`)
      );
    }

    const actions = [];
    if (this.agyStatus === "success") {
      actions.push(this.button("agy-finish", "Listo", true, (cx) => this.finishAgyLogin(cx)));
    } else if (this.agyStatus === "waiting_code") {
      actions.push(this.button("agy-cancel", "Cancelar", false, (cx) => this.cancelAgyLogin(cx)));
      actions.push(this.button("agy-submit", this.agyBusy ? "Enviando…" : "Enviar código", true, (cx) => this.submitAgyCode(cx)));
    } else if (this.agyStatus === "error") {
      actions.push(this.button("agy-cancel", "Cerrar", false, (cx) => this.cancelAgyLogin(cx)));
      actions.push(this.button("agy-retry", "Reintentar", true, (cx) => this.startAgyLogin(cx)));
    } else {
      actions.push(this.button("agy-cancel", "Cancelar", false, (cx) => this.cancelAgyLogin(cx)));
    }

    return this.renderDialog(L.title, children, actions, true);
  }

  renderPanel() {
    const t = theme();
    const row = (c) => {
      const login = LOGIN_TEXT[c.agent];
      const statusText = c.configured
        ? (c.email ? c.email : `credencial${c.provider ? ` · ${c.provider}` : ""}`) + expiryText(c.expires_at)
        : "sin credencial";
      const btnText = login ? login.button : (c.configured ? "Renovar" : "Iniciar");
      return h_flex().id(`cred-${c.agent}`).gap(8).items_center().py(4).font_family("JetBrains Mono")
        .child(div().w(70).text_size(UI.text.body).text_color(t.foreground).child(c.agent))
        .child(div().flex_1().text_size(UI.text.small).text_color(c.configured ? t.working : t.dim).truncate()
          .child(statusText))
        .child(this.button(`renew-${c.agent}`, btnText, false, () => openOverlay({
          mod: "bond-settings", kind: "dialog", modal: true, width: 480, height: 0.92,
          props: login ? { view: "agy-login", agent: c.agent } : { view: "credential", agent: c.agent, provider: c.provider ?? "" },
        })));
    };
    return v_flex().id("bond-settings").size_full().p(10).gap(8).bg(t.chrome).text_color(t.foreground).font_family("JetBrains Mono").overflow_y_scrollbar()
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(UI.text.title).font_semibold().child("Ajustes"))
        .child(div().id("settings-close").w(24).h(22).rounded(UI.radius).flex().items_center().justify_center()
          .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("layout.toggle", { id: "settings" })).child("✕")))
      .child(this.orchestratorSection())
      .child(this.setupSection())
      .child(this.githubSection())
      .child(div().text_size(UI.text.small).font_semibold().text_color(t.muted).child("CREDENCIALES DE AGENTES (D7)"))
      .when(Boolean(this.loadError), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(`API: ${this.loadError}`)))
      .children(this.creds.map(row))
      .child(div().text_size(UI.text.small).text_color(t.dim)
        .child("Sin credencial, los tickets de agy y claude quedan bloqueados (los demás arrancan igual); si una caduca, renuévala aquí."))
      .child(div().pt(8).text_size(UI.text.small).font_semibold().text_color(t.muted).child("IMAGEN DEL RUNNER"))
      .child(this.button("rebuild", "Rebuild…", false, () => openOverlay({
        mod: "bond-settings", kind: "dialog", modal: true, width: 420, props: { view: "rebuild" },
      })))
      .child(div().text_size(UI.text.small).text_color(t.dim).child("El rebuild no toca ni renueva las credenciales."));
  }

  renderDialog(title, body, actions, fit = false) {
    const t = theme();
    // W-P5: con `fit` el diálogo ocupa la altura acotada del overlay (height: 0.92)
    // y el cuerpo rota dentro de ella; sin `fit`, tope de 520 px y botones fijos.
    const bodyWrap = fit
      ? v_flex().flex_1().min_h(0).overflow_y_scrollbar()
      : v_flex().max_h(520).overflow_y_scrollbar();
    return v_flex().id("bond-settings-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().p(18).gap(10).bg(t.popover).rounded(UI.radiusLg).border_1().border_color(t.border).text_color(t.foreground).font_family("JetBrains Mono")
      .when(fit, (el) => el.h_full())
      .child(h_flex().items_center().child(div().flex_1().text_size(UI.text.title + 2).font_semibold().child(title))
        .child(div().text_size(UI.text.small).text_color(t.dim).child("Esc")))
      .child(bodyWrap.gap(10).children(body))
      .when(Boolean(this.error), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(this.error)))
      .child(h_flex().pt(8).gap(8).justify_end().children(actions));
  }

  // ---- W-P2: the wizard itself ---------------------------------------------------------

  wizardStepBody() {
    const t = theme();
    if (!this.setup) return div().text_size(UI.text.small).text_color(t.muted).child("Comprobando estado de la configuración…");
    if (this.step === 1) {
      const sel = this.selectedAgents();
      const rows = (this.setup.agents ?? []).map((a) =>
        h_flex().id(`wiz-agent-${a.agent}`).gap(8).items_center().px(4).py(4).rounded(UI.radius).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.toggleAgent(cx, a.agent))
          .child(div().w(30).text_size(UI.text.body).text_color(sel.includes(a.agent) ? t.working : t.dim)
            .child(sel.includes(a.agent) ? "[x]" : "[ ]"))
          .child(div().text_size(UI.text.body).text_color(t.foreground).child(a.agent)));
      return v_flex().gap(6)
        .child(div().text_size(11.5).text_color(t.muted).child("Con qué agentes vas a trabajar. La imagen del runner soporta estos cinco; los demás entrarán cuando la imagen los soporte."))
        .children(rows)
        .child(div().text_size(11).text_color(t.dim).child("Aquí solo se guarda la selección; las credenciales son en el siguiente paso."));
    }
    if (this.step === 2) {
      const s = this.setup;
      const rows = (s.agents_selected ?? []).map((name) => {
        const state = (s.agents ?? []).find((a) => a.agent === name);
        const c = this.creds.find((x) => x.agent === name);
        const configured = Boolean(state?.configured);
        const bits = [c?.provider, c?.updated_at ? String(c.updated_at).slice(0, 10) : null].filter(Boolean);
        const login = LOGIN_TEXT[name];
        const status = configured ? (c?.email ? c.email : ["credencial", ...bits].join(" · ")) + expiryText(c?.expires_at) : "sin credencial";
        const btnLabel = login ? login.button : (configured ? "Renovar" : "Iniciar");
        return h_flex().id(`wiz-cred-row-${name}`).gap(8).items_center().py(4).font_family("JetBrains Mono")
          .child(div().w(70).text_size(UI.text.body).text_color(t.foreground).child(name))
          .child(div().flex_1().text_size(UI.text.small).text_color(configured ? t.working : t.dim).truncate().child(status))
          .child(this.button(`wiz-cred-${name}`, btnLabel, false, () => openOverlay({
            mod: "bond-settings", kind: "dialog", modal: true, width: 480, height: 0.92,
            props: login ? { view: "agy-login", agent: name } : { view: "credential", agent: name, provider: c?.provider ?? "" },
          })));
      });
      return v_flex().gap(6)
        .child(div().text_size(11.5).text_color(t.muted).child("Inicia sesión con cada agente y pega aquí su config (D7). Hace falta al menos un agente con credencial para poder finalizar."))
        .child(div().text_size(11).text_color(t.dim).child("pi no necesita escribir JSON: «Iniciar» abre el formulario «modelo local / OpenAI-compatible» (nombre, URL, clave opcional); al salir del campo URL se cargan los modelos del provider para marcarlos con checkboxes, y entre ellos se elige el de sugerencias. El paquete supi aún no está en la imagen del runner (P2 del plan de la imagen, pendiente): la elección se guarda y queda inactiva hasta que lo incluya. La config completa se sigue pudiendo pegar en «modo avanzado»."))
        .when(rows.length === 0, (el) => el.child(div().text_size(UI.text.small).text_color(t.dim).child("No hay agentes elegidos: vuelve atrás y elige al menos uno.")))
        .children(rows)
        .when(!this.anyCredential(), (el) => el.child(div().text_size(11).text_color(t.blocked).child("Finalizar exige al menos un agente con credencial.")));
    }
    if (this.step === 3) {
      return v_flex().gap(6)
        .child(this.githubSection())
        .child(div().text_size(11).text_color(t.dim).child("Sin GitHub no se podrán clonar los repos al lanzar tickets; puedes conectarlo luego desde Ajustes."));
    }
    const img = this.setup.image ?? {};
    return v_flex().gap(6)
      .child(div().text_size(11.5).text_color(t.muted).child("La imagen del runner se construye con «Rebuild», con las versiones fijadas de bond, hc y los agentes elegidos en el paso 1."))
      .child(div().id("wiz-image-state").text_size(UI.text.small).font_semibold()
        .text_color(img.present ? t.working : t.blocked)
        .child(img.present ? `imagen presente${img.agents?.length ? ` · agentes en la imagen: ${img.agents.join(", ")}` : ""}` : "imagen ausente: «Rebuild» la construye"))
      .child(div().text_size(11).text_color(t.dim)
        .child(this.selectedAgents().length
          ? `Rebuild instalará en la imagen: ${this.selectedAgents().join(", ")} (más gh y la CLI de Azure DevOps).`
          : "Aún no has elegido agentes: «Rebuild» construiría la imagen mínima (pi)."))
      .child(h_flex().gap(6)
        .child(this.button("wiz-rebuild", this.rbBusy ? "Reconstruyendo…" : "Rebuild", false, (cx) => this.wizRebuild(cx))))
      .when(!this.setup.complete, (el) => el.child(div().text_size(11).text_color(t.dim).child(`Al finalizar quedará pendiente: ${this.pendingParts(this.setup).join(" · ")}. Podrás arreglarlo desde Ajustes.`)));
  }

  renderWizard() {
    const t = theme();
    const titles = ["agentes", "credenciales", "GitHub", "imagen"];
    const steps = h_flex().gap(10).items_center()
      .children(titles.map((title, i) => div().id(`wiz-step-${i + 1}`).text_size(UI.text.tiny).font_semibold()
        .text_color(this.step === i + 1 ? t.accent : t.dim).child(`${i + 1} ${title}`)));
    const actions = [];
    if (this.step > 1) actions.push(this.button("wiz-back", "Atrás", false, (cx) => this.wizBack(cx)));
    actions.push(this.step < 4
      ? this.button("wiz-next", this.busy && this.step === 1 ? "Guardando…" : "Siguiente", true, (cx) => this.wizNext(cx))
      : this.button("wiz-finish", this.busy ? "Guardando…" : "Finalizar", true, (cx) => this.wizFinish(cx)));
    return v_flex().id("bond-wizard").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().h_full().p(18).gap(10).bg(t.popover).rounded(UI.radiusLg).border_1().border_color(t.border).text_color(t.foreground).font_family("JetBrains Mono")
      .child(h_flex().items_center().child(div().flex_1().text_size(UI.text.title + 2).font_semibold().child("Asistente de configuración"))
        .child(div().text_size(UI.text.small).text_color(t.dim).child(`PASO ${this.step} DE 4 · Esc`)))
      .child(steps)
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().gap(10).child(this.wizardStepBody()))
      .when(Boolean(this.loadError), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(`API: ${this.loadError}`)))
      .when(Boolean(this.error), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(this.error)))
      .child(h_flex().pt(8).gap(8).justify_end().children(actions))
      .child(div().text_size(UI.text.tiny).text_color(t.dim).child("Esc cierra sin perder lo guardado; «Reabrir asistente» en Ajustes abre de nuevo cuando quieras."));
  }

  // W-P3: the pi credential dialog, built from the four fields (pi-models.js makes the
  // models.json); «modo avanzado» swaps to the full-JSON paste from W-P2.
  renderPiCredential(p) {
    const t = theme();
    const label = (txt) => div().text_size(11).font_semibold().text_color(t.muted).child(txt);
    const input = (state) => Input.new(state).h(32).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5);
    if (this.advanced) {
      return this.renderDialog(`Credencial de ${p.agent}`, [
        div().text_size(11.5).text_color(t.dim).child("Modo avanzado: pega el models.json completo del agente (D7). Se guarda en el orquestador y llega a cada run por stdin; no va en la imagen."),
        Input.new(this.provider).h(32).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5),
        Textarea.new(this.config).h(150).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12),
      ], [
        this.button("cred-back", "Volver", false, () => closeOverlay(p.overlay)),
        this.button("cred-mode", "Usar el formulario", false, (cx) => this.toggleMode(cx)),
        this.button("cred-save", this.busy ? "Guardando…" : "Guardar", true, (cx) => this.saveCredential(cx)),
      ], true);
    }
    return this.renderDialog("Credencial de pi · modelo local / OpenAI-compatible", [
      div().text_size(11.5).text_color(t.dim).child("Pi se conecta a un endpoint compatible (Ollama, LM Studio, vLLM, una LAN…). El wizard monta el models.json por ti; no se comprueba la red: se guarda tal cual. La lista de modelos se carga sola al salir del campo URL."),
      label("NOMBRE DEL PROVIDER"),
      input(this.piName),
      label("BASE URL"),
      input(this.piUrl),
      div().text_size(11).text_color(t.dim).child("Si no le pones ruta, se añade /v1 (donde suelen servir estos servidores)."),
      label("API KEY (OPCIONAL)"),
      input(this.piKey),
      div().text_size(11).text_color(t.dim).child("pi exige que el provider lleve una clave aunque el servidor no la compruebe: si la tuya no pide, escribe «none». Con una URL vacía, rellénala siempre."),
      // W-P5: no «Cargar» button and no duplicated MODELOS field: the list loads on the
      // URL blur (tiny animated line while waiting) and the checkboxes are the only UI.
      ...(this.piListBusy
        ? [h_flex().id("pi-loading").gap(6).items_center().child(div().text_size(11).text_color(t.working)
            .child(`Cargando modelos del provider ${"·".repeat(this.piSpin + 1)}`))]
        : []),
      // Criterio 1: with an unreachable URL the only fallback is this compact manual field.
      ...(this.piListError
        ? [div().id("pi-list-error").text_size(11).text_color(t.blocked).child(this.piListError),
           label("MODELOS (IDS, UNO POR LÍNEA)"),
           Textarea.new(this.piModels).h(72).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12)]
        : []),
      ...(this.piModelList
        ? [div().text_size(11).text_color(t.dim)
            .child(`${this.piModelList.length} del provider: marca los que vayas a usar; solo esos entran en el models.json.`),
           ...[...new Set([...this.piModelList, ...this.checkedModels()])].map((id) => {
            const on = this.checkedModels().includes(id);
            return h_flex().id(`pi-model-${slug(id)}`).gap(8).items_center().px(4).py(2).rounded(UI.radius).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.togglePiModel(cx, id))
              .child(div().w(34).text_size(UI.text.body).text_color(on ? t.working : t.dim).child(on ? "[x]" : "[ ]"))
              .child(div().flex_1().text_size(UI.text.small).text_color(t.foreground).truncate().child(id));
          })]
        : []),
      // Elegir modelo de trabajo por defecto y «para sugerencias» solo entre los marcados.
      ...(this.checkedModels().length > 0 ? [this.piDefaultModelArea(), this.piSuggestionsArea()] : []),
    ], [
      this.button("cred-back", "Volver", false, () => closeOverlay(p.overlay)),
      this.button("cred-mode", "Modo avanzado: pegar JSON", false, (cx) => this.toggleMode(cx)),
      this.button("cred-save", this.busy ? "Guardando…" : "Guardar", true, (cx) => this.saveCredential(cx)),
    ], true);
  }

  toggleMode(cx) {
    this.advanced = !this.advanced;
    this.error = null;
    cx.notify();
  }

  /** D-M1: «modelo por defecto» se elige entre los marcados; primero con tools si se puede. */
  piDefaultModelArea() {
    const t = theme();
    const cur = this.currentDefault();
    const row = (domId, value, text) => {
      const on = cur === value;
      return h_flex().id(domId).gap(8).items_center().px(4).py(2).rounded(UI.radius).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.setPiDefault(cx, value))
        .child(div().w(34).text_size(UI.text.body).text_color(on ? t.working : t.dim).child(on ? "[•]" : "[ ]"))
        .child(div().flex_1().text_size(UI.text.small).text_color(t.foreground).truncate().child(text));
    };
    return v_flex().gap(2)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("MODELO DE TRABAJO POR DEFECTO"))
      .children(this.checkedModels().map((id) =>
        row(`pi-def-${slug(id)}`, id, id + (this.piDefault === undefined && cur === id ? " · sugerido" : ""))))
      .child(row("pi-def-none", null, "sin modelo por defecto"))
      .child(div().text_size(11).text_color(t.dim)
        .child("Se usa en los runs de tickets que no especifiquen modelo. Si el ticket trae uno explícito, manda el del ticket."));
  }

  /** W-P4: «para sugerencias» se elige solo entre los marcados; la heurística propone
   * cuando nadie ha tocado todavía, y «sin sugerencias» guarda null. */
  piSuggestionsArea() {
    const t = theme();
    const cur = this.currentSuggest();
    const row = (domId, value, text) => {
      const on = cur === value;
      return h_flex().id(domId).gap(8).items_center().px(4).py(2).rounded(UI.radius).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.setPiSuggest(cx, value))
        .child(div().w(34).text_size(UI.text.body).text_color(on ? t.working : t.dim).child(on ? "[•]" : "[ ]"))
        .child(div().flex_1().text_size(UI.text.small).text_color(t.foreground).truncate().child(text));
    };
    return v_flex().gap(2)
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("MODELO PARA SUGERENCIAS"))
      .children(this.checkedModels().map((id) =>
        row(`pi-sug-${slug(id)}`, id, id + (this.piSuggest === undefined && cur === id ? " · sugerido" : ""))))
      .child(row("pi-sug-none", null, "sin sugerencias"))
      .child(div().text_size(11).text_color(t.dim)
        .child("Lo usa el paquete supi dentro del contenedor. Mientras la imagen del runner no lo incluya (P2 del plan de la imagen, pendiente), la elección se guarda y queda inactiva."));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    if (this.view === "wizard") return this.renderWizard();
    if (this.view === "credential" && this.isPi) return this.renderPiCredential(p);
    if (this.view === "credential") {
      return this.renderDialog(`Credencial de ${p.agent}`, [
        div().text_size(11.5).text_color(t.dim).child("Pega la config del agente tras iniciar sesión (D7). Se guarda en el orquestador y llega a cada run por stdin; no va en la imagen."),
        Input.new(this.provider).h(32).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5),
        Textarea.new(this.config).h(150).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12),
      ], [
        this.button("cred-back", "Volver", false, () => closeOverlay(p.overlay)),
        this.button("cred-save", this.busy ? "Guardando…" : "Guardar", true, (cx) => this.saveCredential(cx)),
      ], true);
    }
    if (this.view === "agy-login") return this.renderAgyLogin(p);
    if (this.view === "rebuild") {
      return this.renderDialog("¿Reconstruir la imagen del runner?", [
        div().text_size(12.5).text_color(t.muted).child("Trae las versiones fijadas de bond, hc y los agentes. Puede tardar minutos. No toca las credenciales."),
      ], [
        this.button("rb-back", "Volver", false, () => closeOverlay(p.overlay)),
        this.button("rb-go", this.busy ? "Reconstruyendo…" : "Rebuild", true, (cx) => this.rebuild(cx)),
      ]);
    }
    return this.renderPanel();
  }
}
