// bond-board: bond-app's tickets by status column (P3, D19). Polls the orchestrator API
// every 3 s; a card's buttons launch (after a confirmation with the estimated cost) or
// cancel its run; clicking the card of a running run opens the agent's terminal inside
// its container (an hc terminal reached by docker exec) with terminal.peek.
//
// P4: «Entregar…» on a running card verifies, commits, pushes `feat/<ticket>` and opens
// the PR; a Blocked card shows why and offers «Desbloquear…», a message to the agent
// (nudge) that puts the run back to running; a PR Ready card links its PR.
//
// P5: a hub ticket's card shows its hub and repos, and the hub analysis; a run blocked by
// an incomplete hub offers «Aprobar arreglos…», which applies the proposed fixes.
//
// Props: none (the board), or { view: "launch" | "cancel" | "deliver" | "nudge" | "approve", ... }
// when this mod is opened as a dialog by the board itself.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { run, props, theme, openOverlay, closeOverlay, notify, shared, setShared, exec } from "herdr";
import { api, hcGet, apiUrl } from "./api.js";
import {
  POLL_MS, buildCards, groupByColumn, loadBoard, launchTicket, cancelRun, launchSummary,
  deliverRun, nudgeRun, approveHubFixes,
} from "./model.js";

const REFRESH_KEY = "bond.board.refresh";

