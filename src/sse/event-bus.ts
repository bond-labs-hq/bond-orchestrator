import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { EventRepository } from '../db/event-repo.ts';
import type { OrchestratorEvent } from '../types.ts';

export class EventBus {
  public eventRepo: EventRepository;
  private emitter = new EventEmitter();
  private subscribers = new Set<{ res: ServerResponse; runIdFilter?: string }>();

  constructor(eventRepo: EventRepository) {
    this.eventRepo = eventRepo;
    this.emitter.setMaxListeners(100);
  }

  publish(
    runId: string,
    ticketId: string,
    type: 'run.state_changed' | 'run.cost_updated' | 'agent.event',
    payload: Record<string, unknown>
  ): OrchestratorEvent {
    const saved = this.eventRepo.add(runId, ticketId, type, payload);
    const sseData = `id: ${saved.id}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;

    for (const sub of this.subscribers) {
      if (sub.runIdFilter && sub.runIdFilter !== runId) {
        continue;
      }
      try {
        sub.res.write(sseData);
      } catch {
        this.subscribers.delete(sub);
      }
    }

    this.emitter.emit(type, saved);
    return saved;
  }

  addSubscriber(res: ServerResponse, runIdFilter?: string): () => void {
    const sub = { res, runIdFilter };
    this.subscribers.add(sub);

    // Initial keep-alive comment
    res.write(': connected\n\n');

    const cleanup = () => {
      this.subscribers.delete(sub);
    };

    res.on('close', cleanup);
    res.on('finish', cleanup);
    return cleanup;
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }
}
