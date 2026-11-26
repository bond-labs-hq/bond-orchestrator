/**
 * LOOP P0 (issue #2): one definition of «this agent waits for someone» and «this is the run's
 * leader», shared by the waiting check, the team status and the nudge. These predicates were
 * written out again in each of them, for hc terminals and for herdr agents.
 */

/** Terminal or agent names that mean the run's leader. */
const LEADER_NAMES = new Set(['gru', 'hub leader', 'hub-leader', 'leader', 'orquestador']);

const atHubRoot = (cwd?: string) => cwd?.replace(/\/+$/, '') === '/workspace/hub';

/** An hc terminal (hc engine): waiting when blocked, or idle/done after at least one turn. */
export function isTerminalWaiting(t: { status?: string | null; turn?: number }): boolean {
  if (t.status === 'blocked' || t.status === 'waiting') return true;
  return (t.status === 'idle' || t.status === 'done') && (t.turn ?? 0) > 0;
}

/** A herdr agent (herdr engine): waiting when blocked, asking a question, or idle/done after one completion. */
export function isHerdrAgentWaiting(a: { agent_status?: string; completion_seq?: number | string; question?: unknown }): boolean {
  if (a.agent_status === 'blocked' || a.agent_status === 'waiting') return true;
  if (a.question) return true;
  const seq = typeof a.completion_seq === 'number' ? a.completion_seq : Number(a.completion_seq || 0);
  return (a.agent_status === 'idle' || a.agent_status === 'done') && seq > 0;
}

/** The leader among hc terminals: by name, at the hub root, or the run's first terminal. */
export function isLeaderTerminal(t: { name?: string; cwd?: string; address?: string }): boolean {
  if (t.name && LEADER_NAMES.has(t.name)) return true;
  if (atHubRoot(t.cwd)) return true;
  return Boolean(t.address?.endsWith('/t1'));
}

/** The leader among herdr agents: by name, at the hub root, or the first pane under a generic name. */
export function isLeaderHerdrAgent(a: { name?: string; cwd?: string; pane_id?: string }): boolean {
  if (a.name && LEADER_NAMES.has(a.name)) return true;
  if (atHubRoot(a.cwd)) return true;
  return a.pane_id === 'w1:p1' && (!a.name || a.name === 'pi' || a.name === 'agent' || a.name === 'gru');
}
