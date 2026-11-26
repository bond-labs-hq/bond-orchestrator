/**
 * LOOP P0 (issue #2): the options that let each agent kind work unattended in a run's
 * container, which is its sandbox (runs are `runner`, never root). One table for every launch:
 * single-repo runs (bare and `bond tui`), the hub leader gru, and «Relanzar con resumen». Before
 * this, the hub's gru got none, and a claude, codex, copilot or agy leader stopped at its first
 * permission prompt.
 */
import type { SupportedAgent } from '../types.ts';

export interface UnattendedFlags {
  /** Options right after the program name. */
  before: string[];
  /** The option that introduces the first message (agy and copilot: `-i`), or null. */
  promptFlag: string | null;
}

const FLAGS: Record<SupportedAgent, UnattendedFlags> = {
  pi: { before: [], promptFlag: null },
  claude: { before: ['--dangerously-skip-permissions'], promptFlag: null },
  // --dangerously-bypass-hook-trust: bond's agent-state hook would stop it at «Hooks need review».
  codex: { before: ['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'], promptFlag: null },
  agy: { before: ['--dangerously-skip-permissions'], promptFlag: '-i' },
  copilot: { before: ['--yolo'], promptFlag: '-i' },
};

export function unattendedFlags(kind: SupportedAgent): UnattendedFlags {
  return FLAGS[kind];
}

/**
 * The argv tail for a first message: `[-i] <prompt…>` for agy and copilot, the prompt alone
 * otherwise, and nothing without a prompt (a bare `-i` makes agy exit 2).
 */
export function promptArgs(kind: SupportedAgent, prompt: string[]): string[] {
  if (!prompt.length) return [];
  const flag = FLAGS[kind].promptFlag;
  return flag ? [flag, ...prompt] : [...prompt];
}
