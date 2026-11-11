export const RUN_STATES = [
  'ready',
  'queued',
  'running',
  'verifying',
  'pr_ready',
  'failed',
  'blocked',
] as const;

export type RunState = (typeof RUN_STATES)[number];

export type FailureReason =
  | 'budget_exceeded'
  | 'timeout'
  | 'cancelled'
  | 'container_error'
  | 'verification_failed'
  | 'orphaned_on_restart'
  | 'agent_exited'
  | 'no_changes'
  | 'delivery_failed';

export const SUPPORTED_AGENTS = ['pi', 'claude', 'codex', 'opencode', 'copilot', 'crush', 'agy'] as const;
export type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];

export function isValidAgent(agent: string): agent is SupportedAgent {
  return (SUPPORTED_AGENTS as readonly string[]).includes(agent);
}

export function validateBranchName(name: string): boolean {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.startsWith('-') || trimmed.endsWith('/') || trimmed.includes('..')) return false;
  return /^[a-zA-Z0-9_./-]+$/.test(trimmed);
}

export interface Ticket {
  id: string;
  title: string;
  description?: string;
  repo_url: string;
  base_branch: string;
  target_branch: string;
  budget_usd: number;
  timeout_minutes: number;
  agent: string;
  model?: string;
  prompt?: string;
  /** P4: shell commands run in the clone (as `runner`) before the push; all must pass. */
  verify_commands: string[];
  status: RunState;
  created_at: string;
  updated_at: string;
}

export interface CreateTicketInput {
  id?: string;
  title: string;
  description?: string;
  repo_url: string;
  base_branch?: string;
  target_branch?: string;
  budget_usd?: number;
  timeout_minutes?: number;
  agent?: string;
  model?: string;
  prompt?: string;
  verify_commands?: string[];
}

export function validateVerifyCommands(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((c) => typeof c === 'string' && c.trim().length > 0 && c.length <= 2000)
  );
}

export function validateGitHubUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  return /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\.git)?$/.test(url.trim());
}

export interface Run {
  id: string;
  ticket_id: string;
  state: RunState;
  failure_reason?: FailureReason | string | null;
  container_id?: string | null;
  container_name?: string | null;
  /** P3 (D19): the run's hc machine (`bond-<runId>`) and its agent terminal (`<machine>/t1`). */
  hc_machine?: string | null;
  hc_terminal?: string | null;
  cost_usd: number;
  cleanup_pending?: boolean;
  /** P4: consecutive verification failures; at the limit the run goes to `blocked`. */
  verify_failures?: number;
  /** P4: the pull request opened for the run's branch. */
  pr_url?: string | null;
  pr_number?: number | null;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
  updated_at: string;
}


export interface RunStateChangedPayload {
  run_id: string;
  ticket_id: string;
  old_state: RunState;
  new_state: RunState;
  reason?: string | null;
  timestamp: number;
}

export interface RunCostUpdatedPayload {
  run_id: string;
  ticket_id: string;
  cost_usd: number;
  timestamp: number;
}

export interface AgentEventPayload {
  run_id: string;
  ticket_id: string;
  event: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface OrchestratorEvent {
  id?: number;
  run_id: string;
  ticket_id: string;
  type: 'run.state_changed' | 'run.cost_updated' | 'agent.event' | 'run.pr_opened';
  payload: RunStateChangedPayload | RunCostUpdatedPayload | AgentEventPayload | Record<string, unknown>;
  created_at: string;
}

export interface AgentCredential {
  agent: string;
  provider?: string;
  config_json: string;
  updated_at: string;
}

export interface AgentCredentialSummary {
  agent: string;
  provider?: string;
  configured: boolean;
  updated_at?: string;
}

/** D20: what the API says about the stored GitHub credential (never the token). */
export interface GitHubCredentialSummary {
  configured: boolean;
  login?: string;
  updated_at?: string;
}

/** gh / GitHub tokens: gho_…, ghp_…, github_pat_… — one word, no whitespace. */
export function validateGitHubToken(token: unknown): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_]{20,255}$/.test(token);
}

/** A GitHub login: 1-39 letters, digits or single hyphens. */
export function validateGitHubLogin(login: unknown): login is string {
  return typeof login === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login);
}
