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
// P6: bond's look. A header with a counter per state, filters (repo, agent, text) and
// «Nuevo ticket» (a dialog with validation; the ticket lands in Ready, D4); each column
// in its state's color; empty columns folded to a narrow strip. Colors come from the
// theme through brand.js (stateColor), never as literals here.
//
// Props: none (the board), or { view: "launch" | "cancel" | "deliver" | "nudge" | "approve"
// | "create" | "pick", ... } when this mod is opened as a dialog or popup by the board.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { run, spaces, props, theme, openOverlay, closeOverlay, notify, shared, setShared, exec } from "herdr";
import { api, hcGet, apiUrl } from "./api.js";
import {
  COLUMNS, POLL_MS, buildCards, groupByColumn, loadBoard, launchTicket, cancelRun, launchSummary,
  deliverRun, nudgeRun, finishRun, approveHubFixes, deleteTicket, getDeletePreview,
  columnCounts, filterOptions, filterCards, validateNewTicket, createTicket, AGENTS, TICKET_MODES,
} from "./model.js";
import { stateColor, UI } from "./brand.js";

const REFRESH_KEY = "bond.board.refresh";
// The board's repo/agent filter: a picker popup of this mod sets it, the board reads it.
const FILTER_KEY = "bond.board.filter";
const SELECTED_RUN_KEY = "bond.selected_run";
const SELECTED_TICKET_KEY = "bond.selected_ticket";

