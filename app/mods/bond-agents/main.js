// bond-agents: the bond layout's right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status within the container.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, shared, setShared, panes, spaces, terminals } from "herdr";
import { api } from "./api.js";
import { UI, stateColor } from "./brand.js";
import { POLL_MS, SELECTED_RUN_KEY, SELECTED_TICKET_KEY, REFRESH_KEY, LIVE_STATES, buildAgentsSections, isAgentTerminal, HIDDEN_KEY, INIT_TAB, agentIcon, machineOf, runMachine, readHidden, pruneHidden, planTabs, planPanels, panelBuildSteps, initTabToClose } from "./model.js";

// Per-run view mode, shared: { runId: true } for PANELES (E2: one tab of the run's space
// split in up to MAX_PANELS agents); absent is PESTAÑAS (one tab per agent). The layout
// file is never rewritten: both modes are native spaces, tabs and splits.
const PANELS_KEY = "bond.agents.panels";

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
      const agentAddrs = liveTerms.filter(isAgentTerminal).map((t) => t.address);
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
      const init = initTabToClose(space, panes() ?? [], machine, agentAddrs);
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

  agentRow(row, t) {
    const toneColor = t[row.style?.tone] ?? t.foreground ?? "#ffffff";
    const agentName = String(row.agentName ?? "agente");
    const repoLabel = String(row.repoLabel ?? "-");
    const icon = String(row.style?.icon ?? "•");
    const label = String(row.style?.label ?? "Desconocido");
    const ahead = String(row.aheadLabel ?? "-");
    const files = String(row.filesLabel ?? "-");
    const isLeader = agentName === "hub leader" || agentName === "Orquestador" || repoLabel === "orquestador" || row.agent?.name === "hub leader" || row.agent?.name === "Orquestador" || row.path === "/workspace/hub";
    const roleTag = isLeader ? "Orquestador" : (row.isDelegate ? "Delegado" : "Worker");
    const rowBorder = isLeader ? (t.bond_indigo ?? t.accent) : (row.isDelegate ? (t.bond_purple ?? t.accent) : t.border);
    const initials = isLeader ? "👑" : agentName.slice(0, 2).toUpperCase();
    // The agent's own icon (herdr's program for its terminal, else its kind's): pi, agy, claude...
    let program = null;
    try {
      program = row.pane ? (terminals() ?? []).find((x) => x.address === row.pane)?.program ?? null : null;
    } catch {}
    const pic = agentIcon(program, row.agent?.kind || row.agentName);

    return v_flex()
      .id(`agent-row-${agentName}-${repoLabel}`)
      .w_full()
      .p(8)
      .rounded(UI.radius)
      .bg(t.surface)
      .border_1()
      .border_color(rowBorder)
      .gap(6)
      .child(
        // Header row: Avatar + Name/Role + Worktree + Status badge
        h_flex()
          .items_start()
          .justify_between()
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .size(28)
                  .rounded(UI.radius)
                  .bg(isLeader ? t.popover : t.raised)
                  .border_1()
                  .border_color(isLeader ? (t.bond_indigo ?? t.accent) : t.border)
                  .flex()
                  .items_center()
                  .justify_center()
                  .text_size(isLeader ? 11 : UI.text.tiny)
                  .font_semibold()
                  .font_family("JetBrains Mono")
                  .text_color(isLeader ? (t.bond_indigo ?? t.accent) : t.muted)
                  .child(pic
                    ? (pic.tint ? svg(pic.icon).size(16).text_color(t.foreground) : image(pic.icon).w(16).h(16))
                    : initials)
              )
              .child(
                v_flex()
                  .gap(1)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(4)
                      .child(
                        div()
                          .text_size(UI.text.body)
                          .font_semibold()
                          .font_family("JetBrains Mono")
                          .text_color(t.foreground)
                          .child(row.minion ? `${row.minion} · ${agentName}` : agentName)
                      )
                      .child(
                        div()
                          .px(4)
                          .py(0.5)
                          .rounded(4)
                          .bg(t.raised)
                          .border_1()
                          .border_color(t.border)
                          .text_size(UI.text.tiny)
                          .font_family("JetBrains Mono")
                          .text_color(isLeader ? (t.bond_indigo ?? t.accent) : t.dim)
                          .child(roleTag)
                      )
                  )
                  .child(
                    div()
                      .text_size(UI.text.tiny)
                      .font_family("JetBrains Mono")
                      .text_color(t.muted)
                      .truncate()
                      .child(repoLabel)
                  )
              )
          )
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .px(5)
              .py(1)
              .rounded(UI.radius)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(UI.text.tiny)
              .font_family("JetBrains Mono")
              .text_color(toneColor)
              .child(icon)
              .child(label)
          )
      )
      // Stats box
      .child(
        v_flex()
          .p(6)
          .rounded(UI.radius)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .gap(2)
          .font_family("JetBrains Mono")
          .text_size(UI.text.tiny)
          .text_color(t.dim)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .child(div().child(row.isDelegate ? "Where:" : "Git Worktree:"))
              .child(div().font_semibold().text_color(t.working).child(row.isDelegate ? String(row.where || row.path || "-") : `${ahead} commits · ${files} ficheros`))
          )
          .when(Boolean(row.branch) && !row.isDelegate, (el) =>
            el.child(
              h_flex()
                .items_center()
                .justify_between()
                .child(div().child("Rama:"))
                .child(div().text_color(t.muted).truncate().child(String(row.branch)))
            )
          )
      )
      // Question block if waiting
      .when(Boolean(row.question), (el) => {
        const qText = typeof row.question === "object"
          ? String(row.question.text ?? JSON.stringify(row.question))
          : String(row.question);
        return el.child(
          v_flex()
            .w_full()
            .p(6)
            .rounded(UI.radius)
            .bg(t.popover)
            .border_1()
            .border_color(stateColor(t, "waiting"))
            .gap(2)
            .font_family("JetBrains Mono")
            .child(
              div()
                .text_size(UI.text.tiny)
                .font_semibold()
                .text_color(stateColor(t, "waiting"))
                .child("Esperando respuesta:")
            )
            .child(
              div()
                .text_size(UI.text.small)
                .text_color(t.foreground)
                .child(qText)
            )
        );
      })
      // Actions: hide (E4) and «Sincronizar Terminal» (brings it back, un-hidden)
      .when(Boolean(row.pane), (el) => {
        const hidden = String(row.pane).includes("/") && readHidden(shared(HIDDEN_KEY)).has(String(row.pane));
        const link = (id, text, color, action) => div()
          .id(id)
          .text_size(UI.text.tiny)
          .font_family("JetBrains Mono")
          .text_color(color)
          .cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click(action)
          .child(text);
        const slug = String(row.pane).replace(/[^a-zA-Z0-9]/g, "_");
        return el.child(
          h_flex()
            .justify_between()
            .items_center()
            .pt(1)
            .child(hidden
              ? div().id(`agent-hidden-${slug}`).text_size(UI.text.tiny).font_family("JetBrains Mono").text_color(t.dim).child("Oculto · sigue vivo")
              : (String(row.pane).includes("/")
                ? link(`agent-hide-${slug}`, "Ocultar", t.dim, () => this.hideAgent(row))
                : div()))
            .child(link(`agent-sync-${slug}`, "Sincronizar Terminal >", t.accent, () => this.focusAgent(row)))
        );
      });
  }

  renderSection(s, t) {
    const isSelected = Boolean(s.isSelected);
    const color = stateColor(t, s.state) ?? t.foreground ?? "#ffffff";
    const title = String(s.title ?? s.run?.id ?? s.ticket?.id ?? "Run");
    const stateText = String(s.state ?? "").toUpperCase();

    return v_flex()
      .id(`agents-section-${s.run?.id ?? s.ticket?.id ?? "run"}`)
      .w_full()
      .p(8)
      .rounded(UI.radiusLg)
      .bg(t.chrome)
      .border_1()
      .border_color(isSelected ? t.ring : t.border)
      .gap(6)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .p(4)
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .flex_1()
              .text_size(UI.text.body)
              .font_semibold()
              .font_family(UI.fontSans)
              .text_color(t.foreground)
              .truncate()
              .child(title)
          )
          .child(
            s.run
              ? div()
                  .px(6)
                  .py(1)
                  .mr(4)
                  .rounded(UI.radius)
                  .bg(this.isPanels(s.run.id) ? (t.bond_indigo ?? t.accent) : t.raised)
                  .border_1()
                  .border_color(this.isPanels(s.run.id) ? (t.bond_indigo ?? t.accent) : t.border)
                  .text_size(UI.text.tiny)
                  .font_family("JetBrains Mono")
                  .font_semibold()
                  .text_color(this.isPanels(s.run.id) ? t.background ?? t.chrome : t.dim)
                  .cursor_pointer()
                  .hover((st) => st.text_color(t.foreground))
                  .on_click(() => this.togglePanels(s.run?.id))
                  .child(this.isPanels(s.run.id) ? "PANELES" : "PESTAÑAS")
              : div()
          )
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(UI.radius)
              .bg(t.raised)
              .border_1()
              .border_color(color)
              .text_size(UI.text.tiny)
              .font_family("JetBrains Mono")
              .font_semibold()
              .text_color(color)
              .child(stateText)
          )
      )
      .when(Boolean(s.run?.failure_reason), (el) =>
        el.child(
          h_flex()
            .p(6)
            .rounded(UI.radius)
            .bg(t.popover)
            .border_1()
            .border_color(t.border)
            .gap(4)
            .items_center()
            .font_family("JetBrains Mono")
            .text_size(UI.text.small)
            .child(div().font_semibold().text_color(stateColor(t, "waiting")).flex_none().child("motivo:"))
            .child(div().text_color(t.foreground).truncate().child(String(s.run.failure_reason)))
        )
      )
      .when(Boolean(s.run?.hub_analysis || s.ticket?.analysis), (el) => {
        const a = s.run?.hub_analysis || s.ticket?.analysis;
        const gaps = Array.isArray(a?.gaps) ? a.gaps : [];
        const fixable = gaps.filter((g) => g?.fix || g?.fixable).length;
        const isReady = a?.status === "ready";
        return el.child(
          v_flex()
            .p(8)
            .rounded(UI.radius)
            .bg(t.popover)
            .border_1()
            .border_color(t.border)
            .gap(4)
            .font_family("JetBrains Mono")
            .text_size(UI.text.small)
            .child(
              h_flex()
                .items_center()
                .gap(4)
                .child(div().font_semibold().text_color(t.dim).child("bond hub check:"))
                .child(
                  div()
                    .font_semibold()
                    .text_color(isReady ? t.working : t.blocked)
                    .child(isReady ? "análisis: listo" : `${gaps.length} ${gaps.length === 1 ? "hueco" : "huecos"} (${fixable} con arreglo)`)
                )
            )
            .when(gaps.length > 0, (sub) =>
              sub.children(
                gaps.map((g) =>
                  div()
                    .text_size(UI.text.tiny)
                    .font_family("JetBrains Mono")
                    .text_color(t.dim)
                    .child(String(`· ${g?.message || g?.id || "hueco detectado"}${g?.fix || g?.fixable ? " (se arregla solo)" : ""}`))
                )
              )
            )
            .when(Boolean(a?.summary), (sub) =>
              sub.child(
                div()
                  .text_size(UI.text.tiny)
                  .font_family("JetBrains Mono")
                  .text_color(t.dim)
                  .child(String(`agente de hub: ${a.summary}`))
              )
            )
        );
      })
      .when(s.rows.length === 0, (el) =>
        el.child(
          div()
            .p(8)
            .text_size(UI.text.small)
            .font_family("JetBrains Mono")
            .text_color(t.dim)
            .child("Sin equipo de agentes activo")
        )
      )
      .when(s.rows.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(6)
            .children(s.rows.map((r) => this.agentRow(r, t)))
        )
      );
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
            h_flex()
              .items_center()
              .gap(6)
              .child(div().text_size(14).child("👥"))
              .child(
                div()
                  .text_size(UI.text.title)
                  .font_bold()
                  .font_family(UI.fontSans)
                  .text_color(t.foreground)
                  .child("AGENTES")
              )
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
