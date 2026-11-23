// bond-agents: model for the right-hand Agents panel (P7 Ampliación / criterion 8).
// Shows per run what the live table showed: agents, repo, state, commits, files,
// fetched from GET /api/v1/runs/:id/team-status.

export const POLL_MS = 3000;
export const SELECTED_RUN_KEY = "bond.selected_run";
export const SELECTED_TICKET_KEY = "bond.selected_ticket";
export const REFRESH_KEY = "bond.refresh";

export const LIVE_STATES = ["running", "waiting", "verifying", "blocked", "finished", "pr_ready"];

/** Icons and human labels for the states reported by bond team status. */
export const STATE_STYLES = {
  trabajando: { icon: "🔄", label: "Trabajando", tone: "working" },
  bloqueado: { icon: "⛔", label: "Bloqueado", tone: "blocked" },
  "sin commitear": { icon: "✏️", label: "Sin commitear", tone: "warn" },
  lista: { icon: "📦", label: "Lista", tone: "ok" },
  integrada: { icon: "✅", label: "Integrada", tone: "dim" },
  "sin commits": { icon: "—", label: "Sin commits", tone: "dim" },
  "en espera": { icon: "⏳", label: "En espera", tone: "blocked" },
  waiting: { icon: "⏳", label: "En espera", tone: "blocked" },
  "idle-waiting": { icon: "⏳", label: "En espera", tone: "blocked" },
  working: { icon: "🔄", label: "Trabajando", tone: "working" },
  blocked: { icon: "⛔", label: "Bloqueado", tone: "blocked" },
  arrancando: { icon: "🚀", label: "Arrancando", tone: "working" },
  live: { icon: "⚡", label: "Live", tone: "working" },
  idle: { icon: "💤", label: "Idle", tone: "dim" },
  "sin estado": { icon: "•", label: "Sin estado", tone: "dim" },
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
  if (row?.agent?.name === "hub leader" || row?.path === "/workspace/hub" || row?.repo === "orquestador") {
    return row?.repo || "orquestador";
  }
  if (row?.repo && row.repo !== ".") return String(row.repo);
  if (ticket?.title) return String(ticket.title);
  return "-";
}

/**
 * Builds the display list of run sections for the agents panel.
 * Shows ONLY the selected card's run/ticket; when none is selected, returns empty array
 * (so the panel can prompt the user to select a card).
 * @param {Array} runs - List of runs from /runs
 * @param {Array} tickets - List of tickets from /tickets
 * @param {string|null} selectedRunId - Run ID selected in the board (shared)
 * @param {Record<string, Array>} teamStatusByRun - Map of runId -> team status rows
 * @param {string|null} [selectedTicketId] - Ticket ID selected in the board (shared)
 * @param {Record<string, Array>} [terminalsByRun] - Map of runId -> live terminals from /runs/:id/terminals (P4)
 */
