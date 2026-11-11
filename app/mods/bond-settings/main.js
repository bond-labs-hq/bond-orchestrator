// bond-settings: bond-app's settings in herdr-app (P3 criterion 5, D7). Which agents have
// a credential and which don't, renewing one, and rebuilding the runner image, with the
// same API the web board of P2 used. Also shows herdr-app and hc versions against the
// minimums bond-app is tested with.
//
// Props: none (the panel), or { view: "credential", agent, provider } /
// { view: "rebuild" } when this mod is opened as a dialog by the panel itself.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { props, theme, openOverlay, closeOverlay, notify, updates, shared, setShared, exec, run } from "herdr";
import { api } from "./api.js";

const MIN_HERDR_APP = "0.1.12";
const MIN_HC = "0.1.17";
const RELOAD_KEY = "bond.settings.reload";

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export default class BondSettings extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.view ?? "panel";
    this.busy = false;
    this.error = null;
    this.handle = cx.focus_handle();
    if (this.view === "credential") {
      this.provider = InputState.new({ placeholder: "proveedor (opcional)", value: p.provider ?? "" });
      this.config = TextareaState.new({ placeholder: "config JSON del agente: sustituye a la anterior" });
      this.config.set_rows(8);
      this.config.focus();
      return;
    }
    if (this.view === "rebuild") return;

    this.creds = [];
    this.loadError = null;
    this.github = null; // what the orchestrator has stored: { configured, login }
    this.ghLocal = null; // the host's gh session: { installed, login, ok }
    this.ghBusy = false;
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
    const configJson = this.config.value().trim();
    if (!configJson) {
      this.error = "La config no puede estar vacía.";
      cx.notify();
      return;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await api(`/settings/credentials/${encodeURIComponent(p.agent)}`, {
          method: "PUT",
          body: { config_json: configJson, provider: this.provider.value().trim() || undefined },
        });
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

  key(e, cx) {
    if (e.key === "escape") {
      closeOverlay(props().overlay);
      cx.stop_propagation();
    }
  }

  button(id, text, primary, action) {
    const t = theme();
    return h_flex().id(id).h(26).px(10).items_center().rounded(6).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium()
      .cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => action(cx)).child(text);
  }

  versions() {
    const t = theme();
    const u = updates();
    const app = u?.app?.version ?? null;
    const core = u?.core?.version ?? null;
    const line = (name, have, min) => {
      const ok = have && compareVersions(have, min) >= 0;
      return div().text_size(11).text_color(ok ? t.dim : t.blocked)
        .child(`${name} ${have ?? "?"} (mínimo ${min})${ok ? "" : " · actualiza"}`);
    };
    return v_flex().gap(2).child(line("herdr-app", app, MIN_HERDR_APP)).child(line("hc", core, MIN_HC));
  }

  renderPanel() {
    const t = theme();
    const row = (c) => h_flex().id(`cred-${c.agent}`).gap(8).items_center().py(4)
      .child(div().w(70).text_size(12.5).text_color(t.foreground).child(c.agent))
      .child(div().flex_1().text_size(11).text_color(c.configured ? t.working : t.dim).truncate()
        .child(c.configured ? `credencial${c.provider ? ` · ${c.provider}` : ""}` : "sin credencial"))
      .child(this.button(`renew-${c.agent}`, c.configured ? "Renovar" : "Iniciar", false, () => openOverlay({
        mod: "bond-settings", kind: "dialog", modal: true, width: 480,
        props: { view: "credential", agent: c.agent, provider: c.provider ?? "" },
      })));
    return v_flex().id("bond-settings").size_full().p(10).gap(8).bg(t.chrome).text_color(t.foreground).overflow_y_scrollbar()
      .child(div().text_size(14).font_semibold().child("bond · ajustes"))
      .child(this.githubSection())
      .child(div().text_size(11).font_semibold().text_color(t.muted).child("CREDENCIALES DE AGENTES (D7)"))
      .when(Boolean(this.loadError), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(`API: ${this.loadError}`)))
      .children(this.creds.map(row))
      .child(div().text_size(11).text_color(t.dim)
        .child("Los tickets de agentes sin credencial no se bloquean; si una caduca, renuévala aquí."))
      .child(div().pt(8).text_size(11).font_semibold().text_color(t.muted).child("IMAGEN DEL RUNNER"))
      .child(this.button("rebuild", "Rebuild…", false, () => openOverlay({
        mod: "bond-settings", kind: "dialog", modal: true, width: 420, props: { view: "rebuild" },
      })))
      .child(div().text_size(11).text_color(t.dim).child("El rebuild no toca ni renueva las credenciales."))
      .child(div().pt(8).text_size(11).font_semibold().text_color(t.muted).child("VERSIONES"))
      .child(this.versions());
  }

  renderDialog(title, body, actions) {
    const t = theme();
    return v_flex().id("bond-settings-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().p(18).gap(10).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child(title))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .children(body)
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .child(h_flex().pt(8).gap(8).justify_end().children(actions));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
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
