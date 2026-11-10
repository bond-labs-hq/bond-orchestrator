import { TicketRepository } from '../db/ticket-repo.ts';
import { RunRepository } from '../db/run-repo.ts';
import { SettingsRepository } from '../db/settings-repo.ts';
import { EventBus } from '../sse/event-bus.ts';
import { DockerClient } from '../runner/docker-client.ts';
import { Watchdog } from './watchdog.ts';
import { CostTracker } from './cost-tracker.ts';
import { generateEphemeralSSHKey } from '../runner/ssh-keys.ts';
import { validateTransition } from './state-machine.ts';
import { validateGitHubUrl, type Run, type Ticket, type RunState, type FailureReason } from '../types.ts';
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

  // In-memory ephemeral SSH private keys (H2: never persisted in SQLite)
  private activePrivateKeys = new Map<string, string>();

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

  getSSHKey(runId: string): string | undefined {
    return this.activePrivateKeys.get(runId);
  }

  /**
   * Helper to determine agent configuration file path (M7).
   */
  getAgentConfigPath(agent: string): string {
    switch (agent) {
      case 'pi':
        return '/home/runner/.pi/agent/models.json';
      case 'claude':
        return '/home/runner/.claude/config.json';
      case 'codex':
        return '/home/runner/.codex/config.json';
      case 'opencode':
        return '/home/runner/.opencode/config.json';
      case 'copilot':
        return '/home/runner/.copilot/config.json';
      case 'crush':
        return '/home/runner/.crush/config.json';
      case 'agy':
        return '/home/runner/.gemini/antigravity-cli/config.json';
      default:
        return `/home/runner/.${agent}/config.json`;
    }
  }

  /**
   * Criterion 6 & H3: Reconcile running runs and containers on startup scoped to instanceId.
   */
  async reconcile(): Promise<{
    orphanedContainersRemoved: string[];
    orphanedNetworksRemoved: string[];
    runsMarkedFailed: string[];
  }> {
    const activeRuns = this.runRepo.listActive();
    // Scoped to instanceId (H3, M6)
    const managedContainers = await this.dockerClient.listManagedContainers(this.config.instanceId);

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

    // 2. Mark active runs as failed if their container does not exist or exited (M6, H4)
    const liveContainerNames = new Set(
      managedContainers
        .filter((c) => c.status.toLowerCase().includes('up'))
        .map((c) => c.name)
    );

    for (const run of activeRuns) {
      // Check queued, running, verifying, blocked
      if (run.state === 'running' || run.state === 'verifying' || run.state === 'queued' || run.state === 'blocked') {
        const isLive = run.container_name ? liveContainerNames.has(run.container_name) : false;
        if (!isLive) {
          const oldState = run.state;
          this.runRepo.update(run.id, {
            state: 'failed',
            failure_reason: 'orphaned_on_restart',
            finished_at: new Date().toISOString(),
          });
          this.ticketRepo.updateStatus(run.ticket_id, 'failed');
          this.activePrivateKeys.delete(run.id);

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

    // 3. Remove orphaned networks that have no active run in the DB (M6)
    const updatedActiveRuns = this.runRepo.listActive();
    const updatedActiveRunIds = new Set(updatedActiveRuns.map((r) => r.id));
    const managedNetworks = await this.dockerClient.listManagedNetworks(this.config.instanceId);

    for (const n of managedNetworks) {
      if (!n.runId || !updatedActiveRunIds.has(n.runId)) {
        await this.dockerClient.removeNetwork(n.name);
        orphanedNetworksRemoved.push(n.name);
      }
    }

    return { orphanedContainersRemoved, orphanedNetworksRemoved, runsMarkedFailed };
  }

  /**
   * Create a run for a ticket. Rejects if the ticket already has an active run (M10).
   */
  createRun(ticketId: string): Run {
    const ticket = this.ticketRepo.get(ticketId);
    if (!ticket) {
      throw new Error(`Ticket '${ticketId}' not found`);
    }

    // M10: Refuse second active run per ticket
    const activeRuns = this.runRepo.listActive();
    const existingActive = activeRuns.find((r) => r.ticket_id === ticketId);
    if (existingActive) {
      throw new Error(`Cannot create a new run: ticket '${ticketId}' already has an active run '${existingActive.id}'`);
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
    await this.transitionRun(run.id, 'queued');

    try {
      // M6: generate ephemeral key inside try block
      const sshKey = generateEphemeralSSHKey(run.id, this.config.scratchDir);
      this.activePrivateKeys.set(run.id, sshKey.privateKey);

      // 1. Create dedicated user-defined network per run (H3: scoped to instanceId)
      const networkName = await this.dockerClient.createNetwork(run.id, this.config.instanceId);

      // 2. Provision Docker container attached to dedicated network
      const containerInfo = await this.dockerClient.createAndStartContainer({
        runId: run.id,
        ticketId: ticket.id,
        instanceId: this.config.instanceId,
        image: this.config.runnerImage,
        network: networkName,
        publicKey: sshKey.publicKey,
        cpus: this.config.cpus,
        memory: this.config.memory,
        pidsLimit: this.config.pidsLimit,
      });

      this.runRepo.update(run.id, {
        container_id: containerInfo.containerId,
        container_name: containerInfo.containerName,
        ssh_port: containerInfo.port,
        started_at: new Date().toISOString(),
      });

      // 3. Healthcheck
      const healthy = await this.dockerClient.waitForHealthy(containerInfo.containerName);
      if (!healthy) {
        throw new Error('Container failed healthcheck');
      }

      // 4. Inject GitHub Token & Clone (Criterion 4, 10, M1, D14)
      if (options.githubToken) {
        if (!validateGitHubUrl(ticket.repo_url)) {
          throw new Error(`Invalid repo_url '${ticket.repo_url}'`);
        }

        const cloneRes = await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['sh', '-c', 'if [ "$1" = "--" ]; then shift; fi; exec spike-clone "$@"', '--', '--', ticket.repo_url, '/workspace/repo'],
          options.githubToken
        );
        if (cloneRes.exitCode !== 0) {
          throw new Error(`Git clone failed with code ${cloneRes.exitCode}: ${cloneRes.stderr}`);
        }

        // D14: Checkout target branch in the container clone before launching agent
        const targetBranch = ticket.target_branch || `feat/${ticket.id}`;
        const branchRes = await this.dockerClient.exec(
          containerInfo.containerName,
          ['git', '-C', '/workspace/repo', 'checkout', '-B', targetBranch],
          'runner'
        );
        if (branchRes.exitCode !== 0) {
          throw new Error(`Git branch checkout '${targetBranch}' failed with code ${branchRes.exitCode}: ${branchRes.stderr}`);
        }
      }

      // 5. Inject Agent credentials (D7, M7, L6)
      const credential = this.settingsRepo.getCredential(ticket.agent);
      if (credential) {
        const destPath = this.getAgentConfigPath(ticket.agent);
        const credRes = await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', '--', destPath],
          credential.config_json,
          'runner'
        );
        if (credRes.exitCode !== 0) {
          throw new Error(`Agent credential injection failed with code ${credRes.exitCode}: ${credRes.stderr}`);
        }
      }

      // Transition queued -> running
      validateTransition('queued', 'running');
      await this.transitionRun(run.id, 'running');

      return this.runRepo.get(run.id)!;
    } catch (err: unknown) {
      const e = err as Error;
      await this.cancelRun(run.id, 'container_error');
      throw e;
    }
  }

  /**
   * Teardown container and network resources for a run (H2, H4, M3, M4).
   */
  async teardownRunResources(runId: string, containerName?: string | null): Promise<void> {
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
    } finally {
      // H2: Always erase private key from memory at terminal state
      this.activePrivateKeys.delete(runId);
    }
  }

  /**
   * Criterion 5 & L1: Cancel a run.
   */
  async cancelRun(runId: string, reason: FailureReason = 'cancelled'): Promise<{ durationMs: number; run: Run }> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }

    // L1: If run is already in terminal state, no-op and do not overwrite reason
    if (run.state === 'failed' || run.state === 'pr_ready') {
      return { durationMs: 0, run };
    }

    const t0 = Date.now();
    await this.teardownRunResources(runId, run.container_name);

    let updatedRun: Run;
    try {
      validateTransition(run.state, 'failed');
      updatedRun = await this.transitionRun(run.id, 'failed', reason);
    } catch {
      // Force terminal state on cancellation if state transition validation fails
      this.runRepo.update(run.id, {
        state: 'failed',
        failure_reason: reason,
        finished_at: new Date().toISOString(),
      });
      this.ticketRepo.updateStatus(run.ticket_id, 'failed');
      this.eventBus.publish(run.id, run.ticket_id, 'run.state_changed', {
        run_id: run.id,
        ticket_id: run.ticket_id,
        old_state: run.state,
        new_state: 'failed',
        reason,
        timestamp: Date.now(),
      });
      updatedRun = this.runRepo.get(run.id)!;
    }

    const durationMs = Date.now() - t0;
    return {
      durationMs,
      run: updatedRun,
    };
  }

  /**
   * State transitions with automatic teardown on terminal states (H4).
   */
  async transitionRun(runId: string, newState: RunState, reason?: string | null): Promise<Run> {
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
      // H4: Terminal state teardown hook
      await this.teardownRunResources(run.id, run.container_name);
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
