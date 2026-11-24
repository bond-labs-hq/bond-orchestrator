// bond-titlebar: the bond layout's own title bar (the layout sets "titlebar": "none").
// It sits in a window_drag block: dragging it moves the window, a double-click maximizes.
// Where the system draws no window buttons (window().buttons: Linux, Windows) it draws
// minimize, maximize/restore and close; on macOS the traffic lights stay, so it leaves room.
//
// Top Navigation Bar matching opendesign:
// - Left: Bond logo (isotype + wordmark) and version chip (version.js, from package.json)
// - Center: Global metrics banner: Tablero: N tickets, per-state dot counters, Gasto: $x / $y
// - Right: Search input ("Buscar ticket o rama..."), + Nuevo Ticket (primary), Theme switcher (sun icon), Settings (layout.toggle)
import { View, div, svg, image } from "gpui-kit";
import { h_flex, Input, InputState } from "gpui-base";
import { run, theme, layout, window as win, shared, setShared, openOverlay } from "herdr";
import { logo, UI, stateColor, isDark, settingsOverlay } from "./brand.js";
import { VERSION } from "./version.js";

const ICONS = "mods/bond-titlebar";
// Costes fuera por defecto (decisión 2026-11-19); mismo flag que CONFIG.costs en
// los mods de API — los mods no comparten carpeta, así que se duplica (como brand.js).
// Cuando haya configuración en Ajustes, esto será ese valor.
const COSTS = false;
const LOGO_H = 16; // isotype height

// A control inside the draggable bar: its presses are its own, not the window's.
function own(el) {
  return el
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation());
}

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const FILTER_KEY = "bond.board.filter";

export default class BondTitlebar extends View {
  init(_props, cx) {
    const filter = shared(FILTER_KEY) ?? {};
    const initialSearch = String(filter.text ?? shared("bond.search") ?? "");
    this.search = InputState.new({ value: initialSearch, placeholder: "Buscar ticket o rama..." });
    this.search.on("change", (_e, cx) => {
      const val = this.search.value();
      setShared("bond.search", val);
      setShared(FILTER_KEY, { ...(shared(FILTER_KEY) ?? {}), text: val });
      cx.notify();
    });
    this.seenStats = null;
    cx.timer.every(1000, (cx) => {
      const stats = shared("bond.board_stats");
      let dirty = false;
      if (stats !== this.seenStats) {
        this.seenStats = stats;
        dirty = true;
      }
      const currentSearch = (shared(FILTER_KEY) ?? {}).text ?? shared("bond.search");
      if (currentSearch !== undefined && currentSearch !== this.search.value()) {
        this.search.set_value(String(currentSearch ?? ""));
        dirty = true;
      }
      if (dirty) cx.notify();
    });
  }