export default class BondBoard extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.view = p.view ?? "board";
    this.boardMode = "kanban";
    this.selectedCardId = null;
    this.busy = false;
    this.error = null;
    this.handle = cx.focus_handle();
    if (this.view === "board") {
      setShared(SELECTED_RUN_KEY, null);
      setShared(SELECTED_TICKET_KEY, null);
      try {
        run("layout.hide", { id: "console" });
      } catch {}
    }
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
    if (this.view === "delete") {
      this.preview = null;
      this.force = false;
      cx.spawn(async (cx) => {
        try {
          this.preview = await getDeletePreview(api, p.ticketId);
        } catch (e) {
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
    if (this.view === "pick") return;
    if (this.view === "create") {
      this.mode = "repo";
      this.agent = "pi";
      this.errors = {};
      this.fields = {
        title: InputState.new({ placeholder: "título del ticket" }),
        issue: InputState.new({ placeholder: "https://github.com/org/repo/issues/123" }),
        repo: InputState.new({ placeholder: "https://github.com/org/repo" }),
        repos: TextareaState.new({ placeholder: "un repo por línea: https://github.com/org/repo [agente]" }),
        hub: InputState.new({ placeholder: "https://github.com/org/hub" }),
        base: InputState.new({ placeholder: "rama base (opcional: main)" }),
        budget: InputState.new({ value: "2" }),
        timeout: InputState.new({ value: "30" }),
        description: TextareaState.new({ placeholder: "qué hay que hacer (va al PR)" }),
        prompt: TextareaState.new({ placeholder: "encargo al agente (opcional)" }),
        verify: TextareaState.new({ placeholder: "comandos de verificación, uno por línea (opcional)" }),
      };
      this.fields.title.focus();
      return;
    }

    // The text filter is typed here; repo and agent come from the picker (FILTER_KEY).
    this.search = InputState.new({ placeholder: "Buscar ticket o rama..." });
    this.search.on("change", (_e, cx) => cx.notify());
    this.tickets = [];
    this.runs = [];
    this.agentStatus = {};
    this.apiError = null;
    this.loaded = false;
    this.seenRefresh = shared(REFRESH_KEY) ?? null;
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
    // Redraw at the poll granularity (3 s). Check every second for an immediate refresh
    // after a dialog of this mod launched, cancelled or deleted a run (it bumps the shared marker).
    cx.timer.every(1000, (cx) => {
      const marker = shared(REFRESH_KEY) ?? null;
      if (marker !== this.seenRefresh) {
        this.seenRefresh = marker;
        this.refresh(cx);
      }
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
        if (p.machine) {
          try {
            const list = spaces() ?? [];
            const sp = list.find((s) => s.machine === p.machine);
            if (sp) run("space.close", { id: sp.id, confirmed: true });
          } catch {}
        }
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

  create(cx) {
    if (this.busy) return;
    const p = props();
    const v = (k) => this.fields[k].value();
    const check = validateNewTicket({
      title: v("title"), issue: v("issue"), mode: this.mode, repo: v("repo"), repos: v("repos"), hub: v("hub"),
      base: v("base"), agent: this.agent, budget: v("budget"), timeout: v("timeout"),
      description: v("description"), prompt: v("prompt"), verify: v("verify"),
    });
    this.errors = check.errors;
    this.error = null;
    if (!check.ok) {
      cx.notify();
      return;
    }
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ticket = await createTicket(api, check.body);
        notify({ title: "Ticket creado", body: `${ticket?.title ?? check.body.title} · en Ready`, level: "success" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        // The API's own validation (e.g. an agent the runner image doesn't carry).
        this.error = String(e?.message ?? e);
        this.busy = false;
        cx.notify();
      }
    });
  }

  pick(value) {
    const p = props();
    setShared(FILTER_KEY, { ...(shared(FILTER_KEY) ?? {}), [p.field]: value });
    closeOverlay(p.overlay);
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
      props: { view: "cancel", runId: card.run.id, title: card.title, machine: card.run?.hc_machine },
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

  finishCard(card, cx) {
    if (!card?.run?.id) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await finishRun(api, card.run.id);
        setShared(REFRESH_KEY, Date.now());
        notify("Run marcado como terminado");
        await this.refresh(cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  openApprove(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 520,
      props: { view: "approve", runId: card.run.id, title: card.title, gaps: card.analysis?.gaps ?? [] },
    });
  }

  openCreate() {
    openOverlay({ mod: "bond-board", kind: "dialog", modal: true, width: 560, props: { view: "create" } });
  }

  openPick(field, options) {
    const current = (shared(FILTER_KEY) ?? {})[field] ?? null;
    openOverlay({ mod: "bond-board", kind: "popup", width: 260, props: { view: "pick", field, options, current } });
  }

  openPr(card) {
    if (!card.prUrl) return;
    exec("xdg-open", [card.prUrl]).catch(() => {
      notify({ title: `PR #${card.prNumber}`, body: card.prUrl, level: "info" });
    });
  }

  openDelete(card) {
    openOverlay({
      mod: "bond-board", kind: "dialog", modal: true, width: 480,
      props: { view: "delete", ticketId: card.id, title: card.title, status: card.status, column: card.column, machine: card.run?.hc_machine },
    });
  }

  deleteTicketConfirmed(cx, force = false) {
    if (this.busy) return;
    const p = props();
    this.busy = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (p.machine) {
          try {
            const list = spaces() ?? [];
            const sp = list.find((s) => s.machine === p.machine);
            if (sp) run("space.close", { id: sp.id, confirmed: true });
          } catch {}
        }
        await deleteTicket(api, p.ticketId, force);
        notify({ title: "Ticket borrado", body: p.title, level: "info" });
        setShared(REFRESH_KEY, Date.now());
        closeOverlay(p.overlay);
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.busy = false;
        if (this.preview) {
          this.preview.requires_force = true;
          if (!this.preview.remote_branches || this.preview.remote_branches.length === 0) {
            this.preview.remote_branches = [{ branch: p.branch || "remota", exists: true, merged: false }];
          }
        }
        cx.notify();
      }
    });
  }

  spaceForCard(card) {
    const machine = card?.run?.hc_machine;
    if (!machine) return null;
    try {
      const list = spaces() ?? [];
      return list.find((s) => s.machine === machine) ?? null;
    } catch {
      return null;
    }
  }

  syncSpaces(cards) {
    try {
      const list = spaces() ?? [];
      for (const card of cards ?? []) {
        const machine = card?.run?.hc_machine;
        if (!machine || !card.title) continue;
        const sp = list.find((s) => s.machine === machine);
        if (sp && sp.name !== card.title) {
          try {
            run("space.rename", { id: sp.id, name: card.title });
          } catch {}
        }
      }
    } catch {}
  }

  backToKanban(cx) {
    this.boardMode = "kanban";
    this.selectedCardId = null;
    setShared(SELECTED_RUN_KEY, null);
    setShared(SELECTED_TICKET_KEY, null);
    try {
      run("layout.hide", { id: "console" });
    } catch {}
    try {
      run("layout.resize", { id: "board", weight: 3 });
    } catch {}
    if (cx) cx.notify();
  }

  selectCard(card, cx) {
    this.selectedCardId = card.id;
    setShared(SELECTED_RUN_KEY, card.run?.id ?? null);
    setShared(SELECTED_TICKET_KEY, card.id);
    this.boardMode = "session";
    try {
      run("layout.show", { id: "console" });
    } catch {}
    try {
      run("layout.show", { id: "main" });
    } catch {}
    try {
      run("layout.resize", { id: "board", px: 38 });
    } catch {}
    const sp = this.spaceForCard(card);
    if (sp) {
      if (card.title && sp.name !== card.title) {
        try {
          run("space.rename", { id: sp.id, name: card.title });
        } catch {}
      }
      try {
        run("space.select", { id: sp.id });
      } catch {}
    } else if (card.terminal) {
      try {
        run("terminal.show", { terminal: card.terminal });
      } catch {
        try {
          run("terminal.peek", { terminal: card.terminal });
        } catch {}
      }
    }
    if (cx) cx.notify();
  }

  openSession(card, cx) {
    this.selectCard(card, cx);
  }

  copyToClipboard(text, cx) {
    if (!text) return;
    try {
      if (cx && typeof cx.write_to_clipboard === "function") {
        cx.write_to_clipboard(text);
        notify({ title: "Copiado al portapapeles", body: text, level: "info" });
        return;
      }
    } catch {}
    try {
      exec("wl-copy", [text]).catch(() => {
        exec("xclip", ["-selection", "clipboard"], { on: null }).catch(() => {});
      });
    } catch {}
    notify({ title: "Copiado al portapapeles", body: text, level: "info" });
  }

  openContainerShell(card, cx) {
    const machine = card?.run?.hc_machine;
    if (!machine) {
      if (card?.containerCommand) {
        this.copyToClipboard(card.containerCommand, cx);
      }
      return;
    }

    this.selectCard(card, cx);

    const folder = card.hub ? "/workspace/hub" : "/workspace";
    const tabName = "shell";

    try {
      const sp = this.spaceForCard(card);
      if (sp) {
        run("tab.new", {
          space: sp.id,
          name: tabName,
          folder,
        });
      } else {
        run("space.new", {
          machine,
          name: card.title || card.id,
          tab: tabName,
          folder,
        });
      }
    } catch {
      try {
        run("terminal.open", { name: tabName, place: "tab", folder });
      } catch {}
    }
  }

  ticketOf(card) {
    return this.tickets.find((t) => t.id === card.id);
  }

  // ---- drawing ----

  button(id, text, kind, action) {
    const t = theme();
    const primary = kind === "primary";
    const danger = kind === "danger";
    return h_flex().id(id).h(UI.button).px(10).items_center().rounded(UI.radius).border_1()
      .border_color(primary ? t.solid : danger ? t.blocked : t.border)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground)
      .text_size(UI.text.small).font_family("monospace").font_medium().cursor_pointer().hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(text);
  }

  card(card) {
    const t = theme();
    const dim = (text) => div().text_size(UI.text.small).font_family("monospace").text_color(t.dim).truncate().child(text);
    const money = card.run ? `$${card.costUsd.toFixed(2)}` : "$0.00";
    const budget = `/$${card.budgetUsd.toFixed(2)}`;
    const time = card.elapsed ? `⏱ ${card.elapsed}` : "";
    const color = stateColor(t, card.column);
    const isSelected = this.selectedCardId === card.id;
    const isWaiting = card.column === "waiting" || card.status === "waiting";
    const cardBorder = isSelected ? t.ring : (isWaiting ? (t.bond_waiting ?? t.blocked) : (card.canOpen ? t.accent : t.border));

    const body = v_flex().flex_1().min_w(0).p(10).gap(5)
      // Top row: status chip + branch + open session link
      .child(
        h_flex().items_center().justify_between().gap(4)
          .child(
            h_flex().items_center().gap(4).flex_wrap()
              .child(
                h_flex().items_center().gap(3).px(5).py(1).rounded(UI.radius).bg(t.raised).border_1().border_color(color)
                  .child(div().size(5).rounded(3).bg(color))
                  .child(div().text_size(UI.text.tiny).font_family("monospace").font_semibold().text_color(color).child(String(card.column || card.status).toUpperCase()))
              )
              .when(Boolean(card.branch), (el) =>
                el.child(
                  div().px(5).py(1).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
                    .text_size(UI.text.tiny).font_family("monospace").text_color(t.muted).truncate().child(card.branch)
                )
              )
          )
          .when(Boolean(card.canOpen), (el) =>
            el.child(
              div().text_size(UI.text.tiny).font_family("monospace").text_color(t.accent).child("Abrir sesión →")
            )
          )
      )
      // Ticket title
      .child(div().text_size(UI.text.title).font_semibold().font_family("monospace").text_color(t.foreground).child(card.title))
      // Hub and Repositories
      .when(Boolean(card.hub), (el) =>
        el.child(
          v_flex().gap(2).font_family("monospace").text_size(UI.text.small)
            .child(
              h_flex().gap(4).items_center().truncate()
                .child(div().text_color(t.dim).child("hub:"))
                .child(div().text_color(t.accent).truncate().child(card.hub.url || card.hub))
            )
            .when(Boolean(card.hub.repos && card.hub.repos.length > 0), (sub) =>
              sub.child(
                h_flex().gap(3).items_center().truncate()
                  .child(div().text_color(t.dim).child("repos:"))
                  .children(card.hub.repos.map((r) =>
                    div().px(4).py(0.5).rounded(4).bg(t.raised).border_1().border_color(t.border).text_color(t.muted).text_size(UI.text.tiny).child(r)
                  ))
              )
            )
        )
      )
      .when(!card.hub && Boolean(card.repo), (el) =>
        el.child(
          h_flex().gap(4).items_center().font_family("monospace").text_size(UI.text.small).truncate()
            .child(div().text_color(t.dim).child("repo:"))
            .child(div().text_color(t.muted).truncate().child(card.repo))
        )
      )
      // Agent & state
      .child(dim(`${card.agent} · ${card.agentState}`))
      // Metrics bar: Cost + Time
      .child(
        h_flex().items_center().justify_between().p(6).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border).font_family("monospace").text_size(UI.text.small)
          .child(
            h_flex().gap(3).items_center()
              .child(div().text_color(t.dim).child("Gasto:"))
              .child(div().font_semibold().text_color(t.working).child(money))
              .child(div().text_color(t.dim).text_size(UI.text.tiny).child(budget))
          )
          .when(Boolean(time), (el) =>
            el.child(
              div().text_color(isWaiting ? (t.bond_waiting ?? t.blocked) : t.muted).child(time)
            )
          )
      )
      // Diagnostic reason if waiting/blocked/failed
      .when(Boolean(card.failureReason) && (card.status === "failed" || card.status === "blocked" || card.column === "error" || card.column === "waiting"),
        (el) => el.child(
          v_flex().p(6).rounded(UI.radius).bg(t.popover).border_1().border_color(t.border).gap(2).font_family("monospace").text_size(UI.text.small)
            .child(
              h_flex().gap(4).items_center()
                .child(div().font_semibold().text_color(t.bond_waiting ?? t.blocked).child("motivo:"))
                .child(div().text_color(t.foreground).truncate().child(card.failureReason))
            )
            .when(Boolean(card.analysis) && card.deliveries.length === 0, (sub) =>
              sub.child(
                h_flex().gap(4).items_center().text_size(UI.text.tiny).text_color(t.dim)
                  .child(div().child("bond hub check:"))
                  .child(div().font_semibold().text_color(card.analysis.status === "ready" ? t.working : t.blocked).child(
                    card.analysis.status === "ready" ? "análisis: listo" : `${card.analysis.gaps.length} huecos`
                  ))
              )
            )
        ))
      .when(Boolean(card.story), (el) => el.child(div().text_size(UI.text.small).font_family("monospace").text_color(t.muted).truncate().child(`historia: ${card.story}`)))
      .when(Boolean(card.issueUrl) && !card.story, (el) => el.child(dim(`issue: ${card.issueUrl.split("/").slice(-3).join("/")}`)))
      .when(Boolean(card.analysis) && card.deliveries.length === 0 && !card.failureReason, (el) => el.child(this.analysisBlock(card.analysis)))
      .children(card.deliveries.map((d) => div().text_size(UI.text.small).font_family("monospace").truncate()
        .text_color(d.status === "failed" ? t.blocked : d.prUrl ? t.accent : t.dim)
        .child(`${d.name}: ${d.prUrl ? `PR #${d.prNumber} · ${d.prUrl}` : d.statusText}${d.error ? ` (${d.error})` : ""}`)))
      .when(card.verifyFailures > 0 && card.status !== "pr_ready" && card.status !== "finished",
        (el) => el.child(dim(`verificación fallida ${card.verifyFailures} ${card.verifyFailures === 1 ? "vez" : "veces"}`)))
      .when(Boolean(card.prUrl) && card.deliveries.length === 0, (el) => el.child(div().text_size(UI.text.small).font_family("monospace").text_color(t.accent).truncate().child(`PR #${card.prNumber} · ${card.prUrl}`)))
      // Copyable docker exec command (D23)
      .when(Boolean(card.containerCommand), (el) =>
        el.child(
          h_flex()
            .id(`docker-cmd-${card.id}`)
            .items_center()
            .justify_between()
            .gap(6)
            .px(6)
            .py(3)
            .rounded(UI.radius)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.copyToClipboard(card.containerCommand, cx);
            })
            .child(
              div()
                .font_family("monospace")
                .text_size(UI.text.tiny)
                .text_color(t.muted)
                .truncate()
                .child(card.containerCommand)
            )
            .child(
              div()
                .text_size(UI.text.small)
                .text_color(t.dim)
                .flex_none()
                .child("📋")
            )
        )
      )
      // Action buttons
      .child(h_flex().pt(2).gap(4).flex_wrap()
        .when(card.canLaunch, (el) => el.child(this.button(`launch-${card.id}`, "Lanzar…", "primary", () => this.openLaunch(card))))
        .when(card.canDeliver, (el) => el.child(this.button(`deliver-${card.id}`, "Entregar…", "primary", () => this.openDeliver(card))))
        .when(card.canNudge, (el) => el.child(this.button(`nudge-${card.id}`, "Desbloquear…", "primary", () => this.openNudge(card))))
        .when(card.canFinish, (el) => el.child(this.button(`finish-${card.id}`, "Terminado", "plain", (_e, cx) => this.finishCard(card, cx))))
        .when(card.canApprove, (el) => el.child(this.button(`approve-${card.id}`, "Aprobar arreglos…", "primary", () => this.openApprove(card))))
        .when(Boolean(card.prUrl) && card.deliveries.length === 0, (el) => el.child(this.button(`pr-${card.id}`, "Abrir PR", "plain", () => this.openPr(card))))
      .children(card.deliveries.filter((d) => d.prUrl).map((d) =>
        this.button(`pr-${card.id}-${d.name}`, `PR ${d.name}`, "plain", () => this.openPr({ ...card, prUrl: d.prUrl, prNumber: d.prNumber }))))
        .when(card.canCancel, (el) => el.child(this.button(`cancel-${card.id}`, "Cancelar…", "danger", () => this.openCancel(card))))
        .when(card.canOpen, (el) => el.child(this.button(`open-${card.id}`, "Abrir sesión", "plain", (cx) => this.selectCard(card, cx))))
        .when(Boolean(card.canShell), (el) => el.child(this.button(`shell-${card.id}`, "Shell del contenedor", "plain", (cx) => this.openContainerShell(card, cx))))
        .child(this.button(`delete-${card.id}`, "Borrar…", "danger", () => this.openDelete(card))));

    return h_flex().id(`card-${card.id}`).flex_none().items_stretch().rounded(UI.radiusLg).overflow_hidden()
      .bg(isSelected ? t.selected : t.surface)
      .border_1().border_color(cardBorder)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.selectCard(card, cx))
      .child(div().w(3).flex_none().bg(color))
      .child(body);
  }

  analysisBlock(a) {
    const t = theme();
    const line = (text, color) => div().text_size(UI.text.small).font_family("monospace").text_color(color).child(text);
    const head = a.status === "ready"
      ? line("análisis del hub: listo", t.muted)
      : line(`análisis del hub: ${a.gaps.length} ${a.gaps.length === 1 ? "hueco" : "huecos"} (${a.fixable} con arreglo)`, t.blocked);
    return v_flex().gap(1)
      .child(head)
      .children(a.gaps.slice(0, 6).map((g) => line(`${g.fixable ? "◆" : "◇"} ${g.message}`, t.foreground)))
      .when(Boolean(a.summary), (el) => el.child(line(`agente de hub: ${a.summary}`, t.dim)))
      .children(a.warnings.slice(0, 3).map((w) => line(`! ${w}`, t.dim)));
  }

  // A counter per state in the header: dot in the state's color, label, count.
  counter(col, count) {
    const t = theme();
    return h_flex().id(`count-${col.id}`).flex_none().gap(4).items_center().px(7).h(22).rounded(11)
      .bg(t.raised).border_1().border_color(t.border).text_size(UI.text.small).font_family("monospace")
      .child(div().size(6).rounded(3).flex_none().bg(stateColor(t, col.id)))
      .child(div().text_color(t.muted).child(col.label))
      .child(div().font_semibold().text_color(count > 0 ? t.foreground : t.dim).child(String(count)));
  }

  // A filter picker chip: «Repo: todos ▾»; highlighted while it filters.
  filterChip(id, label, value, onClick) {
    const t = theme();
    return h_flex().id(id).flex_none().gap(4).items_center().px(8).h(UI.button).rounded(UI.radius).border_1()
      .border_color(value ? t.accent : t.border).bg(value ? t.selected : t.raised)
      .text_size(UI.text.small).font_family("monospace").text_color(value ? t.foreground : t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click(() => onClick())
      .child(`${label}: ${value ?? "todos"} ▾`);
  }

  renderHeader(cards, shown) {
    const t = theme();
    const counts = columnCounts(shown);
    const filter = shared(FILTER_KEY) ?? {};
    const opts = filterOptions(cards);
    const filtering = Boolean(filter.repo || filter.agent || this.search.value().trim());

    // Calculate total cost and budget for shown tickets
    let totalCost = 0;
    let totalBudget = 0;
    for (const c of shown) {
      totalCost += c.costUsd || 0;
      totalBudget += c.budgetUsd || 0;
    }
    const costText = `$${totalCost.toFixed(2)} / $${totalBudget.toFixed(2)}`;

    return v_flex().gap(8).pb(4)
      .child(
        h_flex().items_center().gap(10)
          .child(div().text_size(UI.text.title + 1).font_semibold().font_family("monospace").text_color(t.foreground).child("Tablero"))
          // Global metrics banner matching design
          .child(
            h_flex().items_center().gap(8).px(10).py(3).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border).font_family("monospace").text_size(UI.text.small)
              .child(
                h_flex().gap(3).items_center()
                  .child(div().text_color(t.muted).child("Tablero:"))
                  .child(div().font_semibold().text_color(t.foreground).child(`${shown.length} tickets`))
              )
              .child(div().text_color(t.border).child("|"))
              .child(
                h_flex().gap(6).items_center()
                  .children(COLUMNS.map((c) =>
                    h_flex().items_center().gap(2)
                      .child(div().size(5).rounded(3).bg(stateColor(t, c.id)))
                      .child(div().text_color(counts[c.id] > 0 ? stateColor(t, c.id) : t.dim).child(String(counts[c.id] ?? 0)))
                  ))
              )
              .child(div().text_color(t.border).child("|"))
              .child(
                h_flex().gap(3).items_center()
                  .child(div().text_color(t.muted).child("Gasto:"))
                  .child(div().font_semibold().text_color(t.working).child(costText))
              )
          )
          .child(div().flex_1())
          .child(this.button("new-ticket", "+ Nuevo ticket", "primary", () => this.openCreate()))
      )
      .child(
        h_flex().items_center().gap(6).flex_wrap()
          .children(COLUMNS.map((c) => this.counter(c, counts[c.id] ?? 0)))
          .child(div().flex_1().min_w(8))
          .child(this.filterChip("f-repo", "Repo", filter.repo ?? null, () => this.openPick("repo", opts.repos)))
          .child(this.filterChip("f-agent", "Agente", filter.agent ?? null, () => this.openPick("agent", opts.agents)))
          .child(Input.new(this.search).w(200).h(UI.button).px(8).rounded(UI.radius).border_1().border_color(t.border)
            .bg(t.raised).text_size(UI.text.small).font_family("monospace"))
          .when(filtering, (el) => el.child(this.button("f-clear", "Quitar filtros", "plain", () => {
            this.search.set_value("");
            setShared(FILTER_KEY, {});
          })))
      );
  }

  // An empty column placeholder matching design
  emptyColumnPlaceholder(colId) {
    const t = theme();
    const msgs = {
      ready: "Sin tareas pendientes",
      running: "Ningún run en proceso",
      waiting: "Sin tareas en espera",
      finished: "Ninguna tarea finalizada hoy",
      error: "Sin errores reportados",
    };
    const msg = msgs[colId] ?? "Columna vacía";
    return v_flex()
      .w_full()
      .p(16)
      .gap(4)
      .items_center()
      .justify_center()
      .rounded(UI.radius)
      .border_1()
      .border_color(t.border)
      .text_size(UI.text.small)
      .font_family("monospace")
      .text_color(t.dim)
      .child(div().text_size(14).child("▫"))
      .child(div().child(msg));
  }

  // An empty column, folded to a strip: its color, its count and its label letter by letter.
  foldedColumn(col) {
    const t = theme();
    return v_flex().id(`col-${col.id}`).flex_none().w(UI.folded).h_full().items_center().gap(6).py(8)
      .bg(t.chrome).rounded(UI.radiusLg).border_t(3).border_color(stateColor(t, col.id))
      .child(div().text_size(UI.text.small).font_family("monospace").text_color(t.dim).child("0"))
      .children([...col.label.toUpperCase()].map((ch) => div().text_size(UI.text.tiny).font_family("monospace").font_semibold()
        .text_color(t.muted).child(ch === " " ? "·" : ch)));
  }

  column(col) {
    const t = theme();
    const color = stateColor(t, col.id);
    const count = col.cards.length;
    return v_flex().id(`col-${col.id}`).flex_none().w(UI.columnWidth || 270).h_full().gap(6).p(8).bg(t.chrome).rounded(UI.radiusLg)
      .border_1().border_color(t.border)
      .overflow_y_scrollbar()
      .child(
        h_flex().items_center().justify_between().p(4).border_b(1).border_color(t.border)
          .child(
            h_flex().items_center().gap(6)
              .child(div().size(8).rounded(4).flex_none().bg(color))
              .child(div().text_size(UI.text.small).font_semibold().font_family("monospace").text_color(color).child(col.label.toUpperCase()))
          )
          .child(
            div().px(6).py(1).rounded(10).bg(t.raised).border_1().border_color(t.border)
              .text_size(UI.text.tiny).font_family("monospace").font_semibold().text_color(count > 0 ? color : t.dim).child(String(count))
          )
      )
      .when(count === 0, (el) => el.child(this.emptyColumnPlaceholder(col.id)))
      .children(col.cards.map((c) => this.card(c)));
  }

  renderSessionBar(card) {
    const t = theme();
    const colColor = stateColor(t, card.column);
    return h_flex()
      .id("bond-session-bar")
      .size_full()
      .px(10)
      .gap(10)
      .items_center()
      .bg(t.chrome)
      .border_b(1)
      .border_color(t.border)
      .text_color(t.foreground)
      .font_family("monospace")
      .child(
        h_flex()
          .id("btn-back-to-kanban")
          .h(26)
          .px(8)
          .gap(4)
          .items_center()
          .rounded(UI.radius)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .text_size(UI.text.small)
          .font_family("monospace")
          .font_semibold()
          .text_color(t.accent)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.backToKanban(cx))
          .child("← Volver al kanban")
      )
      .child(div().w(1).h(16).bg(t.border))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().size(7).rounded(4).bg(colColor))
          .child(
            div()
              .font_semibold()
              .text_size(UI.text.body)
              .font_family("monospace")
              .text_color(t.foreground)
              .truncate()
              .child(String(card.title || card.id))
          )
      )
      .when(Boolean(card.branch), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .rounded(UI.radius)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .text_size(UI.text.tiny)
            .font_family("monospace")
            .text_color(t.muted)
            .truncate()
            .child(String(card.branch))
        )
      )
      .when(Boolean(card.repo), (el) =>
        el.child(
          div()
            .text_size(UI.text.small)
            .font_family("monospace")
            .text_color(t.dim)
            .truncate()
            .child(`· repos: ${String(card.repo)}`)
        )
      )
      .child(div().flex_1())
      .when(Boolean(card.canShell), (el) =>
        el.child(
          this.button(`session-shell-${card.id}`, "Shell del contenedor", "plain", (cx) =>
            this.openContainerShell(card, cx)
          )
        )
      )
      .child(
        div()
          .px(6)
          .py(2)
          .rounded(UI.radius)
          .bg(t.raised)
          .border_1()
          .border_color(colColor)
          .text_size(UI.text.tiny)
          .font_family("monospace")
          .font_semibold()
          .text_color(colColor)
          .child(String(card.state || card.column).toUpperCase())
      );
  }

  renderBoard() {
    const t = theme();
    const cards = buildCards(this.tickets, this.runs, this.agentStatus);
    this.syncSpaces(cards);

    if (this.boardMode === "session" && this.selectedCardId) {
      const activeCard = cards.find((c) => c.id === this.selectedCardId);
      if (activeCard) {
        return this.renderSessionBar(activeCard);
      }
      this.backToKanban();
    }

    const filter = shared(FILTER_KEY) ?? {};
    const shown = filterCards(cards, { repo: filter.repo, agent: filter.agent, text: this.search.value() });
    const columns = groupByColumn(shown);
    return v_flex().id("bond-board").size_full().p(10).gap(8).bg(t.canvas).text_color(t.foreground)
      .child(this.renderHeader(cards, shown))
      .when(Boolean(this.apiError), (el) => el.child(div().p(8).rounded(UI.radius).bg(t.raised).border_1().border_color(t.blocked)
        .text_size(UI.text.small).font_family("monospace").text_color(t.blocked).child(`No hay respuesta de ${apiUrl()}: ${this.apiError}`)))
      .child(h_flex().id("bond-columns").flex_1().min_h(0).gap(8).items_stretch().overflow_x_scrollbar()
        .children(columns.map((col) => this.column(col))));
  }

  renderDialog(title, body, actions) {
    const t = theme();
    return v_flex().id("bond-dialog").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().p(18).gap(10).bg(t.popover).rounded(UI.radiusLg).border_1().border_color(t.border).text_color(t.foreground).font_family("monospace")
      .child(h_flex().items_center().child(div().flex_1().text_size(UI.text.title + 2).font_semibold().child(title))
        .child(div().text_size(UI.text.small).text_color(t.dim).child("Esc")))
      .children(body)
      .when(Boolean(this.error), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(this.error)))
      .child(h_flex().pt(8).gap(8).justify_end().children(actions));
  }

  // One labelled field of the new-ticket form, with its error under it.
  field(label, control, error) {
    const t = theme();
    return v_flex().gap(3)
      .child(div().text_size(UI.text.small).font_medium().text_color(t.muted).child(label))
      .child(control)
      .when(Boolean(error), (el) => el.child(div().text_size(UI.text.small).text_color(t.blocked).child(error)));
  }

  // A choice among a few (mode, agent): the chosen one in the accent's tint.
  choice(id, label, on, action) {
    const t = theme();
    return h_flex().id(id).flex_none().h(24).px(9).items_center().rounded(UI.radius).border_1()
      .border_color(on ? t.accent : t.input).bg(on ? t.selected : t.surface)
      .text_size(12).text_color(on ? t.foreground : t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { action(); cx.notify(); })
      .child(label);
  }

  renderCreate(p) {
    const t = theme();
    const e = this.errors ?? {};
    const input = (k) => Input.new(this.fields[k]).h(30).px(9).rounded(UI.radius).border_1()
      .border_color(e[k] ? t.blocked : t.input).bg(t.background).text_size(12.5);
    const area = (k, h) => Textarea.new(this.fields[k]).h(h).p(8).rounded(UI.radius).border_1()
      .border_color(e[k] ? t.blocked : t.input).bg(t.background).text_size(12);
    const where = this.mode === "repo"
      ? this.field("Repo de GitHub", input("repo"), e.repo)
      : this.mode === "list"
        ? this.field("Repos (se crea un hub con ellos)", area("repos", 70), e.repos)
        : this.field("Hub existente", input("hub"), e.hub);
    return this.renderDialog("Nuevo ticket", [
      this.field("Título", input("title"), e.title),
      this.field("Historia de usuario (URL de GitHub Issue, opcional)", input("issue"), e.issue),
      this.field("Dónde trabaja", h_flex().gap(6).flex_wrap()
        .children(TICKET_MODES.map((m) => this.choice(`mode-${m.id}`, m.label, this.mode === m.id, () => { this.mode = m.id; }))), null),
      where,
      h_flex().gap(10)
        .child(div().flex_1().child(this.field(this.mode === "hub" ? "Rama base del hub" : "Rama base", input("base"), e.base)))
        .child(div().w(90).child(this.field("Tope USD", input("budget"), e.budget)))
        .child(div().w(90).child(this.field("Timeout min", input("timeout"), e.timeout))),
      this.field("Agente", h_flex().gap(6).flex_wrap()
        .children(AGENTS.map((a) => this.choice(`agent-${a}`, a, this.agent === a, () => { this.agent = a; }))), e.agent),
      this.field("Descripción", area("description", 56), null),
      this.field("Encargo al agente", area("prompt", 56), null),
      this.field("Verificación", area("verify", 44), e.verify),
      div().text_size(UI.text.small).text_color(t.dim).child("El ticket queda en Ready: no arranca hasta que lo lances (D4)."),
    ], [
      this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
      this.button("dlg-create", this.busy ? "Creando…" : "Crear ticket", "primary", (cx) => this.create(cx)),
    ]);
  }

  renderPick(p) {
    const t = theme();
    const row = (value, label) => h_flex().id(`pick-${label}`).h(26).px(10).items_center().rounded(UI.radius)
      .text_size(12.5).cursor_pointer()
      .bg(p.current === value ? t.selected : t.popover)
      .text_color(p.current === value ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => this.pick(value))
      .child(label);
    const options = p.options ?? [];
    return v_flex().id("bond-pick").track_focus(this.handle).on_key_down((ev, cx) => this.key(ev, cx))
      .w_full().p(6).gap(1).bg(t.popover).overflow_y_scrollbar()
      .child(row(null, "Todos"))
      .children(options.map((o) => row(o, o)))
      .when(options.length === 0, (el) => el.child(div().px(10).py(4).text_size(UI.text.small).text_color(t.dim).child("Sin opciones todavía")));
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    if (this.view === "create") return this.renderCreate(p);
    if (this.view === "pick") return this.renderPick(p);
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
    if (this.view === "delete") {
      const prev = this.preview;
      const isFinished = p.status === "finished" || p.column === "finished";
      const unmergedBranches = (prev?.remote_branches ?? []).filter((b) => b.exists && !b.merged);
      const hasUnmerged = isFinished && (unmergedBranches.length > 0 || Boolean(prev?.requires_force));
      const isChecking = prev === null && !this.error;

      const details = [];
      details.push(div().text_size(12.5).text_color(t.muted).child("Se eliminará el ticket y todos sus recursos locales asociados."));
      const ctrName = prev?.container_name || prev?.container;
      if (ctrName) {
        details.push(div().text_size(11.5).text_color(t.dim).child(`Contenedor: ${ctrName}`));
      }
      if (prev?.hc_machine) {
        details.push(div().text_size(11.5).text_color(t.dim).child(`Máquina Herdr: ${prev.hc_machine}`));
      }
      if (prev?.worktrees?.length) {
        details.push(div().text_size(11.5).text_color(t.dim).child(`Worktrees: ${prev.worktrees.join(", ")}`));
      }
      const localBranches = prev?.local_branches || (prev?.local_branch ? [prev.local_branch] : []);
      if (localBranches.length) {
        details.push(div().text_size(11.5).text_color(t.dim).child(`Ramas locales: ${localBranches.join(", ")}`));
      }

      if (isFinished) {
        if (hasUnmerged) {
          details.push(v_flex().p(8).rounded(UI.radius).bg(t.raised).border_1().border_color(t.blocked).gap(4)
            .child(div().text_size(12).font_semibold().text_color(t.blocked).child("Aviso: la rama remota no está integrada"))
            .child(div().text_size(11.5).text_color(t.foreground).child(
              `Las siguientes ramas no están integradas en base: ${unmergedBranches.map((b) => b.branch).join(", ")}. Si las borras, se perderán en GitHub.`
            )));
        } else if (prev?.remote_branches?.length) {
          details.push(div().text_size(11.5).text_color(t.accent).child("La rama remota está integrada en main y se borrará también en GitHub."));
        }
      }

      const actions = [
        this.button("dlg-back", "Volver", "plain", () => closeOverlay(p.overlay)),
        ...(isChecking
          ? [this.button("dlg-checking", "Comprobando…", "plain", () => {})]
          : hasUnmerged
            ? [this.button("dlg-delete-force", this.busy ? "Borrando…" : "Borrar igualmente", "danger", (cx) => this.deleteTicketConfirmed(cx, true))]
            : [this.button("dlg-delete", this.busy ? "Borrando…" : "Borrar", "danger", (cx) => this.deleteTicketConfirmed(cx, false))]),
      ];

      return this.renderDialog(`¿Borrar «${p.title ?? ""}»?`, details, actions);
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
