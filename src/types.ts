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
  | 'orphaned_on_restart';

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
  ssh_port?: number | null;
  private_key_path?: string | null;
  cost_usd: number;
  cleanup_pending?: boolean;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SSHConnectionInfo {
  host: string;
  port: number;
  user: string;
  private_key_path: string;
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
  type: 'run.state_changed' | 'run.cost_updated' | 'agent.event';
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

export interface EphemeralSSHKey {
  privateKey: string;
  publicKey: string;
}