  windowButton(id, icon, command, danger) {
    const t = theme();
    return own(
      div().id(id).flex_none().w(28).h(24).rounded(UI.radius).flex().items_center().justify_center()
        .text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(danger ? t.blocked : t.hover).text_color(danger ? t.solid_foreground : t.foreground))
        .on_click(() => run(command))
        .child(svg(`${ICONS}/${icon}.svg`).size(14)),
    );
  }

  /** Settings opens the Ajustes dialog (a modal, not a block of the layout any more). */
  settingsButton() {
    const t = theme();
    return own(
      h_flex().id("bt-settings").flex_none().h(26).px(8).gap(5).rounded(UI.radius).items_center().cursor_pointer()
        .text_size(UI.text.small).font_family(UI.fontSans).font_medium()
        .bg(t.raised).text_color(t.muted).border_1().border_color(t.border)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => openOverlay(settingsOverlay()))
        .child(svg(`${ICONS}/settings.svg`).size(13))
        .child("Settings"),
    );
  }

  panelButton(id, icon, label, node) {
    const t = theme();
    const n = findNode(layout(), node);
    const shown = Boolean(n) && !n.hidden;
    return own(
      h_flex().id(id).flex_none().h(26).px(8).gap(5).rounded(UI.radius).items_center().cursor_pointer()
        .text_size(UI.text.small).font_family(UI.fontSans).font_medium()
        .bg(shown ? t.selected : t.raised)
        .text_color(shown ? t.foreground : t.muted)
        .border_1().border_color(shown ? t.accent : t.border)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("layout.toggle", { id: node }))
        .child(svg(`${ICONS}/${icon}.svg`).size(13))
        .child(label),
    );
  }

  render() {
    const t = theme();
    const w = win() ?? { platform: null, buttons: false, maximized: false, active: true };
    const mac = w.platform === "macos";
    const l = logo(t);
    const wordH = LOGO_H * 0.8;

    const stats = shared("bond.board_stats") ?? null;
    // Sin una carga exitosa no hay estadísticas: «—», nunca ceros que parecen reales
    // (decisión 2026-11-19).
    const hasStats = Boolean(stats);
    const totalTickets = Number(stats?.total ?? 0);
    const counts = stats?.counts ?? { ready: 0, running: 0, waiting: 0, finished: 0, error: 0 };
    const costText = `$${Number(stats?.cost ?? 0).toFixed(2)}`;
    const budgetText = `/ $${Number(stats?.budget ?? 0).toFixed(2)}`;
    const countsBlock = hasStats
      ? h_flex().gap(6).items_center()
          .child(h_flex().items_center().gap(2)
            .child(div().size(5).rounded(3).bg(stateColor(t, "ready")))
            .child(div().text_color(counts.ready > 0 ? stateColor(t, "ready") : t.dim).child(String(counts.ready ?? 0))))
          .child(h_flex().items_center().gap(2)
            .child(div().size(5).rounded(3).bg(stateColor(t, "running")))
            .child(div().text_color(counts.running > 0 ? stateColor(t, "running") : t.dim).child(String(counts.running ?? 0))))
          .child(h_flex().items_center().gap(2)
            .child(div().size(5).rounded(3).bg(stateColor(t, "waiting")))
            .child(div().font_semibold().text_color(counts.waiting > 0 ? stateColor(t, "waiting") : t.dim).child(`${counts.waiting ?? 0} wait`)))
          .child(h_flex().items_center().gap(2)
            .child(div().size(5).rounded(3).bg(stateColor(t, "finished")))
            .child(div().text_color(counts.finished > 0 ? stateColor(t, "finished") : t.dim).child(String(counts.finished ?? 0))))
          .when(Boolean(counts.error), (el) => el.child(h_flex().items_center().gap(2)
            .child(div().size(5).rounded(3).bg(stateColor(t, "error")))
            .child(div().text_color(stateColor(t, "error")).child(String(counts.error ?? 0)))))
      : div().px(2).text_color(t.dim).child("—");

    return h_flex().id("bond-titlebar").size_full().items_center().bg(t.chrome).px(10).gap(8)
      .border_b(1).border_color(t.border).font_family("JetBrains Mono")
      .when(mac, (el) => el.pl(80))
      // Left: Brand Logo + version chip
      .child(
        h_flex().id("bond-logo").flex_none().items_center().gap(7).opacity(w.active ? 1 : 0.7)
          .child(image(l.isotype).w(LOGO_H * l.isotypeRatio).h(LOGO_H).flex_none())
          .child(image(l.wordmark).w(wordH * l.wordmarkRatio).h(wordH).flex_none())
          .child(div().px(5).py(1).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
            .text_size(UI.text.tiny).font_family("JetBrains Mono").font_medium().text_color(t.accent).child(`v${VERSION}`))
      )
      .child(div().flex_1())
      // Center: Global Metrics Banner
      .child(
        h_flex().id("bond-metrics-banner").flex_none().items_center().gap(8).px(10).h(28).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
          .font_family("JetBrains Mono").text_size(UI.text.small)
          .child(
            h_flex().gap(3).items_center()
              .child(div().text_color(t.muted).child("Tablero:"))
              .child(hasStats
                ? div().font_bold().font_family(UI.fontSans).text_color(t.foreground).child(`${totalTickets} tickets`)
                : div().font_bold().font_family(UI.fontSans).text_color(t.dim).child("—"))
          )
          .child(div().text_color(t.border).child("|"))
          .child(countsBlock)
          // Gasto fuera por defecto (CONFIG.costs): el orquestador registra costes,
          // pero la UI no los muestra hasta que una configuración lo active.
          .when(COSTS, (el) => el
            .child(div().text_color(t.border).child("|"))
            .child(
              h_flex().gap(3).items_center()
                .child(div().text_color(t.muted).child("Gasto:"))
                .child(hasStats
                  ? h_flex().gap(3).items_center()
                    .child(div().font_semibold().text_color(t.working).child(costText))
                    .child(div().text_color(t.dim).text_size(UI.text.tiny).child(budgetText))
                  : div().text_color(t.dim).child("—"))
            ))
      )
      .child(div().flex_1())
      // Right: Search, Nuevo Ticket, Theme Switcher & Settings
      .child(
        h_flex().flex_none().items_center().gap(6)
          // Search box
          .child(
            own(
              div().child(
                Input.new(this.search).w(180).h(26).px(8).rounded(UI.radius).border_1().border_color(t.border)
                  .bg(t.raised).text_size(UI.text.small).font_family("JetBrains Mono")
              )
            )
          )
          // + Nuevo Ticket (blue/sky primary button)
          .child(
            own(
              h_flex().id("btn-new-ticket").h(26).px(10).items_center().gap(4).rounded(UI.radius).border_1()
                .border_color(t.solid).bg(t.solid).text_color(t.solid_foreground)
                .text_size(UI.text.small).font_family(UI.fontSans).font_semibold()
                .cursor_pointer().hover((s) => s.opacity(0.85))
                .on_click(() => {
                  openOverlay({ mod: "bond-board", kind: "dialog", modal: true, width: 560, props: { view: "create" } });
                })
                .child("+ Nuevo Ticket")
            )
          )
          // Theme Switcher button (sun icon; switches bond-light / bond-dark)
          .child(
            own(
              div().id("btn-theme-toggle").size(26).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
                .flex().items_center().justify_center().cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => {
                  run("app.theme", { name: isDark(t) ? "bond-light" : "bond-dark" });
                })
                .child(svg(`${ICONS}/sun.svg`).size(14).text_color(t.bond_waiting ?? "#f59e0b"))
            )
          )
          // Settings button
          .child(this.settingsButton())
          // Agentes button (keeps layout.toggle agents)
          .child(this.panelButton("bt-agents", "agents", "Agentes", "agents"))
      )
      // Window buttons
      .when(Boolean(w.buttons), (el) => el.child(
        h_flex().flex_none().gap(4).pl(6)
          .child(this.windowButton("bt-min", "min", "window.minimize", false))
          .child(this.windowButton("bt-max", w.maximized ? "restore" : "max", "window.maximize", false))
          .child(this.windowButton("bt-close", "close", "window.close", true)),
      ));
  }
}
