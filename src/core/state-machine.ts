import type { RunState } from '../types.ts';

export class InvalidStateTransitionError extends Error {
  public readonly fromState: RunState;
  public readonly toState: RunState;

  constructor(fromState: RunState, toState: RunState, message?: string) {
    super(message || `Invalid state transition from '${fromState}' to '${toState}'`);
    this.name = 'InvalidStateTransitionError';
    this.fromState = fromState;
    this.toState = toState;
  }
}

const VALID_TRANSITIONS: Record<RunState, ReadonlySet<RunState>> = {
  ready: new Set<RunState>(['queued', 'failed']),
  // P5: hub tickets go through `analyzing` (hub mounted, gaps checked) before `running`.
  queued: new Set<RunState>(['running', 'analyzing', 'failed']),
  analyzing: new Set<RunState>(['running', 'blocked', 'failed']),
  running: new Set<RunState>(['verifying', 'failed', 'blocked']),
  // P4: verifying -> running when a verification fails under the limit (the agent retries).
  verifying: new Set<RunState>(['pr_ready', 'failed', 'blocked', 'running']),
  // P5: «Aprobar arreglos» takes a `hub_incomplete` run back to `analyzing`.
  blocked: new Set<RunState>(['running', 'analyzing', 'failed']),
  pr_ready: new Set<RunState>([]),
  failed: new Set<RunState>([]),
};

export function canTransition(from: RunState, to: RunState): boolean {
  const allowed = VALID_TRANSITIONS[from];
  return allowed ? allowed.has(to) : false;
}

export function validateTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
}