export function buildAgentsSections(runs, tickets, selectedRunId, teamStatusByRun, selectedTicketId, terminalsByRun) {
  if (!selectedRunId && !selectedTicketId) {
    return [];
  }

  const ticketMap = new Map((tickets || []).map((t) => [t.id, t]));

  let targetRun = null;
  if (selectedRunId) {
    targetRun = (runs || []).find((r) => r.id === selectedRunId) || null;
  }
  if (!targetRun && selectedTicketId) {
    targetRun = (runs || []).find((r) => r.ticket_id === selectedTicketId) || null;
  }

  if (targetRun) {
    const ticket = ticketMap.get(targetRun.ticket_id) || null;
    let rows = teamStatusByRun?.[targetRun.id] ? [...teamStatusByRun[targetRun.id]] : [];

    // Fallback if rows is empty (e.g. while API request is in flight)
    if (rows.length === 0) {
      let state = "sin estado";
      let status = "sin estado";
      let question = undefined;
      if (targetRun.state === "queued" || targetRun.state === "ready") {
        state = "arrancando";
        status = "arrancando";
      } else if (targetRun.state === "waiting") {
        state = "en espera";
        status = "en espera";
        question = targetRun.failure_reason || undefined;
      } else if (targetRun.state === "running") {
        state = "arrancando";
        status = "arrancando";
      } else if (targetRun.state === "finished") {
        state = "lista";
        status = "finished";
      } else if (targetRun.state === "failed") {
        state = "bloqueado";
        status = "failed";
      }
      rows = [{
        branch: ticket?.target_branch || "",
        path: ticket?.mode === "hub" ? "/workspace/hub" : "/workspace/repo",
        repo: "orquestador",
        state,
        ahead: 0,
        files: [],
        dirty: 0,
        integrated: false,
        agent: {
          name: ticket?.mode === "hub" ? "hub leader" : (ticket?.agent || "pi"),
          kind: ticket?.agent || "pi",
          status,
          question,
          pane: targetRun.hc_terminal || (targetRun.hc_machine ? `${targetRun.hc_machine}/t1` : null),
        },
      }];
    }

    // P4: Merge delegate terminals reported by GET /runs/:id/terminals
    const runTerminals = terminalsByRun?.[targetRun.id];
    if (Array.isArray(runTerminals) && runTerminals.length > 0) {
      const knownPanes = new Set(
        rows.map((r) => r?.agent?.pane || r?.pane).filter(Boolean)
      );
      if (targetRun.hc_terminal) knownPanes.add(targetRun.hc_terminal);
      if (targetRun.hc_machine) knownPanes.add(`${targetRun.hc_machine}/t1`);

      const liveTerminals = runTerminals.filter((t) => {
        if (t.exit_code !== null && t.exit_code !== undefined) return false;
        if (t.state && t.state !== "live") return false;
        return true;
      });

      for (const term of liveTerminals) {
        const addr = term.address;
        const isLeader = addr?.endsWith('/t1') || term.name === 'agent' || term.name === 'hub leader';
        if (isLeader) {
          if (rows[0]) {
            rows[0].agent = rows[0].agent || {};
            if (!rows[0].agent.pane || rows[0].agent.pane.endsWith('/t1')) {
              rows[0].agent.pane = addr;
            }
            if (term.status && (!rows[0].agent.status || rows[0].agent.status === 'sin estado')) {
              rows[0].agent.status = term.status;
            }
          }
          knownPanes.add(addr);
          continue;
        }

        if (knownPanes.has(addr)) {
          continue;
        }

        const agentName = term.agent || term.name || "delegado";
        const where = term.where || term.cwd || "/workspace/repo";
        const status = term.status || term.state || "working";
        rows.push({
          branch: ticket?.target_branch || "",
          path: where,
          where,
          repo: where,
          state: typeof status === "string" ? status : (status?.state || "trabajando"),
          ahead: 0,
          files: [],
          dirty: 0,
          integrated: false,
          isDelegate: true,
          agent: {
            name: agentName,
            kind: agentName,
            status,
            pane: addr,
          },
        });
        knownPanes.add(addr);
      }
    }

    return [{
      run: targetRun,
      ticket,
      isSelected: true,
      title: ticket?.title || targetRun.id,
      state: targetRun.state,
      rows: rows.map((r) => {
        const agent = r?.agent || {};
        const stateKey = agent.status === "idle-waiting" || agent.status === "en espera" || r?.state === "en espera"
          ? "en espera"
          : (r?.state || agent.status || "desconocido");
        const agentStatus = agent.status === "idle-waiting" ? "en espera" : (agent.status || r?.state || "desconocido");
        return {
          ...r,
          agentName: agent.name || agent.kind || "agente",
          agentStatus,
          pane: agent.pane ?? r.pane ?? null,
          question: agent.question ?? null,
          aheadLabel: formatAhead(r?.ahead),
          filesLabel: formatFiles(r?.files),
          repoLabel: r.isDelegate ? (r.where || r.path || "delegado") : repoDisplayName(r, ticket),
          where: r.where || r.path || null,
          style: stateInfo(typeof stateKey === "string" ? stateKey : stateKey?.state),
        };
      }),
    }];
  }

  if (selectedTicketId) {
    const ticket = ticketMap.get(selectedTicketId) || null;
    if (ticket) {
      return [{
        run: null,
        ticket,
        isSelected: true,
        title: ticket.title || ticket.id,
        state: ticket.status || "ready",
        rows: [],
      }];
    }
  }

  return [];
}
