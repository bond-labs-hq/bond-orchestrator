// bond-board: the board's data model. Pure JavaScript with no herdr or gpui imports, so
// Node tests can import it (tests/ui). The view (main.js) only draws what this returns.

/** Board columns, in order: label and the ticket statuses each one shows. */
export const COLUMNS = [
  { id: "ready", label: "Ready", states: ["ready"] },
  { id: "running", label: "Running", states: ["queued", "analyzing", "running"] },
  { id: "verifying", label: "Verifying", states: ["verifying"] },
  { id: "pr_ready", label: "PR Ready", states: ["pr_ready"] },
  { id: "blocked", label: "Blocked", states: ["blocked"] },
  { id: "failed", label: "Failed", states: ["failed"] },
];

/** Run states that hold a container (and an hc session once running). */
export const ACTIVE_STATES = ["queued", "analyzing", "running", "verifying", "blocked"];

/** How often the board polls the API (P3 criterion 2: at most 5 s). */
export const POLL_MS = 3000;

/** `https://github.com/org/repo(.git)` -> `org/repo`. */
export function shortRepo(url) {
  const m = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(String(url ?? ""));
  return m ? m[1] : String(url ?? "");
}

/**
 * P5: where a ticket works, for the card: its hub (existing, or one the run creates from
 * its repos) and the session's repos (from the run's analysis once there is one).
 */
export function hubInfo(ticket, run) {
  const analysis = run?.hub_analysis ?? null;
  const hubMode = Boolean(ticket?.hub_url) || (ticket?.repos ?? []).length >= 2 || ticket?.mode === "hub";
  if (!hubMode) return null;
  const repos = analysis?.repos?.length
    ? analysis.repos.map((r) => r.name)
    : (ticket.repos ?? []).map((r) => shortRepo(r.url).split("/").pop());
  return {
    label: ticket.hub_url ? `hub ${shortRepo(ticket.hub_url)}` : "hub nuevo",
    repos,
  };
}

/** P5: the hub analysis for the card: status, gaps (with their fix) and notes. */
export function analysisInfo(run) {
  const a = run?.hub_analysis;
  if (!a || !Array.isArray(a.gaps)) return null;
  return {
    status: a.status,
    gaps: a.gaps.map((g) => ({ id: g.id, message: g.message, fixable: Boolean(g.fix) })),
    fixable: a.gaps.filter((g) => g.fix).length,
    warnings: Array.isArray(a.warnings) ? a.warnings : [],
    summary: a.agent_summary ?? null,
  };
}

/**
 * P5: each repo of a hub run (and the hub) with its delivery: status and PR. Before the
 * delivery, the repos of the analysis as pending.
 */
export function repoDeliveries(run) {
  const states = run?.repo_states ?? null;
  const label = { pending: "pendiente", pushed: "rama subida, sin PR", pr_opened: "PR abierto", no_changes: "sin cambios", failed: "falló" };
  if (states && typeof states === "object") {
    return Object.entries(states).map(([key, st]) => ({
      name: st.hub ? "hub" : key,
      status: st.status,
      statusText: label[st.status] ?? st.status,
      prUrl: st.pr_url ?? null,
      prNumber: st.pr_number ?? null,
      error: st.error ?? null,
    }));
  }
  return [];
}

/** "1 h 02 min", "4 min 05 s", "12 s" from milliseconds. */
export function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (h > 0) return `${h} h ${pad(m)} min`;
  if (m > 0) return `${m} min ${pad(sec)} s`;
  return `${sec} s`;
}

/** The newest run of each ticket (runs come newest first from the API, but don't rely on it). */
export function latestRuns(runs) {
  const byTicket = new Map();
  for (const r of runs ?? []) {
    const prev = byTicket.get(r.ticket_id);
    if (!prev || String(r.created_at) > String(prev.created_at)) byTicket.set(r.ticket_id, r);
  }
  return byTicket;
}

/**
 * One card per ticket, with what the card shows and which actions it offers.
 * `agentStatus`: terminal address -> { state, status } from `hc get` (may be empty).
 * Launching is only ever an action the person clicks (D4): nothing here starts a run.
 */
export function buildCards(tickets, runs, agentStatus = {}, now = Date.now()) {
  const latest = latestRuns(runs);
  return (tickets ?? []).map((t) => {
    const run = latest.get(t.id) ?? null;
    const active = Boolean(run && ACTIVE_STATES.includes(run.state));
    const status = active ? run.state : t.status;
    const startedAt = run?.started_at ? Date.parse(run.started_at) : null;
    const endedAt = run?.finished_at ? Date.parse(run.finished_at) : now;
    const terminal = active && run.hc_terminal ? run.hc_terminal : null;
    const hcInfo = terminal ? agentStatus[terminal] ?? null : null;
    const hub = hubInfo(t, run);
    const analysis = analysisInfo(run);
    const hubBlocked = Boolean(run && run.state === "blocked" && run.failure_reason === "hub_incomplete");
    return {
      id: t.id,
      title: t.title,
      repo: hub ? `${hub.label} · ${hub.repos.length} repos` : shortRepo(t.repo_url),
      hub,
      analysis,
      deliveries: repoDeliveries(run),
      branch: t.target_branch || `feat/${t.id}`,
      agent: t.agent || "pi",
      status,
      run,
      runState: run?.state ?? null,
      failureReason: run?.failure_reason ?? null,
      elapsed: startedAt ? formatDuration(endedAt - startedAt) : null,
      costUsd: run ? Number(run.cost_usd || 0) : 0,
      budgetUsd: Number(t.budget_usd || 0),
      timeoutMinutes: Number(t.timeout_minutes || 0),
      terminal,
      agentState: agentStateLabel(run, hcInfo),
      canLaunch: !active,
      canCancel: active,
      canOpen: Boolean(terminal) && run.state !== "queued",
      // P4: delivery, blocked runs and the PR.
      verifyFailures: Number(run?.verify_failures || 0),
      // P5: a hub run delivers repo by repo; «Desbloquear» on an incomplete hub sends
      // instructions to the hub agent and analyses again (review M-2).
      canDeliver: Boolean(run && run.state === "running"),
      canNudge: Boolean(run && run.state === "blocked"),
      hubBlocked,
      canApprove: hubBlocked && Boolean(analysis && analysis.fixable > 0),
      prUrl: run?.pr_url ?? null,
      prNumber: run?.pr_number ?? null,
    };
  });
}

