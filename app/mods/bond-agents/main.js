// bond-agents: the bond layout's right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status within the container.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, shared, setShared, readTextFile, writeTextFile, appHome, panes } from "herdr";
import { api } from "./api.js";
import { UI, stateColor } from "./brand.js";
import { POLL_MS, SELECTED_RUN_KEY, SELECTED_TICKET_KEY, REFRESH_KEY, LIVE_STATES, buildAgentsSections, isAgentTerminal, planMirrorPurge, filterParkable } from "./model.js";

// Shared flag for per-run panel mode: { runId: true }. "Paneles" shows the run's
// live terminals as layout blocks (max 4) rewritten into the layout file; the
// default "Pestañas" keeps them as tabs of the window (terminal.keep).
const PANELS_KEY = "bond.agents.panels";
const MAX_PANELS = 4;
const RUNTERM_ID = "bond-runterm";
// C8: terminals the mod mirrored (terminal.keep), { addr: runId }, kept in shared so a
// reload of the mod still knows what it mirrored and can park it.
const MIRROR_KEY = "bond.agents.mirrored";

/**
 * Pure decision function for the Agents panel view modes (PESTAÑAS vs PANELES).
 * Returns { keep: string[], park: string[], panels: string[] }.
 *
 * @param {string|null} mode - "pestañas" / "tabs" or "paneles" / "panels" or null/"off"
 * @param {Array<string|object>} terminals - Live terminals of the run (addresses or {address, state, exit_code})
 * @param {Iterable<string>} keptAddrs - Terminal addresses currently kept as panes/tabs in the window
 * @returns {{ keep: string[], park: string[], panels: string[] }}
 */
export function planViewActions(mode, terminals, keptAddrs) {
  const norm = String(mode ?? "").toLowerCase().trim();
  const isPanels = norm === "paneles" || norm === "panels";
  const isTabs = norm === "pestañas" || norm === "pestanas" || norm === "tabs";

  // Filter and extract unique live terminal addresses
  const liveList = [];
  const seenAddrs = new Set();
  for (const t of terminals ?? []) {
    if (!t) continue;
    if (typeof t === "object") {
      if (t.exit_code !== null && t.exit_code !== undefined) continue;
      if (t.state && t.state !== "live") continue;
    }
    const addr = typeof t === "string" ? t : (t.address || t.terminal);
    if (!addr || seenAddrs.has(addr)) continue;
    seenAddrs.add(addr);
    liveList.push(addr);
  }

  const keptSet = new Set(keptAddrs ?? []);

  if (isPanels) {
    // Modo PANELES (C3):
    // Layout gets up to 4 blocks (MAX_PANELS), with /t1 first
    const leader = liveList.find((a) => a.endsWith("/t1"));
    const nonLeaders = liveList.filter((a) => !a.endsWith("/t1"));
    const panels = (leader ? [leader, ...nonLeaders] : nonLeaders).slice(0, MAX_PANELS);

    // Park ALL kept panes/tabs of this run; keep none as tabs
    const park = Array.from(keptSet);
    const keep = [];

    return { keep, park, panels };
  }

  if (isTabs) {
    // Modo PESTAÑAS (C2):
    // Delegates are live terminals that do NOT end with /t1
    const delegates = liveList.filter((a) => !a.endsWith("/t1"));
    const delegateSet = new Set(delegates);

    // Keep live delegates not yet kept
    const keep = delegates.filter((a) => !keptSet.has(a));

    // Park kept addresses that are no longer live delegates (excluding /t1 orchestrator)
    const park = Array.from(keptSet).filter((a) => !a.endsWith("/t1") && !delegateSet.has(a));

    // No layout blocks in tabs mode
    const panels = [];

    return { keep, park, panels };
  }

  // Off / Inactive / Run ended (C5):
  // Layout has no blocks; all kept panes of the run are parked
  return {
    keep: [],
    park: Array.from(keptSet),
    panels: [],
  };
}

export default class BondAgents extends View {
  init(_props, cx) {
    this.runs = [];
    this.tickets = [];
    this.teamStatusByRun = {};
    this.terminalsByRun = {};
    // Delegates already mirrored into the window as panes (terminal.keep).
    this.autoMirror = this.loadMirror(); // addr -> runId of terminals kept as tabs (C8: persisted)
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

  loadMirror() {
    const saved = shared(MIRROR_KEY);
    const map = new Map();
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      for (const [addr, rid] of Object.entries(saved)) {
        if (addr) map.set(addr, typeof rid === "string" ? rid : null);
      }
    }
    return map;
  }

