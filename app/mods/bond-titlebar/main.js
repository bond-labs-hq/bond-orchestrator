// bond-titlebar: the bond layout's own title bar (the layout sets "titlebar": "none").
// It sits in a window_drag block: dragging it moves the window, a double-click maximizes.
// Where the system draws no window buttons (window().buttons: Linux, Windows) it draws
// minimize, maximize/restore and close; on macOS the traffic lights stay, so it leaves room.
//
// P6: bond's logo (isotype and wordmark, light or dark to suit the theme) instead of a
// plain "bond", and two toggles for the layout's side panels: Ajustes (`settings`) and
// Agentes (`agents`), with layout.toggle. The panels' state comes from layout().
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme, layout, window as win } from "herdr";
import { logo, UI } from "./brand.js";

const ICONS = "mods/bond-titlebar";
const LOGO_H = 16; // isotype height; the wordmark is a bit shorter, like the logo's lockup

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

export default class BondTitlebar extends View {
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

  // A side panel's toggle: highlighted while the panel shows.
  panelButton(id, icon, label, node) {
    const t = theme();
    const n = findNode(layout(), node);
    const shown = Boolean(n) && !n.hidden;
    return own(
      h_flex().id(id).flex_none().h(24).px(8).gap(6).rounded(UI.radius).items_center().cursor_pointer()
        .text_size(UI.text.small).font_family("JetBrains Mono").font_medium()
        .bg(shown ? t.selected : t.chrome)
        .text_color(shown ? t.foreground : t.muted)
        .when(shown, (el) => el.border_1().border_color(t.border))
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
    return h_flex().id("bond-titlebar").size_full().items_center().bg(t.chrome).px(10).gap(8)
      .border_b(1).border_color(t.border).font_family("JetBrains Mono")
      .when(mac, (el) => el.pl(80))
      .child(h_flex().id("bond-logo").flex_none().items_center().gap(7).opacity(w.active ? 1 : 0.7)
        .child(image(l.isotype).w(LOGO_H * l.isotypeRatio).h(LOGO_H).flex_none())
        .child(image(l.wordmark).w(wordH * l.wordmarkRatio).h(wordH).flex_none())
        .child(div().px(5).py(1).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
          .text_size(UI.text.tiny).font_family("JetBrains Mono").font_medium().text_color(t.accent).child("v0.1.20")))
      .child(div().flex_1())
      .child(h_flex().flex_none().gap(4)
        .child(this.panelButton("bt-agents", "agents", "Agentes", "agents"))
        .child(this.panelButton("bt-settings", "settings", "Ajustes", "settings")))
      .when(Boolean(w.buttons), (el) => el.child(
        h_flex().flex_none().gap(4).pl(6)
          .child(this.windowButton("bt-min", "min", "window.minimize", false))
          .child(this.windowButton("bt-max", w.maximized ? "restore" : "max", "window.maximize", false))
          .child(this.windowButton("bt-close", "close", "window.close", true)),
      ));
  }
}
