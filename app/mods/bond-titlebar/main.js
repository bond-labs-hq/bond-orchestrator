// bond-titlebar: the bond layout's own title bar (the layout sets "titlebar": "none").
// It sits in a window_drag block: dragging it moves the window, a double-click maximizes.
// Where the system draws no window buttons (window().buttons: Linux, Windows) it draws
// minimize, maximize/restore and close; on macOS the traffic lights stay, so it leaves room.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme, window as win } from "herdr";

const ICONS = "mods/bond-titlebar";

// A control inside the draggable bar: its presses are its own, not the window's.
function own(el) {
  return el
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation());
}

export default class BondTitlebar extends View {
  windowButton(id, icon, command, danger) {
    const t = theme();
    return own(
      div().id(id).flex_none().w(28).h(24).rounded(6).flex().items_center().justify_center()
        .text_color(t.muted).cursor_pointer()
        .hover((s) => s.bg(danger ? t.blocked : t.hover).text_color(danger ? t.solid_foreground : t.foreground))
        .on_click(() => run(command))
        .child(svg(`${ICONS}/${icon}.svg`).size(14)),
    );
  }

  render() {
    const t = theme();
    const w = win() ?? { platform: null, buttons: false, maximized: false, active: true };
    const mac = w.platform === "macos";
    return h_flex().id("bond-titlebar").size_full().items_center().bg(t.chrome).px(10).gap(8)
      .when(mac, (el) => el.pl(80))
      .child(div().text_size(13).font_semibold().text_color(w.active ? t.foreground : t.muted).child("bond"))
      .child(div().flex_1())
      .when(Boolean(w.buttons), (el) => el.child(
        h_flex().flex_none().gap(4)
          .child(this.windowButton("bt-min", "min", "window.minimize", false))
          .child(this.windowButton("bt-max", w.maximized ? "restore" : "max", "window.maximize", false))
          .child(this.windowButton("bt-close", "close", "window.close", true)),
      ));
  }
}
