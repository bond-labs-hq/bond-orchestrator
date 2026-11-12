// bond-agents: model for the right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status.

export const POLL_MS = 3000;
export const SELECTED_RUN_KEY = "bond.selected_run";
export const REFRESH_KEY = "bond.refresh";

/** Icons and human labels for the states reported by bond team status. */
export const STATE_STYLES = {
  trabajando: { icon: "🔄", label: "Trabajando", tone: "working" },
  bloqueado: { icon: "⛔", label: "Bloqueado", tone: "blocked" },
  "sin commitear": { icon: "✏️", label: "Sin commitear", tone: "warn" },
  lista: { icon: "📦", label: "Lista", tone: "ok" },
  integrada: { icon: "✅", label: "Integrada", tone: "dim" },
  "sin commits": { icon: "—", label: "Sin commits", tone: "dim" },
};

export function stateInfo(state) {
  return STATE_STYLES[state] ?? { icon: "•", label: state || "Desconocido", tone: "dim" };
}

export function formatAhead(ahead) {
  if (typeof ahead !== "number" || ahead <= 0) return "-";
  return `+${ahead}`;
}

export function formatFiles(files) {
  if (!Array.isArray(files) || files.length === 0) return "-";
  return String(files.length);
}

export function repoDisplayName(row, ticket) {
  if (row.repo && row.repo !== ".") return row.repo;
  if (ticket?.title) return ticket.title;
  return "-";
}

/**
 * Builds the display list of run sections for the agents panel.
 * @param {Array} runs - List of runs from /runs
 * @param {Array} tickets - List of tickets from /tickets
 * @param {string|null} selectedRunId - Run ID selected in the board (shared)
 * @param {Record<string, Array>} teamStatusByRun - Map of runId -> team status rows
 */
export function buildAgentsSections(runs, tickets, selectedRunId, teamStatusByRun) {
  const ticketMap = new Map((tickets || []).map((t) => [t.id, t]));
  const runList = (runs || []).filter((r) => r.state !== "failed");

  return runList.map((run) => {
    const ticket = ticketMap.get(run.ticket_id) || null;
    const rows = teamStatusByRun[run.id] || [];
    const isSelected = run.id === selectedRunId;

    return {
      run,
      ticket,
      isSelected,
      title: ticket?.title || run.id,
      state: run.state,
      rows: rows.map((r) => ({
        ...r,
        agentName: r.agent?.name || r.agent?.kind || "agente",
        agentStatus: r.agent?.status || r.state,
        pane: r.agent?.pane,
        question: r.agent?.question,
        aheadLabel: formatAhead(r.ahead),
        filesLabel: formatFiles(r.files),
        repoLabel: repoDisplayName(r, ticket),
        style: stateInfo(r.state),
      })),
    };
  });
}
