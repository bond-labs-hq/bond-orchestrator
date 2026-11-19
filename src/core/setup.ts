import {
  SETUP_AGENTS,
  type AgentCredentialSummary,
  type GitHubCredentialSummary,
  type RunnerImageInfo,
  type SetupState,
} from '../types.ts';

/**
 * W-P1 (wizard): the aggregate the orchestrator serves at GET/PUT /api/v1/setup.
 * Pure functions here so the calculation of `complete` is unit-testable without HTTP
 * or docker; the orchestrator gathers the inputs and calls buildSetupState.
 */

/**
 * Parse the /opt/runner-agents manifest written by runner/setup.sh: comment lines
 * start with '#'; one agent per line as `agent=<name> version=<v> config_sha256=<h|none>
 * credentials=<yes|no>`. Returns the agent names in manifest order.
 */
export function parseRunnerManifest(manifest: string): string[] {
  const agents: string[] = [];
  for (const line of manifest.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^agent=([A-Za-z0-9_.-]+)(\s|$)/);
    if (match) agents.push(match[1]);
  }
  return agents;
}

export interface SetupStateInputs {
  setup_done: boolean;
  agents_selected: string[];
  /** Credential summaries (any agents); the aggregate keeps the SETUP_AGENTS ones. */
  credentials: AgentCredentialSummary[];
  github: GitHubCredentialSummary;
  image: RunnerImageInfo;
}

/**
 * `complete` answers «can a run actually start here?»: a GitHub credential, at least one
 * agent with a stored credential, and the runner image present. setup_done is an explicit
 * flag only (the wizard's «Finalizar»), never part of the calculation.
 */
export function buildSetupState(inputs: SetupStateInputs): SetupState {
  const configuredByAgent = new Map(inputs.credentials.map((c) => [c.agent, c.configured]));
  const agents = SETUP_AGENTS.map((agent) => ({
    agent,
    configured: configuredByAgent.get(agent) ?? false,
  }));
  const anyAgentConfigured = agents.some((a) => a.configured);
  const githubConfigured = inputs.github.configured;

  return {
    complete: githubConfigured && anyAgentConfigured && inputs.image.present,
    setup_done: inputs.setup_done,
    agents_selected: inputs.agents_selected,
    agents,
    github: {
      configured: githubConfigured,
      ...(inputs.github.login !== undefined ? { login: inputs.github.login } : {}),
    },
    image: inputs.image,
  };
}
