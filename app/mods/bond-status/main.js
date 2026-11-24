// bond-status: the bond layout's status bar (P6 criterion 4). At a glance: whether the
// orchestrator's API answers, the GitHub credential (D20), herdr-app's and hc's versions
// against the minimums bond-app is tested with, and how many runs are active. Clicking the
// API or GitHub item opens the Ajustes panel (layout.show of the `settings` node).
// It only reads: GET /health (no token), /settings/github and /runs, every 5 s. A token
// problem (no token file, a rotated token: 401) is told apart from the API being down.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, updates, openOverlay } from "herdr";
import { api, health } from "./api.js";
import { UI, settingsOverlay } from "./brand.js";
import { statusSummary, compareVersions, MIN_HERDR_APP, MIN_HC, POLL_MS } from "./model.js";

export default class BondStatus extends View {
  init(_props, cx) {
    this.state = { api: null, github: null, runs: null }; // null: not known yet
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
  }

  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      const next = { api: null, github: null, runs: null, error: null };
      try {
        await health();
        next.api = { ok: true };
        try {
          const [github, runs] = await Promise.all([api("/settings/github"), api("/runs")]);
          next.github = github ?? { configured: false };
          next.runs = runs ?? [];
        } catch (e) {
          next.error = String(e?.message ?? e);
        }
      } catch (e) {
        next.api = { ok: false, error: String(e?.message ?? e) };
      } finally {
        this.refreshing = false;
      }
      this.state = next;
      cx.notify();
    });
  }

  openSettings(section) {
    openOverlay(settingsOverlay(section ? { section } : {}));
  }

  item(id, dot, text, color, onClick) {
    const t = theme();
    return h_flex().id(id).flex_none().gap(6).items_center().px(6).h(20).rounded(UI.radius)
      .font_family("JetBrains Mono")
      .when(Boolean(onClick), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => onClick()))
      .when(Boolean(dot), (el) => el.child(div().size(6).rounded(3).flex_none().bg(dot)))
      .child(div().text_color(color ?? t.muted).child(text));
  }

  render() {
    const t = theme();
    const u = updates();
    const s = statusSummary(this.state, { app: u?.app?.version ?? null, core: u?.core?.version ?? null });
    const tone = { ok: t.working, warn: t.bond_blocked ?? t.blocked, bad: t.blocked, unknown: t.dim };
    const version = (name, have, min) => {
      const ok = have && compareVersions(have, min) >= 0;
      return this.item(`st-${name}`, null, `${name} ${have ?? "?"}${ok ? "" : ` (mín. ${min})`}`, ok ? t.dim : t.blocked);
    };
    return h_flex().id("bond-status").size_full().px(8).gap(4).items_center().bg(t.chrome)
      .border_t(1).border_color(t.border).text_size(UI.text.small).font_family("JetBrains Mono").text_color(t.muted)
      .child(this.item("st-api", tone[s.api.tone], s.api.text, null, () => this.openSettings("orchestrator")))
      .child(this.item("st-github", tone[s.github.tone], s.github.text, null, () => this.openSettings("github")))
      .child(this.item("st-runs", s.runs.active > 0 ? t.bond_running ?? t.working : t.dim, s.runs.text, null, null))
      .child(div().flex_1())
      .child(version("herdr-app", s.versions.app, MIN_HERDR_APP))
      .child(version("hc", s.versions.core, MIN_HC));
  }
}
