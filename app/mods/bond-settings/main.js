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
import { api } from "./api.js";
import { UI } from "./brand.js";
import { buildPiModelsDoc, validateConfigJson, normalizeBaseUrl, parseModelIds, suggestSuggestionModel, toggleModelLine } from "./pi-models.js";

const RELOAD_KEY = "bond.settings.reload";

/** DOM-safe id fragment for a provider model id (they carry :, / and spaces). */
const slug = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, "_");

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
      cx.spawn(async (cx) => {
        try {
          const s = await api("/setup");
          if (typeof s?.suggestions_model === "string") this.piSavedSuggestions = s.suggestions_model;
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

    this.creds = [];
    this.loadError = null;
    this.github = null; // what the orchestrator has stored: { configured, login }
    this.ghLocal = null; // the host's gh session: { installed, login, ok }
    this.ghBusy = false;
    this.setup = null; // W-P2 «Configuración»: el agregado de GET /setup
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
          try {
            await api("/setup", { method: "PUT", body: { suggestions_model: this.currentSuggest() } });
          } catch (e) {
            notify({ title: "Credencial guardada, pero no el modelo de sugerencias", body: String(e?.message ?? e), level: "warning" });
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

  /** Current suggestions pick: the explicit one, else the saved one if still checked,
   * else the heuristic proposal (free → cheap → first) over the checked models. */
  currentSuggest() {
    if (this.piSuggest !== undefined) return this.piSuggest || null;
    const checked = this.checkedModels();
    if (this.piSavedSuggestions && checked.includes(this.piSavedSuggestions)) return this.piSavedSuggestions;
    return suggestSuggestionModel(checked);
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
        this.piListError = `No se pudieron listar los modelos (${String(e?.message ?? e)}). Puedes escribirlos a mano arriba.`;
        this.piModelList = null;
      } finally {
        this.piListBusy = false;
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

  // Step 4 rebuild: plain (POST /system/rebuild does not take an agent list until the
  // image plan's P2 is accepted), and it keeps the wizard open to finish after.
  wizRebuild(cx) {
    if (this.rbBusy) return;
    this.rbBusy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await api("/system/rebuild", { method: "POST", body: {} });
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
          mod: "bond-settings", kind: "dialog", modal: true, width: 560,
          props: { view: "wizard", step: 1 },
        }))))
      .child(div().text_size(11).text_color(t.dim).child("Cada pieza se edita abajo: gh, credenciales y rebuild."));
  }

  renderPanel() {
    const t = theme();
    const row = (c) => h_flex().id(`cred-${c.agent}`).gap(8).items_center().py(4).font_family("JetBrains Mono")
      .child(div().w(70).text_size(UI.text.body).text_color(t.foreground).child(c.agent))
      .child(div().flex_1().text_size(UI.text.small).text_color(c.configured ? t.working : t.dim).truncate()
        .child(c.configured ? `credencial${c.provider ? ` · ${c.provider}` : ""}` : "sin credencial"))
      .child(this.button(`renew-${c.agent}`, c.configured ? "Renovar" : "Iniciar", false, () => openOverlay({
        mod: "bond-settings", kind: "dialog", modal: true, width: 480,
        props: { view: "credential", agent: c.agent, provider: c.provider ?? "" },
      })));
    return v_flex().id("bond-settings").size_full().p(10).gap(8).bg(t.chrome).text_color(t.foreground).font_family("JetBrains Mono").overflow_y_scrollbar()
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(UI.text.title).font_semibold().child("Ajustes"))
        .child(div().id("settings-close").w(24).h(22).rounded(UI.radius).flex().items_center().justify_center()
          .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("layout.toggle", { id: "settings" })).child("✕")))
      .child(this.setupSection())
      .child(this.githubSection())
      .child(div().text_size(UI.text.small).font_semibold().text_color(t.muted).child("CREDENCIALES DE AGENTES (D7)"))
      .when(Boolean(this.loadError), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(`API: ${this.loadError}`)))
      .children(this.creds.map(row))
      .child(div().text_size(UI.text.small).text_color(t.dim)
        .child("Los tickets de agentes sin credencial no se bloquean; si una caduca, renuévala aquí."))
      .child(div().pt(8).text_size(UI.text.small).font_semibold().text_color(t.muted).child("IMAGEN DEL RUNNER"))
      .child(this.button("rebuild", "Rebuild…", false, () => openOverlay({
        mod: "bond-settings", kind: "dialog", modal: true, width: 420, props: { view: "rebuild" },
      })))
      .child(div().text_size(UI.text.small).text_color(t.dim).child("El rebuild no toca ni renueva las credenciales."));
  }

  renderDialog(title, body, actions) {
    const t = theme();
    return v_flex().id("bond-settings-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().p(18).gap(10).bg(t.popover).rounded(UI.radiusLg).border_1().border_color(t.border).text_color(t.foreground).font_family("JetBrains Mono")
      .child(h_flex().items_center().child(div().flex_1().text_size(UI.text.title + 2).font_semibold().child(title))
        .child(div().text_size(UI.text.small).text_color(t.dim).child("Esc")))
      .children(body)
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
        const status = configured ? ["credencial", ...bits].join(" · ") : "sin credencial";
        return h_flex().id(`wiz-cred-row-${name}`).gap(8).items_center().py(4).font_family("JetBrains Mono")
          .child(div().w(70).text_size(UI.text.body).text_color(t.foreground).child(name))
          .child(div().flex_1().text_size(UI.text.small).text_color(configured ? t.working : t.dim).truncate().child(status))
          .child(this.button(`wiz-cred-${name}`, configured ? "Renovar" : "Iniciar", false, () => openOverlay({
            mod: "bond-settings", kind: "dialog", modal: true, width: 480,
            props: { view: "credential", agent: name, provider: c?.provider ?? "" },
          })));
      });
      return v_flex().gap(6)
        .child(div().text_size(11.5).text_color(t.muted).child("Inicia sesión con cada agente y pega aquí su config (D7). Hace falta al menos un agente con credencial para poder finalizar."))
        .child(div().text_size(11).text_color(t.dim).child("pi no necesita escribir JSON: «Iniciar» abre el formulario «modelo local / OpenAI-compatible» (nombre, URL, clave opcional y modelos); «Cargar del provider» lista los modelos para marcarlos con checkboxes y entre ellos se elige el de sugerencias. El paquete supi aún no está en la imagen del runner (P2 del plan de la imagen, pendiente): la elección se guarda y queda inactiva hasta que lo incluya. La config completa se sigue pudiendo pegar en «modo avanzado»."))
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
      .child(div().text_size(11.5).text_color(t.muted).child("La imagen del runner se construye con «Rebuild», con las versiones fijadas de bond, hc y los agentes."))
      .child(div().id("wiz-image-state").text_size(UI.text.small).font_semibold()
        .text_color(img.present ? t.working : t.blocked)
        .child(img.present ? `imagen presente${img.agents?.length ? ` · agentes en la imagen: ${img.agents.join(", ")}` : ""}` : "imagen ausente: «Rebuild» la construye"))
      .child(div().text_size(11).text_color(t.muted)
        .child("Nota: el orquestador aún no acepta la lista de agentes en el rebuild (eso es la P2 del plan de la imagen, aún no aceptada); este rebuild es plano, con las versiones fijadas del script."))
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
      .w_full().p(18).gap(10).bg(t.popover).rounded(UI.radiusLg).border_1().border_color(t.border).text_color(t.foreground).font_family("JetBrains Mono")
      .child(h_flex().items_center().child(div().flex_1().text_size(UI.text.title + 2).font_semibold().child("Asistente de configuración"))
        .child(div().text_size(UI.text.small).text_color(t.dim).child(`PASO ${this.step} DE 4 · Esc`)))
      .child(steps)
      .child(this.wizardStepBody())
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
      ]);
    }
    return this.renderDialog("Credencial de pi · modelo local / OpenAI-compatible", [
      div().text_size(11.5).text_color(t.dim).child("Pi se conecta a un endpoint compatible (Ollama, LM Studio, vLLM, una LAN…). El wizard monta el models.json por ti; no se comprueba la red: se guarda tal cual. La lista de modelos solo se pide al pulsar «Cargar del provider»."),
      label("NOMBRE DEL PROVIDER"),
      input(this.piName),
      label("BASE URL"),
      input(this.piUrl),
      div().text_size(11).text_color(t.dim).child("Si no le pones ruta, se añade /v1 (donde suelen servir estos servidores)."),
      label("API KEY (OPCIONAL)"),
      input(this.piKey),
      label("MODELOS (IDS, UNO POR LÍNEA)"),
      Textarea.new(this.piModels).h(88).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12),
      h_flex().gap(6).items_center()
        .child(this.button("pi-load-models", this.piListBusy ? "Cargando modelos…" : "Cargar del provider", false, (cx) => this.loadPiModels(cx)))
        .when(Boolean(this.piModelList), (el) => el.child(div().text_size(11).text_color(t.dim)
          .child(`${this.piModelList.length} del provider: marca los que vayas a usar; solo esos entran en el models.json.`))),
      // Criterio 1: con URL inalcanzable, aviso; la entrada manual sigue operativa arriba.
      ...(this.piListError
        ? [div().id("pi-list-error").text_size(11).text_color(t.blocked).child(this.piListError)]
        : []),
      // Cargada la lista, multiselector de checkboxes: marcar añade/quita la línea del
      // textarea, que es lo que luego serializa el builder (criterio 2).
      ...(this.piModelList
        ? this.piModelList.map((id) => {
            const on = this.checkedModels().includes(id);
            return h_flex().id(`pi-model-${slug(id)}`).gap(8).items_center().px(4).py(2).rounded(UI.radius).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.togglePiModel(cx, id))
              .child(div().w(34).text_size(UI.text.body).text_color(on ? t.working : t.dim).child(on ? "[x]" : "[ ]"))
              .child(div().flex_1().text_size(UI.text.small).text_color(t.foreground).truncate().child(id));
          })
        : []),
      // Elegir «para sugerencias» solo entre los marcados (heurística free → barato →
      // primero, o «sin sugerencias»). La elección viaja en PUT /setup y el orquestador
      // la inyecta por run como ~/.pi/agent/supi/config.json.
      ...(this.checkedModels().length > 0 ? [this.piSuggestionsArea()] : []),
    ], [
      this.button("cred-back", "Volver", false, () => closeOverlay(p.overlay)),
      this.button("cred-mode", "Modo avanzado: pegar JSON", false, (cx) => this.toggleMode(cx)),
      this.button("cred-save", this.busy ? "Guardando…" : "Guardar", true, (cx) => this.saveCredential(cx)),
    ]);
  }

  toggleMode(cx) {
    this.advanced = !this.advanced;
    this.error = null;
    cx.notify();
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
      ]);
    }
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
