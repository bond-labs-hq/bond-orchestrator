import { TicketRepository } from '../db/ticket-repo.ts';
import { RunRepository } from '../db/run-repo.ts';
import { SettingsRepository } from '../db/settings-repo.ts';
import { EventBus } from '../sse/event-bus.ts';
import { DockerClient } from '../runner/docker-client.ts';
import { Watchdog } from './watchdog.ts';
import { CostTracker } from './cost-tracker.ts';
import { generateEphemeralSSHKey } from '../runner/ssh-keys.ts';
import { validateTransition } from './state-machine.ts';
import type { Run, Ticket, RunState, FailureReason } from '../types.ts';
import type { AppConfig } from '../config.ts';

export interface StartRunOptions {
  githubToken?: string;
}

export class Orchestrator {
  public ticketRepo: TicketRepository;
  public runRepo: RunRepository;
  public settingsRepo: SettingsRepository;
  public eventBus: EventBus;
  public dockerClient: DockerClient;
  public config: AppConfig;
  public watchdog: Watchdog;
  public costTracker: CostTracker;

  constructor(
    ticketRepo: TicketRepository,
    runRepo: RunRepository,
    settingsRepo: SettingsRepository,
    eventBus: EventBus,
    dockerClient: DockerClient,
    config: AppConfig
  ) {
    this.ticketRepo = ticketRepo;
    this.runRepo = runRepo;
    this.settingsRepo = settingsRepo;
    this.eventBus = eventBus;
    this.dockerClient = dockerClient;
    this.config = config;
    this.watchdog = new Watchdog(runRepo, ticketRepo, eventBus, dockerClient, config.watchdogIntervalMs);
    this.costTracker = new CostTracker(runRepo, eventBus);
  }

  async start(): Promise<void> {
    await this.reconcile();
    this.watchdog.start();
  }

  async stop(): Promise<void> {
    this.watchdog.stop();
  }

  /**
   * Criterion 6: Reconcile running runs and containers on startup.
   * Ensures no orphaned containers remain and running DB records match reality.
   */
  async reconcile(): Promise<{
    orphanedContainersRemoved: string[];
    orphanedNetworksRemoved: string[];
    runsMarkedFailed: string[];
  }> {
    const activeRuns = this.runRepo.listActive();
    const managedContainers = await this.dockerClient.listManagedContainers();

    const activeContainerNames = new Set(
      activeRuns.map((r) => r.container_name).filter((n): n is string => Boolean(n))
    );

    const orphanedContainersRemoved: string[] = [];
    const orphanedNetworksRemoved: string[] = [];
    const runsMarkedFailed: string[] = [];

    // 1. Remove orphaned containers that have no active run in the DB
    for (const c of managedContainers) {
      if (!activeContainerNames.has(c.name)) {
        await this.dockerClient.stopAndRemoveContainer(c.name);
        orphanedContainersRemoved.push(c.name);
      }
    }

    // 2. Remove orphaned networks that have no active run in the DB
    const managedNetworks = await this.dockerClient.listManagedNetworks();
    const activeRunIds = new Set(activeRuns.map((r) => r.id));

    for (const n of managedNetworks) {
      if (!n.runId || !activeRunIds.has(n.runId)) {
        await this.dockerClient.removeNetwork(n.name);
        orphanedNetworksRemoved.push(n.name);
      }
    }

    // 3. Mark active runs as failed if their container does not exist or exited
    const liveContainerNames = new Set(
      managedContainers
        .filter((c) => c.status.toLowerCase().includes('up'))
        .map((c) => c.name)
    );

    for (const run of activeRuns) {
      if (run.state === 'running' || run.state === 'verifying') {
        const isLive = run.container_name ? liveContainerNames.has(run.container_name) : false;
        if (!isLive) {
          const oldState = run.state;
          this.runRepo.update(run.id, {
            state: 'failed',
            failure_reason: 'orphaned_on_restart',
            finished_at: new Date().toISOString(),
          });
          this.ticketRepo.updateStatus(run.ticket_id, 'failed');
          this.eventBus.publish(run.id, run.ticket_id, 'run.state_changed', {
            run_id: run.id,
            ticket_id: run.ticket_id,
            old_state: oldState,
            new_state: 'failed',
            reason: 'orphaned_on_restart',
            timestamp: Date.now(),
          });
          runsMarkedFailed.push(run.id);
        }
      }
    }

    return { orphanedContainersRemoved, orphanedNetworksRemoved, runsMarkedFailed };
  }

