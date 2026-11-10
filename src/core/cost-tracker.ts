import { EventBus } from '../sse/event-bus.ts';
import { RunRepository } from '../db/run-repo.ts';

/**
 * P-D9 architectural status:
 * The cost source remains an open proposal (P-D9).
 * When running with subscription logins (D7), providers do not bill per token in USD,
 * so budget_usd is only meaningful for pay-per-token API providers (or simulated runs).
 * Time and iteration bounds (timeout_minutes, max_iterations) remain universally enforced.
 * Once P-D9 is decided, this tracker can adapt to either `bond budget` CLI event parsing
 * or provider token counters.
 */
export class CostTracker {
  private runRepo: RunRepository;
  private eventBus: EventBus;

  constructor(runRepo: RunRepository, eventBus: EventBus) {
    this.runRepo = runRepo;
    this.eventBus = eventBus;
  }

  recordCost(runId: string, costUsd: number): void {
    const run = this.runRepo.get(runId);
    if (!run) return;

    this.runRepo.update(runId, { cost_usd: costUsd });
    this.eventBus.publish(runId, run.ticket_id, 'run.cost_updated', {
      run_id: runId,
      ticket_id: run.ticket_id,
      cost_usd: costUsd,
      timestamp: Date.now(),
    });
  }

  getCost(runId: string): number {
    const run = this.runRepo.get(runId);
    return run ? run.cost_usd : 0;
  }
}
