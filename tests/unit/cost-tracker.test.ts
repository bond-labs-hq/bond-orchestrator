import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { CostTracker } from '../../src/core/cost-tracker.ts';

describe('Cost Tracker (Criterion 7 & P-D9)', () => {
  let db: DatabaseSync;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let eventRepo: EventRepository;
  let eventBus: EventBus;
  let costTracker: CostTracker;

  beforeEach(() => {
    db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    eventBus = new EventBus(eventRepo);
    costTracker = new CostTracker(runRepo, eventBus);
  });

  it('updates cost and emits run.cost_updated event (Criterion 7)', () => {
    const ticket = ticketRepo.create({
      id: 'ticket-cost',
      title: 'Cost test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run = runRepo.create(ticket.id, 'run-cost');
    assert.strictEqual(costTracker.getCost(run.id), 0);

    costTracker.recordCost(run.id, 0.42);

    assert.strictEqual(costTracker.getCost(run.id), 0.42);
    assert.strictEqual(runRepo.get(run.id)?.cost_usd, 0.42);

    const events = eventRepo.list({ runId: run.id });
    const costEvent = events.find((e) => e.type === 'run.cost_updated');
    assert.ok(costEvent);
    const payload = costEvent.payload as { cost_usd: number; run_id: string; ticket_id: string };
    assert.strictEqual(payload.cost_usd, 0.42);
    assert.strictEqual(payload.run_id, run.id);
    assert.strictEqual(payload.ticket_id, ticket.id);
  });
});