  /**
   * Create a run for a ticket.
   */
  createRun(ticketId: string): Run {
    const ticket = this.ticketRepo.get(ticketId);
    if (!ticket) {
      throw new Error(`Ticket '${ticketId}' not found`);
    }

    const run = this.runRepo.create(ticketId);
    this.ticketRepo.updateStatus(ticketId, 'ready');
    return run;
  }

  /**
   * Start executing a run.
   */
  async startRun(runId: string, options: StartRunOptions = {}): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }
    const ticket = this.ticketRepo.get(run.ticket_id);
    if (!ticket) {
      throw new Error(`Ticket '${run.ticket_id}' not found`);
    }

    // Validate transition: ready -> queued
    validateTransition(run.state, 'queued');
    this.transitionRun(run.id, 'queued');

    const sshKey = generateEphemeralSSHKey(run.id, this.config.scratchDir);

    try {
      // 1. Create dedicated user-defined network per run
      const networkName = await this.dockerClient.createNetwork(run.id);

      // 2. Provision Docker container attached to dedicated network
      const containerInfo = await this.dockerClient.createAndStartContainer({
        runId: run.id,
        ticketId: ticket.id,
        image: this.config.runnerImage,
        network: networkName,
        publicKey: sshKey.publicKey,
      });

      this.runRepo.update(run.id, {
        container_id: containerInfo.containerId,
        container_name: containerInfo.containerName,
        ssh_port: containerInfo.port,
        ssh_private_key: sshKey.privateKey,
        started_at: new Date().toISOString(),
      });

      // 2. Healthcheck
      const healthy = await this.dockerClient.waitForHealthy(containerInfo.containerName);
      if (!healthy) {
        throw new Error('Container failed healthcheck');
      }

      // 3. Inject GitHub Token (Criterion 4, 10, D8)
      if (options.githubToken) {
        const cloneRes = await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['spike-clone', ticket.repo_url, '/workspace/repo'],
          options.githubToken
        );
        if (cloneRes.exitCode !== 0) {
          throw new Error(`Git clone failed with code ${cloneRes.exitCode}`);
        }
      }

      // 4. Inject Agent credentials (D7, P-D7)
      const credential = this.settingsRepo.getCredential(ticket.agent);
      if (credential) {
        await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['sh', '-c', 'umask 077; cat > /home/runner/.pi/agent/models.json'],
          credential.config_json,
          'runner'
        );
      }

      // Transition queued -> running
      validateTransition('queued', 'running');
      this.transitionRun(run.id, 'running');

      return this.runRepo.get(run.id)!;
    } catch (err: unknown) {
      const e = err as Error;
      await this.cancelRun(run.id, 'container_error');
      throw e;
    }
  }

  /**
   * Criterion 5: Cancel a run, stops and removes container in < 10 seconds.
   */
  async cancelRun(runId: string, reason: FailureReason = 'cancelled'): Promise<{ durationMs: number; run: Run }> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }

    const t0 = Date.now();
    const networkName = `bond-net-${run.id}`;

    if (run.container_name) {
      await this.dockerClient.stopAndRemoveContainer(run.container_name, networkName);
    } else {
      await this.dockerClient.removeNetwork(networkName);
    }

    if (run.state !== 'failed' && run.state !== 'pr_ready') {
      try {
        validateTransition(run.state, 'failed');
        this.transitionRun(run.id, 'failed', reason);
      } catch {
        // Force terminal state on cancellation if already stopping
        this.runRepo.update(run.id, {
          state: 'failed',
          failure_reason: reason,
          finished_at: new Date().toISOString(),
        });
        this.ticketRepo.updateStatus(run.ticket_id, 'failed');
      }
    }

    const durationMs = Date.now() - t0;
    return {
      durationMs,
      run: this.runRepo.get(run.id)!,
    };
  }

  transitionRun(runId: string, newState: RunState, reason?: string | null): Run {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }

    validateTransition(run.state, newState);

    const oldState = run.state;
    const updates: Partial<Run> = {
      state: newState,
      failure_reason: reason || undefined,
    };

    if (newState === 'running' && !run.started_at) {
      updates.started_at = new Date().toISOString();
    }
    if (newState === 'failed' || newState === 'pr_ready') {
      updates.finished_at = new Date().toISOString();
    }

    this.runRepo.update(run.id, updates);
    this.ticketRepo.updateStatus(run.ticket_id, newState);

    this.eventBus.publish(run.id, run.ticket_id, 'run.state_changed', {
      run_id: run.id,
      ticket_id: run.ticket_id,
      old_state: oldState,
      new_state: newState,
      reason: reason || null,
      timestamp: Date.now(),
    });

    return this.runRepo.get(run.id)!;
  }
}