  /** Persist autoMirror in shared (C8), only when it changed: setShared re-renders every mod. */
  saveMirror() {
    const next = Object.fromEntries([...this.autoMirror].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const prev = shared(MIRROR_KEY);
    if (JSON.stringify(prev ?? {}) !== JSON.stringify(next)) setShared(MIRROR_KEY, next);
  }

  isRunLive(run) {
    if (!run || typeof run !== "object") return false;
    const state = String(run.state || "").toLowerCase();
    return ["running", "waiting", "verifying", "blocked", "analyzing"].includes(state);
  }

  getRunKeptAddresses(run, liveTerms) {
    const kept = new Set();
    const prefixes = new Set();
    if (run?.hc_machine) prefixes.add(run.hc_machine);
    if (run?.hc_terminal && run.hc_terminal.includes("/")) {
      prefixes.add(run.hc_terminal.split("/")[0]);
    }
    if (run?.id) {
      prefixes.add(`bond-${run.id}`);
      prefixes.add(`bond-app-${run.id}`);
    }
    for (const t of liveTerms ?? []) {
      const addr = typeof t === "string" ? t : t?.address;
      if (addr && addr.includes("/")) {
        prefixes.add(addr.split("/")[0]);
      }
    }

    try {
      const allPanes = panes() ?? [];
      for (const p of allPanes) {
        const term = p?.terminal;
        if (!term || typeof term !== "string") continue;
        for (const pref of prefixes) {
          if (term === pref || term.startsWith(`${pref}/`)) {
            kept.add(term);
            break;
          }
        }
      }
    } catch {}

    for (const [addr, rid] of this.autoMirror) {
      if (rid === run?.id) {
        kept.add(addr);
      } else if (!rid && prefixes.size > 0) {
        for (const pref of prefixes) {
          if (addr.startsWith(`${pref}/`)) {
            kept.add(addr);
            break;
          }
        }
      }
    }

    return kept;
  }

  async reconcileView() {
    try {
      const targetRun = this.selectedRunId
        ? this.runs.find((r) => r.id === this.selectedRunId)
        : (this.selectedTicketId ? this.runs.find((r) => r.ticket_id === this.selectedTicketId) : null);

      const isLive = this.isRunLive(targetRun);
      // The selected run's terminals are known only if /terminals answered this refresh.
      const termsKnown = Boolean(targetRun && Array.isArray(this.terminalsByRun[targetRun.id]));
      const rawTerms = termsKnown ? this.terminalsByRun[targetRun.id] : [];
      const liveTerms = rawTerms.filter((t) => {
        if (t.exit_code !== null && t.exit_code !== undefined) return false;
        if (t.state && t.state !== "live") return false;
        return true;
      });
      // C7: only coding agents are mirrored as tabs or blocks; dev servers/shells are not.
      const agentTerms = liveTerms.filter(isAgentTerminal);

      // C8: park mirrors of other runs, of runs no longer live, and of dead or non-agent
      // terminals — including ones mirrored before a reload of the mod (persisted).
      const purge = planMirrorPurge(this.autoMirror, {
        currentRunId: targetRun?.id ?? null,
        liveRunIds: this.runs.filter((r) => this.isRunLive(r)).map((r) => r.id),
        liveAgentAddrs: termsKnown ? agentTerms.map((t) => t.address) : null,
      });
      for (const addr of purge.park) {
        this.autoMirror.delete(addr);
        try {
          run("terminal.park", { terminal: addr });
        } catch {}
      }
      this.saveMirror();

      if (!targetRun || !isLive) {
        // Run not live or no run: layout must be clean and identical to installed (C5)
        await this.applyPanelLayout([]);
        return;
      }
      // /terminals failed this refresh: leave tabs and layout as they are (no churn).
      if (!termsKnown) return;

      const keptAddrs = this.getRunKeptAddresses(targetRun, liveTerms);
      const mode = this.isPanels(targetRun.id) ? "paneles" : "pestañas";
      const plan = planViewActions(mode, agentTerms, keptAddrs);
      // C8: never park a live pane the mod did not mirror unless PANELES gives it a block.
      const park = filterParkable(plan.park, {
        mode,
        mirrored: this.autoMirror,
        liveAddrs: liveTerms.map((t) => t.address),
        liveAgentAddrs: agentTerms.map((t) => t.address),
      });

      // Park actions (C3, C5)
      for (const addr of park) {
        this.autoMirror.delete(addr);
        try {
          run("terminal.park", { terminal: addr });
        } catch {}
      }

      // Keep actions (C2)
      for (const addr of plan.keep) {
        this.autoMirror.set(addr, targetRun.id);
        try {
          run("terminal.keep", { terminal: addr, place: "tab" });
        } catch {}
      }
      this.saveMirror();

      // Layout panel sync (C2, C3, C5, C6)
      await this.applyPanelLayout(plan.panels);
    } catch {}
  }

  focusAgent(row) {
    if (!row.pane) return;
    const addr = String(row.pane);
    try {
      if (addr.includes("/")) {
        const runId = this.selectedRunId;
        if (this.isPanels(runId)) {
          // PANELES: pane.focus of the layout block (C4)
          run("pane.focus", { terminal: addr });
        } else {
          // PESTAÑAS: terminal.keep as tab + pane.focus, without peek (C4)
          try {
            run("terminal.keep", { terminal: addr, place: "tab" });
            if (runId) {
              this.autoMirror.set(addr, runId);
              this.saveMirror();
            }
          } catch {}
          run("pane.focus", { terminal: addr });
        }
      } else {
        run("pane.focus", { pane: addr });
      }
    } catch {}
  }

  panelModes() {
    const m = shared(PANELS_KEY);
    return m && typeof m === "object" ? m : {};
  }

  isPanels(runId) {
    return Boolean(runId && this.panelModes()[runId]);
  }

  togglePanels(runId) {
    if (!runId) return;
    const modes = this.isPanels(runId) ? {} : { [runId]: true };
    setShared(PANELS_KEY, modes);
    this.reconcileView();
  }

  /** Rewrite the layout's `bond-runterm` blocks from the live terminals of the
   * run in panel mode (max MAX_PANELS). herdr-app hot-reloads the layout file;
   * the write is guarded by the expected previous content. */
  async applyPanelLayout(panelAddrs = null) {
    try {
      const name = String(shared("layout") || "bond");
      const path = `${appHome()}/layouts/${name}.json`;
      const text = await readTextFile(path);
      if (text == null) return;
      let doc;
      try {
        doc = JSON.parse(text);
      } catch {
        return;
      }
      const strip = (n) => {
        if (n && Array.isArray(n.children)) {
          n.children = n.children.filter((c) => c?.id !== RUNTERM_ID);
          n.children.forEach(strip);
        }
      };
      strip(doc);

      let addrs = [];
      if (Array.isArray(panelAddrs)) {
        addrs = panelAddrs.slice(0, MAX_PANELS);
      } else {
        const runId = Object.keys(this.panelModes()).find((k) => this.panelModes()[k]);
        if (runId) {
          const targetRun = this.runs.find((r) => r.id === runId);
          if (this.isRunLive(targetRun)) {
            const terms = (this.terminalsByRun[runId] || []).filter((t) => {
              if (t.exit_code !== null && t.exit_code !== undefined) return false;
              if (t.state && t.state !== "live") return false;
              return isAgentTerminal(t); // C7
            });
            const plan = planViewActions("paneles", terms, []);
            addrs = plan.panels;
          }
        }
      }

      if (addrs.length > 0) {
        const find = (n, id) => {
          if (!n || typeof n !== "object") return null;
          if (n.id === id) return n;
          for (const c of n.children || []) {
            const r = find(c, id);
            if (r) return r;
          }
          return null;
        };
        const host = find(doc, "console") || find(doc, "work") || doc;
        if (Array.isArray(host.children)) {
          host.children.push({
            id: RUNTERM_ID,
            type: "row",
            size: { weight: 2 },
            gap: 6,
            children: addrs.map((addr) => ({
              id: `${RUNTERM_ID}-${String(addr).replace(/[^a-zA-Z0-9]/g, "_")}`,
              type: "block",
              size: { weight: 1 },
              min: 280,
              content: { terminal: addr },
            })),
          });
        }
      }
      const out = JSON.stringify(doc, null, 2);
      // Only write when the parsed content really changed (avoid churn per poll).
      if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(doc)) {
        await writeTextFile(path, out, text);
      }
    } catch {}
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
                  .child(initials)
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
                          .child(agentName)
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
            .border_color(t.bond_waiting ?? t.blocked)
            .gap(2)
            .font_family("JetBrains Mono")
            .child(
              div()
                .text_size(UI.text.tiny)
                .font_semibold()
                .text_color(t.bond_waiting ?? t.blocked)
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
      // Action: focus agent terminal
      .when(Boolean(row.pane), (el) =>
        el.child(
          h_flex()
            .justify_end()
            .pt(1)
            .child(
              div()
                .text_size(UI.text.tiny)
                .font_family("JetBrains Mono")
                .text_color(t.accent)
                .cursor_pointer()
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => this.focusAgent(row))
                .child("Sincronizar Terminal >")
            )
        )
      );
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
            .child(div().font_semibold().text_color(t.bond_waiting ?? t.blocked).flex_none().child("motivo:"))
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
