import { RunRepository } from '../db/run-repo.ts';
import { TicketRepository } from '../db/ticket-repo.ts';
import { EventBus } from '../sse/event-bus.ts';
import { DockerClient } from '../runner/docker-client.ts';
import { validateTransition } from './state-machine.ts';

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private runRepo: RunRepository;
  private ticketRepo: TicketRepository;
  private eventBus: EventBus;
  private dockerClient: DockerClient;
  private intervalMs: number;

  constructor(
    runRepo: RunRepository,
    ticketRepo: TicketRepository,
    eventBus: EventBus,
    dockerClient: DockerClient,
    intervalMs: number = 1000
  ) {
    this.runRepo = runRepo;
    this.ticketRepo = ticketRepo;
    this.eventBus = eventBus;
    this.dockerClient = dockerClient;
    this.intervalMs = intervalMs;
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
    const run = this.runRepo.get(runId);
    // H4: Check running, verifying, queued and blocked runs
    if (!run || (run.state !== 'running' && run.state !== 'verifying' && run.state !== 'queued' && run.state !== 'blocked')) {
      return false;
    }

    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) return false;

    // 1. Budget check (Criterion 3)
    if (ticket.budget_usd > 0 && run.cost_usd > ticket.budget_usd) {
      await this.terminateRun(run.id, run.ticket_id, 'budget_exceeded', run.container_name);
      return true;
    }

    // 2. Timeout check (Criterion 4)
    if (run.started_at && ticket.timeout_minutes > 0) {
      const elapsedMs = Date.now() - new Date(run.started_at).getTime();
      const timeoutMs = ticket.timeout_minutes * 60 * 1000;
      if (elapsedMs > timeoutMs) {
        await this.terminateRun(run.id, run.ticket_id, 'timeout', run.container_name);
        return true;
      }
    }

    return false;
  }

  async checkAllActiveRuns(): Promise<void> {
    const activeRuns = this.runRepo.listActive();
    for (const run of activeRuns) {
      await this.checkRun(run.id);
    }
  }

  private async terminateRun(
    runId: string,
    ticketId: string,
    reason: 'budget_exceeded' | 'timeout',
    containerName?: string | null
  ): Promise<void> {
    const run = this.runRepo.get(runId);
    if (!run) return;

    try {
      validateTransition(run.state, 'failed');
    } catch {
      return;
    }

    const oldState = run.state;

    // M3, M4: Stop and remove container first before marking failed in DB
    const cName = containerName || `bond-app-${runId}`;
    const nName = `bond-net-${runId}`;
    try {
      await this.dockerClient.stopAndRemoveContainer(cName, nName);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such container') && !msg.includes('not found')) {
        throw err;
      }
    }

    this.runRepo.update(runId, {
      state: 'failed',
      failure_reason: reason,
      finished_at: new Date().toISOString(),
    });
    this.ticketRepo.updateStatus(ticketId, 'failed');

    this.eventBus.publish(runId, ticketId, 'run.state_changed', {
      run_id: runId,
      ticket_id: ticketId,
      old_state: oldState,
      new_state: 'failed',
      reason,
      timestamp: Date.now(),
    });
  }
}
