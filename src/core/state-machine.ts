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
  // P7: registration with invalid/inaccessible issue url leaves run in blocked/waiting.
  queued: new Set<RunState>(['running', 'analyzing', 'blocked', 'waiting', 'failed']),
  analyzing: new Set<RunState>(['running', 'blocked', 'waiting', 'failed']),
  // P7: when agent finishes, run goes to finished; when agent blocked/waiting, goes to blocked/waiting.
  running: new Set<RunState>(['verifying', 'finished', 'failed', 'blocked', 'waiting']),
  // P4/P7: verifying -> finished/pr_ready on delivery; -> running on verify fail under limit; -> blocked on limit.
  verifying: new Set<RunState>(['finished', 'pr_ready', 'failed', 'blocked', 'waiting', 'running']),
  // P5: «Aprobar arreglos» takes a `hub_incomplete` run back to `analyzing`.
  blocked: new Set<RunState>(['running', 'analyzing', 'failed', 'queued']),
  // P7: waiting run goes to running when answered, or finished when user clicks «Terminado».
  waiting: new Set<RunState>(['running', 'analyzing', 'failed', 'queued', 'finished']),
  // P7: in finished, user asks agent to run bond-app pr, which transitions to verifying.
  finished: new Set<RunState>(['verifying']),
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
