// bond-agents: the bond layout's right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status within the container.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, shared } from "herdr";
import { api } from "./api.js";
import { UI, stateColor } from "./brand.js";
import { POLL_MS, SELECTED_RUN_KEY, SELECTED_TICKET_KEY, REFRESH_KEY, LIVE_STATES, buildAgentsSections } from "./model.js";

export default class BondAgents extends View {
  init(_props, cx) {
    this.runs = [];
    this.tickets = [];
    this.teamStatusByRun = {};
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

        // Fetch team status only for the selected run
        const statusMap = {};
        const targetRun = this.selectedRunId
          ? this.runs.find((r) => r.id === this.selectedRunId)
          : (this.selectedTicketId ? this.runs.find((r) => r.ticket_id === this.selectedTicketId) : null);

        if (targetRun) {
          try {
            const res = await api(`/runs/${targetRun.id}/team-status`);
            if (Array.isArray(res)) {
              statusMap[targetRun.id] = res;
            }
          } catch {
            // Graceful fallback if team status is unavailable
          }
        }

        this.teamStatusByRun = statusMap;
      } catch (e) {
        this.loadError = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  focusAgent(row) {
    if (row.pane) {
      try {
        run("pane.focus", { pane: row.pane });
      } catch {}
    }
  }

  agentRow(row, t) {
    const toneColor = t[row.style?.tone] ?? t.foreground ?? "#ffffff";
    const agentName = String(row.agentName ?? "agente");
    const repoLabel = String(row.repoLabel ?? "-");
    const icon = String(row.style?.icon ?? "•");
    const label = String(row.style?.label ?? "Desconocido");
    const ahead = String(row.aheadLabel ?? "-");
    const files = String(row.filesLabel ?? "-");

    return v_flex()
      .id(`agent-row-${agentName}-${repoLabel}`)
      .w_full()
      .p(6)
      .rounded(UI.radius)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .gap(4)
      .when(Boolean(row.pane), (el) =>
        el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => this.focusAgent(row))
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            div()
              .text_size(12)
              .font_semibold()
              .text_color(t.foreground)
              .child(agentName)
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(t.muted)
              .truncate()
              .child(`· ${repoLabel}`)
          )
          .child(div().flex_1())
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .text_size(11)
              .text_color(toneColor)
              .child(icon)
              .child(label)
          )
      )
      .child(
        h_flex()
          .items_center()
          .gap(10)
          .text_size(11)
          .text_color(t.dim)
          .child(div().child(`Commits: ${ahead}`))
          .child(div().child(`Ficheros: ${files}`))
          .when(Boolean(row.branch), (el) =>
            el.child(div().truncate().child(`Rama: ${String(row.branch)}`))
          )
      )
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
            .border_color(t.bond_blocked ?? t.blocked)
            .gap(2)
            .child(
              div()
                .text_size(10.5)
                .font_semibold()
                .text_color(t.bond_blocked ?? t.blocked)
                .child("Esperando respuesta:")
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.foreground)
                .child(qText)
            )
        );
      });
  }

  renderSection(s, t) {
    const isSelected = Boolean(s.isSelected);
    const color = stateColor(t, s.state) ?? t.foreground ?? "#ffffff";
    const title = String(s.title ?? s.run?.id ?? s.ticket?.id ?? "Run");
    const stateText = String(s.state ?? "");

    return v_flex()
      .id(`agents-section-${s.run?.id ?? s.ticket?.id ?? "run"}`)
      .w_full()
      .p(8)
      .rounded(UI.radius)
      .bg(t.chrome)
      .border_1()
      .border_color(isSelected ? (t.accent ?? t.working) : t.border)
      .gap(6)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .text_size(12)
              .font_semibold()
              .text_color(t.foreground)
              .truncate()
              .child(title)
          )
          .child(
            div()
              .px(6)
              .py(1)
              .rounded(UI.radius)
              .bg(t.raised)
              .text_size(10.5)
              .text_color(color)
              .child(stateText)
          )
      )
      .when(s.rows.length === 0, (el) =>
        el.child(
          div()
            .text_size(11)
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
      this.selectedTicketId
    );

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
          .child(
            div()
              .flex_1()
              .text_size(UI.text.title)
              .font_semibold()
              .child("Agentes")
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
      .when(Boolean(this.loadError), (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.blocked)
            .child(String(`API: ${this.loadError}`))
        )
      )
      .when(!hasSelected, (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child("Selecciona una tarjeta para ver el detalle")
        )
      )
      .when(hasSelected && sections.length === 0, (el) =>
        el.child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child("No hay agentes ni tareas en ejecución.")
        )
      )
      .children(sections.map((s) => this.renderSection(s, t)));
  }
}
