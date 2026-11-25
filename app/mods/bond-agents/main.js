// bond-agents: the bond layout's right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status within the container.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, shared, setShared, panes, spaces, terminals } from "herdr";
import { api } from "./api.js";
import { UI, stateColor } from "./brand.js";
import { POLL_MS, SELECTED_RUN_KEY, SELECTED_TICKET_KEY, REFRESH_KEY, LIVE_STATES, buildAgentsSections, isAgentTerminal, runAgentAddrs, HIDDEN_KEY, INIT_TAB, agentIcon, isLeaderRow, rowName, rowRole, rowStats, attentionOf, machineOf, runMachine, readHidden, pruneHidden, planTabs, planPanels, panelBuildSteps, initTabToClose } from "./model.js";

// Per-run view mode, shared: { runId: true } for PANELES (E2: one tab of the run's space
// split in up to MAX_PANELS agents); absent is PESTAÑAS (one tab per agent). The layout
// file is never rewritten: both modes are native spaces, tabs and splits.
const PANELS_KEY = "bond.agents.panels";

/** A run's state in the board's words (the session header and the cards say the same). */
const RUN_STATE_ES = {
  ready: "LISTO", queued: "EN COLA", analyzing: "ANALIZANDO", running: "EN CURSO", verifying: "VERIFICANDO",
  waiting: "EN ESPERA", blocked: "EN ESPERA", finished: "TERMINADO", pr_ready: "PR LISTA", failed: "ERROR", error: "ERROR",
};

