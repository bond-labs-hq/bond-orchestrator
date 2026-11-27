// bond-titlebar: the bond layout's own title bar (the layout sets "titlebar": "none").
// It sits in a window_drag block: dragging it moves the window, a double-click maximizes.
// Where the system draws no window buttons (window().buttons: Linux, Windows) it draws
// minimize, maximize/restore and close; on macOS the traffic lights stay, so it leaves room.
//
// Top Navigation Bar matching opendesign:
// - Left: Bond logo (isotype + wordmark) and version chip (version.js, from package.json)
// - Center: Global metrics banner: Tablero: N tickets, per-state dot counters, Gasto: $x / $y
// - Right: Search input ("Buscar ticket o rama..."), + Nuevo Ticket (primary), the «⋯» menu (new hub, new catalog, mode and theme), Settings (layout.toggle)
import { View, div, svg, image } from "gpui-kit";
import { h_flex, Input, InputState } from "gpui-base";
import { run, theme, themes, layout, window as win, shared, setShared, openOverlay, closeOverlay, props, appHome, readTextFile, writeTextFile, settings, notify } from "herdr";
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
 * Mode (Sistema / Claro / Oscuro): herdr-app's `appearance` in settings.json — "light",
 * "dark", or absent for the system's — written live, keeping the rest of the file. The bond
 * layout pairs bond-light and bond-dark ({light, dark}), so the mode picks the half.
 */
export function withAppearance(text, mode) {
  let conf = {};
  try {
    conf = text ? JSON.parse(text) : {};
  } catch {
    return null; // a settings.json we can't read is not ours to rewrite
  }
  if (!conf || typeof conf !== "object" || Array.isArray(conf)) return null;
  const next = { ...conf };
  if (mode === "light" || mode === "dark") next.appearance = mode;
  else delete next.appearance;
  return JSON.stringify(next, null, 2) + "\n";
}

/** The mode in effect: "light", "dark" or "system" (no appearance set). */
export function currentMode(conf) {
  const a = conf?.appearance;
  return a === "light" || a === "dark" ? a : "system";
}

/**
 * The installed theme that is showing (herdr-app does not name it): the one whose background,
 * foreground and accent are the window's. Null when none matches (colors overridden).
 */
export function activeTheme(list, colors) {
  const keys = ["background", "foreground", "accent"];
  const hit = (list ?? []).find((th) => keys.every((k) => String(th?.colors?.[k] ?? "").toLowerCase() === String(colors?.[k] ?? "").toLowerCase()));
  return hit ? hit.name : null;
}

function setAppearance(cx, mode) {
  const path = `${appHome()}/settings.json`;
  cx.spawn(async () => {
    try {
      const text = await readTextFile(path);
      const next = withAppearance(text, mode);
      if (next === null) throw new Error("settings.json no es JSON válido");
      await writeTextFile(path, next, text);
    } catch (e) {
      notify({ title: "No se pudo cambiar el modo", body: String(e?.message ?? e), level: "error" });
    }
  });
}

/**
 * A theme for this layout: app.theme sets the half of its lightness (a dark theme, the dark
 * half). «bond» puts bond's pair back. herdr-app keeps the choice on the layout.
 */
function useTheme(name) {
  try {
    if (name === "bond") {
      run("app.theme", { name: "bond-light" });
      run("app.theme", { name: "bond-dark" });
    } else {
      run("app.theme", { name });
    }
  } catch (e) {
    notify({ title: "No se pudo cambiar el tema", body: String(e?.message ?? e), level: "error" });
  }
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
    // The «⋯» menu opens this mod again as a popup (props.view = "menu").
    this.view = props()?.view ?? "bar";
    this.handle = cx.focus_handle();
    if (this.view === "menu") return;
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

  /** The «⋯» menu: what hangs from the title bar besides tickets (hub, catalog, look). */
  renderMenu() {
    const t = theme();
    const p = props() ?? {};
    const mode = currentMode(settings());
    const list = (themes() ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
    const active = activeTheme(list, t);
    const bondActive = !active || active === "bond-light" || active === "bond-dark";
    const close = () => closeOverlay(p.overlay);
    const head = (text) => div().px(10).pt(8).pb(3).text_size(UI.text.tiny).font_semibold().text_color(t.dim).child(text);
    const item = (id, label, on, enabled, action, hint) => h_flex().id(id).h(26).px(10).gap(8).items_center().rounded(UI.radius)
      .text_size(UI.text.small).text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
      .child(div().w(14).text_center().text_color(t.accent).child(on ? "✓" : ""))
      .child(div().flex_1().truncate().child(label))
      .when(Boolean(hint), (el) => el.child(div().text_size(UI.text.tiny).text_color(t.dim).child(hint)));
    return v_flex_menu(t, this.handle, (e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
      .child(head("Crear"))
      .child(item("menu-new-hub", "Nuevo hub…", false, false, () => {}, "pronto"))
      .child(item("menu-new-catalog", "Nuevo catálogo…", false, false, () => {}, "pronto"))
      .child(div().my(4).h(1).bg(t.border))
      .child(head("Modo"))
      .child(item("menu-mode-system", "Sistema", mode === "system", true, (cx) => { setAppearance(cx, "system"); close(); }))
      .child(item("menu-mode-light", "Claro", mode === "light", true, (cx) => { setAppearance(cx, "light"); close(); }))
      .child(item("menu-mode-dark", "Oscuro", mode === "dark", true, (cx) => { setAppearance(cx, "dark"); close(); }))
      .child(div().my(4).h(1).bg(t.border))
      .child(head("Tema"))
      .child(item("menu-theme-bond", "bond (claro y oscuro)", bondActive, true, () => { useTheme("bond"); close(); }))
      .children(list.filter((th) => th.name !== "bond-light" && th.name !== "bond-dark").map((th) =>
        item(`menu-theme-${th.name}`, th.name, active === th.name, true, () => { useTheme(th.name); close(); }, th.light ? "claro" : "oscuro")));
  }

  render() {
    if (this.view === "menu") return this.renderMenu();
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
                .child("+ Nuevo ticket")
            )
          )
          // The «⋯» menu (was the sun): new hub, new catalog, mode and theme.
          .child(
            own(
              div().id("btn-menu").size(26).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
                .flex().items_center().justify_center().cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .tooltip("Más: nuevo hub, nuevo catálogo, modo y tema")
                .on_click(() => openOverlay({ mod: "bond-titlebar", kind: "popup", width: 240, height: 0.7, props: { view: "menu" } }))
                .child(svg(`${ICONS}/menu.svg`).size(14).text_color(t.muted))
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

/** The menu's frame: a focusable column (Esc closes it). */
function v_flex_menu(t, handle, onKey) {
  return h_flex().flex_col().id("bond-menu").track_focus(handle).on_key_down(onKey)
    .w_full().p(4).gap(1).bg(t.popover).text_color(t.foreground).font_family(UI.fontSans).overflow_y_scrollbar();
}
