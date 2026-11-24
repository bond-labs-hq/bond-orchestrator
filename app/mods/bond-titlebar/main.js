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
import { run, theme, layout, window as win, shared, setShared, openOverlay, appHome, readTextFile, writeTextFile, settings, notify } from "herdr";
import { logo, UI, stateColor, isDark, settingsOverlay, createOverlay, markColor } from "./brand.js";
import { VERSION } from "./version.js";

const ICONS = "mods/bond-titlebar";
/** The counters of the title bar: column, singular, plural (the board's words). */
const COUNT_CHIPS = [
  ["ready", "listo", "listos"],
  ["running", "en curso", "en curso"],
  ["waiting", "en espera", "en espera"],
  ["finished", "terminado", "terminados"],
  ["error", "con error", "con error"],
];
// Costes fuera por defecto (decisión 2026-11-19); mismo flag que CONFIG.costs en
// los mods de API — los mods no comparten carpeta, así que se duplica (como brand.js).
// Cuando haya configuración en Ajustes, esto será ese valor.
const COSTS = false;
const LOGO_H = 16; // isotype height

// A control inside the draggable bar: its presses are its own, not the window's.
/**
 * Light/dark: the bond layout pairs bond-light and bond-dark ({light, dark}), so the theme
 * follows the window's appearance; `app.theme` would only swap one half of the pair. The
 * button flips `appearance` in herdr-app's settings.json (live), keeping the rest of it.
 */
export function nextAppearance(text, dark) {
  let conf = {};
  try {
    conf = text ? JSON.parse(text) : {};
  } catch {
    return null; // a settings.json we can't read is not ours to rewrite
  }
  if (!conf || typeof conf !== "object" || Array.isArray(conf)) return null;
  return JSON.stringify({ ...conf, appearance: dark ? "light" : "dark" }, null, 2) + "\n";
}

function toggleAppearance(cx, darkNow) {
  const dark = typeof settings().dark === "boolean" ? settings().dark : darkNow;
  const path = `${appHome()}/settings.json`;
  cx.spawn(async () => {
    try {
      const text = await readTextFile(path);
      const next = nextAppearance(text, dark);
      if (next === null) throw new Error("settings.json no es JSON válido");
      await writeTextFile(path, next, text);
    } catch (e) {
      notify({ title: "No se pudo cambiar el modo", body: String(e?.message ?? e), level: "error" });
    }
  });
}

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
    this.search = InputState.new({ value: initialSearch, placeholder: "Buscar ticket o rama…" });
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
        .child("Ajustes"),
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
    // One chip per state with its name (no bare dots): a click filters the board to that
    // column (shared FILTER_KEY.column), a second click clears it. Error only when it has some.
    const filter = shared(FILTER_KEY) ?? {};
    const countsBlock = hasStats
      ? h_flex().gap(2).items_center()
          .children(COUNT_CHIPS.filter(([id]) => id !== "error" || counts.error > 0).map(([id, one, many]) => {
            const n = Number(counts[id] ?? 0);
            const on = filter.column === id;
            const color = stateColor(t, id);
            return own(h_flex().id(`count-${id}`).h(20).px(6).gap(4).items_center().rounded(UI.radius).cursor_pointer()
              .bg(on ? t.selected : t.raised).border_1().border_color(on ? color : t.raised)
              .hover((s) => s.bg(t.hover))
              .tooltip(on ? "Quitar el filtro" : `Ver solo ${many}`)
              .on_click((_e, cx) => {
                setShared(FILTER_KEY, { ...(shared(FILTER_KEY) ?? {}), column: on ? null : id });
                cx.notify();
              })
              .child(div().size(6).rounded(3).flex_none().bg(n > 0 ? color : t.dim))
              .child(div().text_color(n > 0 ? t.foreground : t.dim).child(`${n} ${n === 1 ? one : many}`)));
          }))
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
                ? div().font_bold().font_family(UI.fontSans).text_color(t.foreground).child(`${totalTickets} ${totalTickets === 1 ? "ticket" : "tickets"}`)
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
                  openOverlay(createOverlay());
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
                .tooltip(isDark(t) ? "Modo claro" : "Modo oscuro")
                .on_click((_e, cx) => toggleAppearance(cx, isDark(t)))
                .child(svg(`${ICONS}/sun.svg`).size(14).text_color(markColor(t, "sun")))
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