/** hc's agent status: `{app, state}` (hc 0.1.20) or a bare string (older cores). */
export function statusText(status) {
  if (typeof status === "string") return status || null;
  if (status && typeof status === "object" && typeof status.state === "string") return status.state || null;
  return null;
}

/** What each hc agent status means on the card (P4 criterion 7). */
const AGENT_STATUS = {
  working: "trabajando",
  blocked: "bloqueado (espera respuesta)",
  idle: "en espera",
  done: "en espera (terminó su turno)",
  error: "error",
};

/**
 * The agent's state for the card: hc's report for the agent in the terminal (working,
 * blocked, idle, done, error), else whether its program is alive, else the run state from
 * the API (the plan's fallback when the status does not reach the app).
 */
export function agentStateLabel(run, hcInfo) {
  if (!run) return "sin run";
  const status = statusText(hcInfo?.status);
  if (status) return `agente: ${AGENT_STATUS[status] ?? status}`;
  if (hcInfo?.state === "finished") return "agente: terminó";
  if (hcInfo?.state === "live") return "agente: vivo (sin estado)";
  if (run.state === "queued") return "arrancando…";
  if (run.state === "analyzing") return "analizando el hub…";
  return `run: ${run.state}`;
}

/** Cards grouped into the board columns. */
export function groupByColumn(cards) {
  return COLUMNS.map((c) => ({ ...c, cards: cards.filter((card) => c.states.includes(card.status)) }));
}

/**
 * Load the board: tickets, runs and, for active runs, the agent status from hc.
 * `api(path, opts)` and `hcGet(address)` are injected so tests can count calls: a refresh
 * only ever reads (GET), it never starts or cancels anything (D4, criterion 1).
 */
export async function loadBoard(api, hcGet) {
  const [tickets, runs] = await Promise.all([api("/tickets"), api("/runs")]);
  const agentStatus = {};
  const terminals = [...latestRuns(runs).values()]
    .filter((r) => ACTIVE_STATES.includes(r.state) && r.hc_terminal)
    .map((r) => r.hc_terminal);
  await Promise.all(terminals.map(async (address) => {
    try {
      agentStatus[address] = await hcGet(address);
    } catch {
      // No status from hc: the card falls back to the API's run state.
    }
  }));
  return { tickets: tickets ?? [], runs: runs ?? [], agentStatus };
}

/**
 * Launch a ticket after the person confirmed it: reuse its run if it is still `ready`,
 * otherwise create one, then start it with the GitHub token (D5, D8).
 */
export async function launchTicket(api, ticketId, runs, githubToken) {
  const existing = latestRuns(runs).get(ticketId);
  const run = existing && existing.state === "ready"
    ? existing
    : await api("/runs", { method: "POST", body: { ticket_id: ticketId } });
  const body = githubToken ? { github_token: githubToken } : {};
  return api(`/runs/${encodeURIComponent(run.id)}/start`, { method: "POST", body });
}

/** Cancel an active run. */
export async function cancelRun(api, runId) {
  return api(`/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", body: {} });
}

/** P4: verify, commit, push the ticket branch and open its PR (the API answers at once). */
export async function deliverRun(api, runId) {
  return api(`/runs/${encodeURIComponent(runId)}/deliver`, { method: "POST", body: {} });
}

/** P4 criterion 4: a person's message to a blocked run's agent; the run goes back to running. */
export async function nudgeRun(api, runId, message) {
  const text = String(message ?? "").trim();
  if (!text) throw new Error("Escribe qué le dices al agente");
  return api(`/runs/${encodeURIComponent(runId)}/nudge`, { method: "POST", body: { message: text } });
}

/** P5 «Aprobar arreglos»: apply the analysis' fixes in the hub and analyse again. */
export async function approveHubFixes(api, runId) {
  return api(`/runs/${encodeURIComponent(runId)}/hub/approve`, { method: "POST", body: {} });
}

/** "Estimated cost" shown before launching: the run's budget cap and timeout. */
export function launchSummary(ticket) {
  const budget = Number(ticket?.budget_usd || 0).toFixed(2);
  return `Coste estimado: hasta $${budget} USD (tope del run) · timeout ${ticket?.timeout_minutes ?? "?"} min · agente ${ticket?.agent ?? "pi"}`;
}