export default class BondBoard extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.view ?? "board";
    this.busy = false;
    this.error = null;
    this.handle = cx.focus_handle();
    if (this.view === "launch") {
      // D20: the clone uses the GitHub credential stored in Ajustes (the user's gh
      // session); the dialog never asks for a token. Without one, it says so.
      this.github = null;
      cx.spawn(async (cx) => {
        try {
          this.github = (await api("/settings/github")) ?? { configured: false };
        } catch (e) {
          this.github = { configured: false };
          this.error = String(e?.message ?? e);
        }
        cx.notify();
      });
      return;
    }
    if (this.view === "cancel" || this.view === "deliver" || this.view === "approve") return;
    if (this.view === "nudge") {
      this.message = TextareaState.new({ placeholder: "qué le dices al agente (llega a su terminal)" });
      return;
    }

    this.tickets = [];
    this.runs = [];
    this.agentStatus = {};
    this.apiError = null;
    this.loaded = false;
    this.seenRefresh = shared(REFRESH_KEY) ?? null;
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
    // Once a second: redraw the elapsed times, and refresh at once after a dialog of this
    // mod launched or cancelled a run (it bumps the shared marker).
    cx.timer.every(1000, (cx) => {
      const marker = shared(REFRESH_KEY) ?? null;
      if (marker !== this.seenRefresh) {
        this.seenRefresh = marker;
        this.refresh(cx);
      }
      cx.notify();
    });
  }

  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      try {
        const data = await loadBoard(api, hcGet);
        this.tickets = data.tickets;
        this.runs = data.runs;
        this.agentStatus = data.agentStatus;
        this.apiError = null;
        this.loaded = true;
      } catch (e) {
        // The API is down or refused: say so; the next poll retries on its own.
        this.apiError = String(e?.message ?? e);
      } finally {
        this.refreshing = false;
      }
      cx.notify();
    });
  }

  // ---- dialogs (this mod opened as an overlay) ----

  launch(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await launchTicket(api, p.ticket.id, p.runs ?? [], "");
        notify({ title: "Run lanzado", body: p.ticket.title, level: "success" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  cancel(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await cancelRun(api, p.runId);
        notify({ title: "Run cancelado", body: p.title, level: "info" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  deliver(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await deliverRun(api, p.runId);
        notify({ title: "Entregando", body: `${p.title}: verificación, push y PR`, level: "info" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  approve(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await approveHubFixes(api, p.runId);
        const failed = res?.failed?.length ? ` · ${res.failed.length} sin aplicar` : "";
        notify({ title: "Arreglos aplicados", body: `${p.title}: se vuelve a analizar el hub${failed}`, level: "success" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  nudge(cx) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await nudgeRun(api, p.runId, this.message.value());
        notify({ title: "Mensaje enviado al agente", body: p.title, level: "success" });
        setShared(REFRESH_KEY, Date.now());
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

  // ---- board actions ----

  openLaunch(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 460,
      props: { view: "launch", ticket: this.ticketOf(card), runs: this.runs },
    });
  }

  openCancel(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 420,
      props: { view: "cancel", runId: card.run.id, title: card.title },
    });
  }

  openDeliver(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 460,
      props: { view: "deliver", runId: card.run.id, title: card.title, branch: card.branch, repo: card.repo },
    });
  }

  openNudge(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 480,
      props: { view: "nudge", runId: card.run.id, title: card.title, reason: card.failureReason, hubBlocked: card.hubBlocked, hub: Boolean(card.hub) },
    });
  }

  openApprove(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 520,
      props: { view: "approve", runId: card.run.id, title: card.title, gaps: card.analysis?.gaps ?? [] },
    });
  }

  openPr(card) {
    if (!card.prUrl) return;
    exec("xdg-open", [card.prUrl]).catch(() => {
      notify({ title: `PR #${card.prNumber}`, body: card.prUrl, level: "info" });
    });
  }

  openSession(card) {
    if (!card.canOpen) {
      notify({ title: card.title, body: "Este ticket no tiene una sesión de agente abierta", level: "warning" });
      return;
    }
    run("terminal.peek", { terminal: card.terminal });
  }

  ticketOf(card) {
    return this.tickets.find((t) => t.id === card.id);
  }

  // ---- drawing ----

  button(id, text, kind, action) {
    const t = theme();
    const primary = kind === "primary";
    const danger = kind === "danger";
    return h_flex().id(id).h(26).px(10).items_center().rounded(6).border_1()
      .border_color(primary ? t.solid : danger ? t.blocked : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground)
      .text_size(12).font_medium().cursor_pointer().hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(text);
  }

  card(card) {
    const t = theme();
    const dim = (text) => div().text_size(11).text_color(t.dim).truncate().child(text);
    const meta = [card.repo, card.branch].join(" · ");
    const money = card.run ? `$${card.costUsd.toFixed(2)} / $${card.budgetUsd.toFixed(2)}` : `tope $${card.budgetUsd.toFixed(2)}`;
    const time = card.elapsed ? `⏱ ${card.elapsed}` : "";
    return v_flex().id(`card-${card.id}`).p(8).gap(3).rounded(6).bg(t.surface)
      .border_1().border_color(card.canOpen ? t.accent : t.border)
      .when(card.canOpen, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
      .on_click(() => this.openSession(card))
      .child(div().text_size(13).font_medium().text_color(t.foreground).child(card.title))
      .child(dim(meta))
      .child(dim(`${card.agent} · ${card.agentState}`))
      .child(h_flex().gap(8).text_size(11).text_color(t.muted)
        .child(div().child(money))
        .when(Boolean(time), (el) => el.child(div().child(time))))
      .when(Boolean(card.failureReason) && (card.status === "failed" || card.status === "blocked"),
        (el) => el.child(div().text_size(11).text_color(t.blocked).child(`motivo: ${card.failureReason}`)))
      .when(Boolean(card.hub), (el) => el.child(dim(`repos: ${card.hub.repos.join(", ") || "?"}`)))
      .when(Boolean(card.analysis) && card.deliveries.length === 0, (el) => el.child(this.analysisBlock(card.analysis)))
      .children(card.deliveries.map((d) => div().text_size(11).truncate()
        .text_color(d.status === "failed" ? t.blocked : d.prUrl ? t.accent : t.dim)
        .child(`${d.name}: ${d.prUrl ? `PR #${d.prNumber} · ${d.prUrl}` : d.statusText}${d.error ? ` (${d.error})` : ""}`)))
      .when(card.verifyFailures > 0 && card.status !== "pr_ready",
        (el) => el.child(dim(`verificación fallida ${card.verifyFailures} ${card.verifyFailures === 1 ? "vez" : "veces"}`)))
      .when(Boolean(card.prUrl) && card.deliveries.length === 0, (el) => el.child(div().text_size(11).text_color(t.accent).truncate().child(`PR #${card.prNumber} · ${card.prUrl}`)))
      .child(h_flex().pt(4).gap(6).flex_wrap()
        .when(card.canLaunch, (el) => el.child(this.button(`launch-${card.id}`, "Lanzar…", "primary", () => this.openLaunch(card))))
        .when(card.canDeliver, (el) => el.child(this.button(`deliver-${card.id}`, "Entregar…", "primary", () => this.openDeliver(card))))
        .when(card.canNudge, (el) => el.child(this.button(`nudge-${card.id}`, "Desbloquear…", "primary", () => this.openNudge(card))))
        .when(card.canApprove, (el) => el.child(this.button(`approve-${card.id}`, "Aprobar arreglos…", "primary", () => this.openApprove(card))))
        .when(Boolean(card.prUrl) && card.deliveries.length === 0, (el) => el.child(this.button(`pr-${card.id}`, "Abrir PR", "plain", () => this.openPr(card))))
      .children(card.deliveries.filter((d) => d.prUrl).map((d) =>
        this.button(`pr-${card.id}-${d.name}`, `PR ${d.name}`, "plain", () => this.openPr({ ...card, prUrl: d.prUrl, prNumber: d.prNumber }))))
        .when(card.canCancel, (el) => el.child(this.button(`cancel-${card.id}`, "Cancelar…", "danger", () => this.openCancel(card))))
        .when(card.canOpen, (el) => el.child(this.button(`open-${card.id}`, "Abrir sesión", "plain", () => this.openSession(card)))));
  }

  analysisBlock(a) {
    const t = theme();
    const line = (text, color) => div().text_size(11).text_color(color).child(text);
    const head = a.status === "ready"
      ? line("análisis del hub: listo", t.muted)
      : line(`análisis del hub: ${a.gaps.length} ${a.gaps.length === 1 ? "hueco" : "huecos"} (${a.fixable} con arreglo)`, t.blocked);
    return v_flex().gap(1)
      .child(head)
      .children(a.gaps.slice(0, 6).map((g) => line(`${g.fixable ? "◆" : "◇"} ${g.message}`, t.foreground)))
      .when(Boolean(a.summary), (el) => el.child(line(`agente de hub: ${a.summary}`, t.dim)))
      .children(a.warnings.slice(0, 3).map((w) => line(`! ${w}`, t.dim)));
  }

  renderBoard() {
    const t = theme();
    const cards = buildCards(this.tickets, this.runs, this.agentStatus);
    const columns = groupByColumn(cards);
    const header = h_flex().items_center().gap(10).pb(6)
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child("bond · tablero"))
      .child(div().text_size(11).text_color(this.apiError ? t.blocked : t.dim)
        .child(this.apiError ? "API caída: reintentando cada 3 s" : this.loaded ? `en vivo · ${cards.length} tickets` : "cargando…"));
    const column = (col) => v_flex().id(`col-${col.id}`).flex_1().min_w(150).gap(6).p(8).bg(t.chrome).rounded(8)
      .overflow_y_scrollbar()
      .child(h_flex().justify_between().child(div().text_size(11).font_semibold().text_color(t.muted).child(col.label.toUpperCase()))
        .child(div().text_size(11).text_color(t.dim).child(String(col.cards.length))))
      .children(col.cards.map((c) => this.card(c)));
    return v_flex().id("bond-board").size_full().p(10).gap(4).bg(t.canvas).text_color(t.foreground)
      .child(header)
      .when(Boolean(this.apiError), (el) => el.child(div().p(8).rounded(6).bg(t.raised).border_1().border_color(t.blocked)
        .text_size(12).text_color(t.blocked).child(`No hay respuesta de ${apiUrl()}: ${this.apiError}`)))
      .child(h_flex().id("bond-columns").flex_1().min_h(0).gap(8).items_start().children(columns.map(column)));
  }

  renderDialog(title, body, actions) {
    const t = theme();
    return v_flex().id("bond-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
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
    if (this.view === "launch") {
      const ticket = p.ticket ?? {};
      const gh = this.github;
      const ready = Boolean(gh?.configured);
      const ghLine = gh === null
        ? div().text_size(11.5).text_color(t.dim).child("Comprobando la credencial de GitHub…")
        : ready
          ? div().text_size(11.5).text_color(t.dim).child(`El clon usa la sesión de GitHub${gh.login ? ` de ${gh.login}` : ""} guardada en Ajustes; llega al contenedor por stdin.`)
          : div().text_size(12).text_color(t.blocked).child("No hay credencial de GitHub: conéctala en Ajustes («Usar mi sesión de gh») y vuelve a lanzar.");
      return this.renderDialog(`Lanzar «${ticket.title ?? ""}»`, [
        div().text_size(12.5).text_color(t.muted).child(launchSummary(ticket)),
        ghLine,
      ], [
        this.button("dlg-cancel", "Volver", "plain", () => closeOverlay(p.overlay)),
        ...(ready ? [this.button("dlg-launch", this.busy ? "Lanzando…" : "Lanzar run", "primary", (cx) => this.launch(cx))] : []),
      ]);
    }
    if (this.view === "cancel") {
      return this.renderDialog(`¿Cancelar el run de «${p.title ?? ""}»?`, [
        div().text_size(12.5).text_color(t.muted).child("Se para el agente y se borran su contenedor, su red y su máquina de hc."),
      ], [
        this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
        this.button("dlg-confirm", this.busy ? "Cancelando…" : "Cancelar run", "danger", (cx) => this.cancel(cx)),
      ]);
    }
    if (this.view === "deliver") {
      return this.renderDialog(`Entregar «${p.title ?? ""}»`, [
        div().text_size(12.5).text_color(t.muted).child("Se ejecutan los comandos de verificación del ticket; si pasan, se hace commit de lo que dejó el agente, se empuja la rama y se abre el PR (en un run con hub, en cada repo con cambios y en el hub si cambió)."),
        div().text_size(11.5).text_color(t.dim).child(`Rama ${p.branch ?? "?"} → ${p.repo ?? "?"} (solo esa rama y ese repo).`),
      ], [
        this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
        this.button("dlg-deliver", this.busy ? "Entregando…" : "Entregar", "primary", (cx) => this.deliver(cx)),
      ]);
    }
    if (this.view === "approve") {
      const gaps = p.gaps ?? [];
      return this.renderDialog(`Aprobar arreglos de «${p.title ?? ""}»`, [
        div().text_size(12.5).text_color(t.muted).child("Se aplican en la rama del run del hub (se commitean allí) y el hub se vuelve a analizar; si queda completo, arranca el equipo."),
        ...gaps.map((g) => div().text_size(11.5).text_color(g.fixable ? t.foreground : t.dim)
          .child(`${g.fixable ? "◆ se arregla:" : "◇ a mano:"} ${g.message}`)),
      ], [
        this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
        this.button("dlg-approve", this.busy ? "Aplicando…" : "Aprobar arreglos", "primary", (cx) => this.approve(cx)),
      ]);
    }
    if (this.view === "nudge") {
      return this.renderDialog(`Desbloquear «${p.title ?? ""}»`, [
        div().text_size(12.5).text_color(t.muted).child(p.reason ? `Bloqueado: ${p.reason}` : "El run está bloqueado."),
        div().text_size(11.5).text_color(t.dim).child(p.hubBlocked
          ? "El mensaje llega al agente de hub como instrucciones; se reintenta montar lo que falte y el hub se vuelve a analizar."
          : p.hub
            ? "El mensaje llega a todos los agentes del equipo (bond team prompt) y el run vuelve a Running."
            : "El mensaje llega a la terminal del agente y el run vuelve a Running."),
        Textarea.new(this.message).h(110).p(8).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5),
      ], [
        this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
        this.button("dlg-nudge", this.busy ? "Enviando…" : "Enviar y reanudar", "primary", (cx) => this.nudge(cx)),
      ]);
    }
    return this.renderBoard();
  }
}