export default class BondAgents extends View {
  init(_props, cx) {
    this.runs = [];
    this.tickets = [];
    this.teamStatusByRun = {};
    this.terminalsByRun = {};
    this.loadError = null;
    this.selectedRunId = shared(SELECTED_RUN_KEY) ?? null;
    this.selectedTicketId = shared(SELECTED_TICKET_KEY) ?? null;
    this.seenRefresh = shared(REFRESH_KEY) ?? null;

    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
    cx.timer.every(1000, (cx) => {
      const selectedRun = shared(SELECTED_RUN_KEY) ?? null;
      const selectedTicket = shared(SELECTED_TICKET_KEY) ?? null;
      const marker = shared(REFRESH_KEY) ?? null;
      let dirty = false;
      if (selectedRun !== this.selectedRunId) {
        this.selectedRunId = selectedRun;
        dirty = true;
      }
      if (selectedTicket !== this.selectedTicketId) {
        this.selectedTicketId = selectedTicket;
        dirty = true;
      }
      if (marker !== this.seenRefresh) {
        this.seenRefresh = marker;
        dirty = true;
      }
      if (dirty) this.refresh(cx);
    });
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      try {
        const [runs, tickets] = await Promise.all([
          api("/runs"),
          api("/tickets"),
        ]);
        this.runs = runs ?? [];
        this.tickets = tickets ?? [];
        this.loadError = null;

        // Fetch team status and terminals only for the selected run
        const statusMap = {};
        const terminalsMap = {};
        const targetRun = this.selectedRunId
          ? this.runs.find((r) => r.id === this.selectedRunId)
          : (this.selectedTicketId ? this.runs.find((r) => r.ticket_id === this.selectedTicketId) : null);

        if (targetRun) {
          try {
            const [statusRes, termRes] = await Promise.allSettled([
              api(`/runs/${targetRun.id}/team-status`),
              api(`/runs/${targetRun.id}/terminals`),
            ]);
            if (statusRes.status === "fulfilled" && Array.isArray(statusRes.value)) {
              statusMap[targetRun.id] = statusRes.value;
            }
            if (termRes.status === "fulfilled" && Array.isArray(termRes.value)) {
              terminalsMap[targetRun.id] = termRes.value;
            }
          } catch {
            // Graceful fallback if endpoints are unavailable
          }
        }

        this.teamStatusByRun = statusMap;
        this.terminalsByRun = terminalsMap;

        // C1: Reconcile view mode idempotently on EVERY refresh
        await this.reconcileView();
      } catch (e) {
        this.loadError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  isRunLive(run) {
    if (!run || typeof run !== "object") return false;
    const state = String(run.state || "").toLowerCase();
    return ["running", "waiting", "verifying", "blocked", "analyzing"].includes(state);
  }

  selectedRun() {
    return this.selectedRunId
      ? this.runs.find((r) => r.id === this.selectedRunId)
      : (this.selectedTicketId ? this.runs.find((r) => r.ticket_id === this.selectedTicketId) : null);
  }

  runTitle(run) {
    const ticket = this.tickets.find((t) => t.id === run?.ticket_id);
    return String(ticket?.title || run?.id || "run");
  }

  /** E4: the hidden list, with the dead terminals of `machine` forgotten (saved if it changed). */
  syncHidden(machine, liveAddrs) {
    const current = shared(HIDDEN_KEY);
    const next = pruneHidden(readHidden(current), machine, liveAddrs);
    if (JSON.stringify([...readHidden(current)].sort()) !== JSON.stringify(next)) setShared(HIDDEN_KEY, next);
    return new Set(next);
  }

  setHidden(addr, hide) {
    const set = readHidden(shared(HIDDEN_KEY));
    if (hide === set.has(addr)) return;
    if (hide) set.add(addr);
    else set.delete(addr);
    setShared(HIDDEN_KEY, [...set].sort());
  }

  /** E1: show the run's space (its machine's), making it when missing. space.new brings a
   *  shell in an INIT_TAB tab that the reconciler closes once the orchestrator has its own. */
  showRunSpace(machine, title) {
    if (!machine) return;
    const sp = (spaces() ?? []).find((s) => s.machine === machine);
    if (sp) {
      if (!sp.active) run("space.select", { id: sp.id });
    } else {
      run("space.new", { machine, name: title, tab: INIT_TAB });
    }
  }

  /**
   * One reconciler, run on every refresh (C1, E3): the desired view (the run's live agents,
   * its mode, the hidden list) against what really shows (panes() of the run's machine).
   */
  async reconcileView() {
    try {
      const targetRun = this.selectedRun();
      // The selected run's terminals are known only if /terminals answered this refresh.
      const termsKnown = Boolean(targetRun && Array.isArray(this.terminalsByRun[targetRun.id]));
      if (!targetRun || !this.isRunLive(targetRun)) return;
      // /terminals failed this refresh: leave tabs and layout as they are (no churn).
      if (!termsKnown) return;

      const liveTerms = this.terminalsByRun[targetRun.id].filter((t) => {
        if (t.exit_code !== null && t.exit_code !== undefined) return false;
        if (t.state && t.state !== "live") return false;
        return true;
      });
      // C7: only coding agents are shown as tabs or blocks; dev servers/shells are not.
      const agentAddrs = runAgentAddrs(liveTerms);
      const machine = runMachine(targetRun);
      const space = (spaces() ?? []).find((s) => s.machine === machine) ?? null;
      if (!space) {
        // The run is selected but its space is gone (closed, or emptied): make it again.
        this.showRunSpace(machine, this.runTitle(targetRun));
        return;
      }
      const paneList = (panes() ?? []).filter((p) => p?.terminal && machineOf(p.terminal) === machine);
      const hidden = this.syncHidden(machine, liveTerms.map((t) => t.address));

      const canKeep = Boolean(space?.active);
      const park = (list) => {
        for (const addr of list) {
          try {
            run("terminal.park", { terminal: addr });
          } catch {}
        }
      };
      if (this.isPanels(targetRun.id)) {
        // PANELES (E2): rebuilt in two passes (park now, build on a pass where none shows).
        const plan = planPanels({ machine, agentAddrs, paneList, hidden, canKeep });
        park(plan.park);
        for (const [cmd, args] of panelBuildSteps(plan.build, plan.baseShown)) {
          try {
            run(cmd, args);
          } catch {}
        }
      } else {
        const plan = planTabs({ machine, agentAddrs, paneList, hidden, canKeep });
        park(plan.park);
        for (const addr of plan.keep) {
          try {
            run("terminal.keep", { terminal: addr, place: "tab" });
          } catch {}
        }
      }
      const init = initTabToClose(space, panes() ?? [], machine, agentAddrs, agentAddrs[0] ?? null);
      if (init) {
        try {
          run("tab.close", { id: init });
        } catch {}
      }
    } catch {}
  }

  /** «Sincronizar Terminal»: un-hide the agent and bring it to the front, giving it a tab
   *  in its run's space when it has no pane (E4) — in PANELES too, for an agent beyond the
   *  grid; a hidden one of the grid goes back to it on the next rebuild. terminal.keep only
   *  lands in the shown space of its own machine, so that space is shown first. */
  focusAgent(row) {
    if (!row.pane) return;
    const addr = String(row.pane);
    try {
      if (!addr.includes("/")) {
        run("pane.focus", { pane: addr });
        return;
      }
      this.setHidden(addr, false);
      const hasPane = (panes() ?? []).some((p) => p?.terminal === addr);
      if (!hasPane) {
        this.showRunSpace(machineOf(addr), this.runTitle(this.selectedRun()));
        run("terminal.keep", { terminal: addr, place: "tab" });
      }
      run("pane.focus", { terminal: addr });
    } catch {}
  }

  /** «Ocultar» (E4): the pane goes, the agent keeps running; back only with «Sincronizar». */
  hideAgent(row) {
    const addr = String(row?.pane ?? "");
    if (!addr.includes("/")) return;
    this.setHidden(addr, true);
    try {
      run("terminal.park", { terminal: addr });
    } catch {}
  }

  panelModes() {
    const m = shared(PANELS_KEY);
    return m && typeof m === "object" ? m : {};
  }

  isPanels(runId) {
    return Boolean(runId && this.panelModes()[runId]);
  }

  /** PESTAÑAS <-> PANELES for one run; other runs keep their mode. */
  togglePanels(runId) {
    if (!runId) return;
    const modes = { ...this.panelModes() };
    if (modes[runId]) delete modes[runId];
    else modes[runId] = true;
    setShared(PANELS_KEY, modes);
    this.reconcileView();
  }

  /** One agent as a list row (lista compacta, 2026-11-23): its icon, name, state with a fixed
   *  width (never past the edge), «program · role», stats only when there are some. Click:
   *  its terminal; the eye button hides it (or shows it again when hidden). */
  agentRow(row, t, hidden = false) {
    const name = rowName(row);
    const leader = isLeaderRow(row);
    const slug = String(row.pane ?? name).replace(/[^a-zA-Z0-9]/g, "_");
    let program = null;
    try {
      program = row.pane ? (terminals() ?? []).find((x) => x.address === row.pane)?.program ?? null : null;
    } catch {}
    const pic = agentIcon(program, row.agent?.kind || row.agentName);
    // «en espera» in the waiting yellow (its style tone is the red `blocked`); the rest as styled.
    const tone = row.style?.label === "En espera" ? stateColor(t, "waiting") : (t[row.style?.tone] ?? t.dim);
    const stateLabel = String(row.style?.label ?? "—").toLowerCase();
    const stats = rowStats(row);
    const remote = String(row.pane ?? "").includes("/");
    const mono = (el) => el.font_family("JetBrains Mono");

    const avatar = div().size(26).flex_none().rounded(UI.radius).bg(t.raised).border_1()
      .border_color(leader ? (t.bond_indigo ?? t.accent) : t.border)
      .flex().items_center().justify_center()
      .child(pic
        ? (pic.tint ? svg(pic.icon).size(15).text_color(t.foreground) : image(pic.icon).w(15).h(15))
        : mono(div().text_size(UI.text.tiny).font_semibold().text_color(t.muted)).child(leader ? "👑" : name.slice(0, 2).toUpperCase()));

    return h_flex().id(`agent-row-${name}-${slug}`).w_full().min_w(0).items_start().gap(8).px(6).py(6)
      .rounded(UI.radius).cursor_pointer().hover((st) => st.bg(t.hover))
      .when(hidden, (el) => el.opacity(0.6))
      .on_click(() => this.focusAgent(row))
      .child(avatar)
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().w_full().min_w(0).items_center().gap(6)
          .child(mono(div().flex_1().min_w(0).truncate().text_size(UI.text.body).font_semibold().text_color(t.foreground)).child(name))
          .child(mono(h_flex().flex_none().items_center().gap(4).text_size(UI.text.tiny).text_color(tone))
            .child(div().size(6).flex_none().rounded(3).bg(tone))
            .child(div().max_w(76).truncate().child(stateLabel))))
        .child(mono(div().w_full().truncate().text_size(UI.text.tiny).text_color(t.dim)).child(rowRole(row)))
        .when(Boolean(stats), (el) => el.child(mono(div().w_full().truncate().text_size(UI.text.tiny).text_color(t.muted)).child(stats))))
      .when(remote, (el) => el.child(
        div().id(`agent-${hidden ? "show" : "hide"}-${slug}`).flex_none().p(3).rounded(4).text_color(t.dim)
          .hover((st) => st.bg(t.raised).text_color(t.foreground))
          .tooltip(hidden ? "Mostrar (vuelve a su pestaña)" : "Ocultar (el agente sigue vivo)")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (hidden) this.focusAgent(row);
            else this.hideAgent(row);
          })
          .child(svg(`mods/bond-agents/${hidden ? "eye" : "eye-off"}.svg`).size(14))));
  }

  /** The run: title (two lines at most), branch and state, the PESTAÑAS | PANELES switch,
   *  one attention notice when an agent waits for the person, then the agents and the
   *  hidden ones apart. */
  renderSection(s, t) {
    const color = stateColor(t, s.state) ?? t.foreground;
    const waitColor = stateColor(t, "waiting");
    const title = String(s.title ?? s.run?.id ?? s.ticket?.id ?? "Run");
    const stateText = RUN_STATE_ES[s.state] ?? String(s.state ?? "").toUpperCase();
    const hiddenSet = readHidden(shared(HIDDEN_KEY));
    const isHidden = (r) => String(r.pane ?? "").includes("/") && hiddenSet.has(String(r.pane));
    const shown = s.rows.filter((r) => !isHidden(r));
    const hiddenRows = s.rows.filter(isHidden);
    const att = attentionOf(shown, s.state === "waiting" ? s.run?.failure_reason : null);
    const panels = Boolean(s.run && this.isPanels(s.run.id));
    const mono = (el) => el.font_family("JetBrains Mono");
    const divider = () => div().w_full().h(1).bg(t.border);

    const seg = (id, label, on) => mono(div().id(id).flex_1().py(3).rounded(UI.radius).flex().justify_center()
      .text_size(UI.text.tiny).font_semibold().cursor_pointer()
      .bg(on ? t.surface : t.raised).text_color(on ? t.foreground : t.dim)
      .border_1().border_color(on ? t.border : t.raised)
      .hover((st) => st.text_color(t.foreground))
      .on_click(() => {
        if (!on && s.run) this.togglePanels(s.run.id);
      }))
      .child(label);

    return v_flex().id(`agents-section-${s.run?.id ?? s.ticket?.id ?? "run"}`).w_full().min_w(0).gap(8)
      // Run header: the title and branch are in the session header beside it; here only the
      // run's state (its title as tooltip) and the PESTAÑAS | PANELES switch.
      .child(v_flex().w_full().min_w(0).gap(5)
        .child(h_flex().id("agents-run-state").w_full().min_w(0).items_center().gap(6).tooltip(title)
          .child(mono(div().flex_1().min_w(0).truncate().text_size(UI.text.tiny).text_color(t.dim)).child("Run"))
          .child(mono(h_flex().flex_none().items_center().gap(4).text_size(UI.text.tiny).font_semibold().text_color(color))
            .child(div().size(6).rounded(3).bg(color))
            .child(stateText)))
        .when(Boolean(s.run), (el) => el.child(h_flex().w_full().p(2).gap(2).rounded(UI.radius).bg(t.raised).border_1().border_color(t.border)
          .child(seg("agents-mode-tabs", "Pestañas", !panels))
          .child(seg("agents-mode-panels", "Paneles", panels)))))
      // One attention notice
      .when(Boolean(att), (el) => el.child(v_flex().w_full().p(8).gap(4).rounded(UI.radius).bg(t.popover).border_1().border_color(waitColor)
        .child(h_flex().items_center().gap(6)
          .child(div().size(7).rounded(4).flex_none().bg(waitColor))
          .child(div().flex_1().min_w(0).truncate().text_size(UI.text.small).font_semibold().font_family(UI.fontSans).text_color(waitColor).child(`${att.name} te necesita`)))
        .when(Boolean(att.text), (sub) => sub.child(div().text_size(UI.text.small).font_family(UI.fontSans).text_color(t.foreground).child(`«${att.text}»`)))
        .when(Boolean(att.row?.pane), (sub) => sub.child(h_flex().justify_end()
          .child(mono(div().id("agents-answer").text_size(UI.text.tiny).font_semibold().text_color(t.accent).cursor_pointer()
            .hover((st) => st.text_color(t.foreground)).on_click(() => this.focusAgent(att.row))).child("Responder →"))))))
      // Why it failed, when nobody is waiting (a waiting run says it in the notice)
      .when(!att && Boolean(s.run?.failure_reason), (el) => el.child(h_flex().w_full().min_w(0).gap(4).items_center()
        .child(mono(div().flex_none().text_size(UI.text.tiny).font_semibold().text_color(color)).child("motivo:"))
        .child(mono(div().flex_1().min_w(0).truncate().text_size(UI.text.tiny).text_color(t.foreground)).child(String(s.run.failure_reason)))))
      .when(Boolean(s.run?.hub_analysis || s.ticket?.analysis), (el) => {
        const a = s.run?.hub_analysis || s.ticket?.analysis;
        const gaps = Array.isArray(a?.gaps) ? a.gaps : [];
        const fixable = gaps.filter((g) => g?.fix || g?.fixable).length;
        const isReady = a?.status === "ready";
        return el.child(mono(v_flex().w_full().p(8).gap(3).rounded(UI.radius).bg(t.popover).border_1().border_color(t.border).text_size(UI.text.tiny))
          .child(h_flex().gap(4).items_center()
            .child(div().font_semibold().text_color(t.dim).child("bond hub check:"))
            .child(div().font_semibold().text_color(isReady ? t.working : t.blocked)
              .child(isReady ? "análisis: listo" : `${gaps.length} ${gaps.length === 1 ? "hueco" : "huecos"} (${fixable} con arreglo)`)))
          .children(gaps.map((g) => div().text_color(t.dim).child(String(`· ${g?.message || g?.id || "hueco detectado"}${g?.fix || g?.fixable ? " (se arregla solo)" : ""}`))))
          .when(Boolean(a?.summary), (sub) => sub.child(div().text_color(t.dim).child(String(`agente de hub: ${a.summary}`)))));
      })
      .child(divider())
      .when(s.rows.length === 0, (el) => el.child(mono(div().p(6).text_size(UI.text.small).text_color(t.dim)).child("Sin equipo de agentes activo")))
      .when(shown.length > 0, (el) => el.child(v_flex().w_full().gap(2).children(shown.map((r) => this.agentRow(r, t, false)))))
      .when(hiddenRows.length > 0, (el) => el
        .child(divider())
        .child(mono(div().px(6).text_size(UI.text.tiny).font_semibold().text_color(t.dim)).child(`Ocultos (${hiddenRows.length})`))
        .child(v_flex().w_full().gap(2).children(hiddenRows.map((r) => this.agentRow(r, t, true)))));
  }

  render() {
    const t = theme();
    const hasSelected = Boolean(this.selectedRunId || this.selectedTicketId);
    const sections = buildAgentsSections(
      this.runs,
      this.tickets,
      this.selectedRunId,
      this.teamStatusByRun,
      this.selectedTicketId,
      this.terminalsByRun
    );
    const hasRun = Boolean(sections[0]?.run);
    const activeCount = sections[0]?.rows?.length ?? 0;
    const pillText = hasRun
      ? (activeCount > 0 ? `${activeCount} ${activeCount === 1 ? "activo" : "activos"}` : "1 activo")
      : "Sin run activo";
    const pillActive = hasRun;

    return v_flex()
      .id("bond-agents")
      .size_full()
      .p(10)
      .gap(8)
      .bg(t.chrome)
      .text_color(t.foreground)
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .p(2)
          .child(
            div()
              .text_size(UI.text.small)
              .font_semibold()
              .font_family(UI.fontSans)
              .text_color(t.muted)
              .child("AGENTES")
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(
                div()
                  .px(8)
                  .py(1)
                  .rounded(12)
                  .bg(t.raised)
                  .border_1()
                  .border_color(pillActive ? (t.bond_indigo ?? t.accent) : t.border)
                  .text_size(UI.text.tiny)
                  .font_family("JetBrains Mono")
                  .font_semibold()
                  .text_color(pillActive ? (t.bond_indigo ?? t.accent) : t.dim)
                  .child(pillText)
              )
              .child(
                div()
                  .id("agents-close")
                  .w(24)
                  .h(22)
                  .rounded(UI.radius)
                  .flex()
                  .items_center()
                  .justify_center()
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => run("layout.toggle", { id: "agents" }))
                  .child("✕")
              )
          )
      )
      .when(Boolean(this.loadError), (el) =>
        el.child(
          div()
            .p(6)
            .rounded(UI.radius)
            .bg(t.raised)
            .border_1()
            .border_color(t.blocked)
            .text_size(UI.text.small)
            .font_family("JetBrains Mono")
            .text_color(t.blocked)
            .child(String(`API: ${this.loadError}`))
        )
      )
      .when(!hasSelected, (el) =>
        el.child(
          v_flex()
            .flex_1()
            .items_center()
            .justify_center()
            .p(16)
            .gap(6)
            .child(
              div()
                .size(46)
                .rounded(UI.radiusLg)
                .bg(t.raised)
                .border_1()
                .border_color(t.border)
                .flex()
                .items_center()
                .justify_center()
                .text_size(18)
                .text_color(t.dim)
                .child("↖")
            )
            .child(
              div()
                .text_size(UI.text.body + 1)
                .font_semibold()
                .font_family(UI.fontSans)
                .text_color(t.foreground)
                .child("Selecciona una tarjeta para ver el detalle")
            )
            .child(
              div()
                .text_size(UI.text.small)
                .font_family(UI.fontSans)
                .text_color(t.dim)
                .text_center()
                .child("Haz clic en cualquier ticket del tablero para desplegar la sesión, la consola y los agentes involucrados en su ejecución.")
            )
        )
      )
      .when(hasSelected && sections.length === 0, (el) =>
        el.child(
          div()
            .p(8)
            .text_size(UI.text.small)
            .font_family("JetBrains Mono")
            .text_color(t.dim)
            .child("No hay agentes ni tareas en ejecución.")
        )
      )
      .children(sections.map((s) => this.renderSection(s, t)));
  }
}
