// bond-pane: pure helpers of the pane header (testable without herdr-app).

/** An agent of a run: a terminal on another machine (`machine/tN`) running an agent,
 *  or the run's orchestrator (`/t1`). */
export function isRunAgent(terminal, program) {
  const addr = String(terminal ?? "");
  if (!addr.includes("/")) return false;
  return Boolean(program?.agent) || /\/t1$/.test(addr);
}

/** «agy · tester-1»: the agent's name, plus its terminal's when it says something more. */
export function paneTitle(name, termName) {
  const n = String(name ?? "").trim() || "shell";
  const t = String(termName ?? "").trim();
  if (!t || t === n || /^t\d+$/.test(t) || t === "agent") return n;
  return `${n} · ${t}`;
}
