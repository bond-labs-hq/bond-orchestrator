import type { RunRepository } from '../db/run-repo.ts';
import type { TicketRepository } from '../db/ticket-repo.ts';
import type { Orchestrator } from './orchestrator.ts';
import { ACTIVE_TIMEOUT_STATES } from '../types.ts';

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private runRepo: RunRepository;
  private ticketRepo: TicketRepository;
  private orchestrator: Orchestrator | null = null;
  private intervalMs: number;
  private inFlightChecks = new Set<string>();

  constructor(
    runRepo: RunRepository,
    ticketRepo: TicketRepository,
    intervalMs: number = 1000
  ) {
    this.runRepo = runRepo;
    this.ticketRepo = ticketRepo;
    this.intervalMs = intervalMs;
  }

  setOrchestrator(orchestrator: Orchestrator): void {
    this.orchestrator = orchestrator;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.checkAllActiveRuns().catch(() => {
        // Log or handle periodic watchdog check error
      });
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkRun(runId: string): Promise<boolean> {
    if (this.inFlightChecks.has(runId)) {
      return false;
    }
    this.inFlightChecks.add(runId);

    try {
      const run = this.runRepo.get(runId);
      // H4: Check running, verifying, queued, blocked, waiting runs (P5: analyzing; P7: waiting)
      if (
        !run ||
        (run.state !== 'running' &&
          run.state !== 'analyzing' &&
          run.state !== 'verifying' &&
          run.state !== 'queued' &&
          run.state !== 'blocked' &&
          run.state !== 'waiting')
      ) {
        return false;
      }

      const ticket = this.ticketRepo.get(run.ticket_id);
      if (!ticket) return false;

      // 1. Budget check (Criterion 3)
      if (ticket.budget_usd > 0 && run.cost_usd > ticket.budget_usd) {
        await this.terminateViaOrchestrator(run.id, 'budget_exceeded');
        return true;
      }

      // 2. Queued timeout check (M-D, P3 criterion 4): timeout measured strictly from created_at.
      // timeout_minutes <= 0 means no timeout at all: a queued run is never terminated by
      // the watchdog; it stays queued until budget or an explicit action ends it.
      if (run.state === 'queued' && ticket.timeout_minutes > 0) {
        const queuedAt = new Date(run.created_at).getTime();
        const queuedElapsedMs = Date.now() - queuedAt;
        const maxQueuedMs = Math.min(ticket.timeout_minutes * 60 * 1000, 120_000);
        if (queuedElapsedMs > maxQueuedMs) {
          await this.terminateViaOrchestrator(run.id, 'timeout');
          return true;
        }
      }

      // 3. Execution timeout check (Criterion 4, P7)
      // Wall-clock timeout counts only time in running/verifying/analyzing (pause it in waiting, blocked and finished).
      // timeout_minutes <= 0 disables it entirely.
      if (
        run.started_at &&
        ticket.timeout_minutes > 0 &&
        ACTIVE_TIMEOUT_STATES.has(run.state)
      ) {
        const timeoutMs = ticket.timeout_minutes * 60 * 1000;
        const currentSegmentStart = run.last_active_at
          ? new Date(run.last_active_at).getTime()
          : new Date(run.started_at).getTime();
        const currentSegmentMs = Math.max(0, Date.now() - currentSegmentStart);
        const totalActiveMs = Number(run.active_ms || 0) + currentSegmentMs;
        if (totalActiveMs > timeoutMs) {
          await this.terminateViaOrchestrator(run.id, 'timeout');
          return true;
        }
      }

      return false;
    } finally {
      this.inFlightChecks.delete(runId);
    }
  }

  async checkAllActiveRuns(): Promise<void> {
    const activeRuns = this.runRepo.listActive();
    for (const run of activeRuns) {
      await this.checkRun(run.id);
    }
  }

  /**
   * N2: Delegate termination to orchestrator's shared terminateRun path,
   * ensuring keyfile erase (H2, D15), state machine checks, atomic updates and event deduplication.
   */
  private async terminateViaOrchestrator(
    runId: string,
    reason: 'budget_exceeded' | 'timeout'
  ): Promise<void> {
    if (this.orchestrator) {
      await this.orchestrator.terminateRun(runId, 'failed', reason);
    } else {
      // Fallback if standalone watchdog test without orchestrator
      const run = this.runRepo.get(runId);
      if (!run || run.state === 'failed' || run.state === 'pr_ready') return;
      this.runRepo.update(runId, {
        state: 'failed',
        failure_reason: reason,
        finished_at: new Date().toISOString(),
      });
      this.ticketRepo.updateStatus(run.ticket_id, 'failed');
    }
  }
}
