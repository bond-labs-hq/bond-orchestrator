import fs from 'node:fs';
import path from 'node:path';
import { TicketRepository } from '../db/ticket-repo.ts';
import { RunRepository } from '../db/run-repo.ts';
import { SettingsRepository } from '../db/settings-repo.ts';
import { EventBus } from '../sse/event-bus.ts';
import { DockerClient } from '../runner/docker-client.ts';
import { Watchdog } from './watchdog.ts';
import { CostTracker } from './cost-tracker.ts';
import {
  saveEphemeralSSHKeyFile,
  deleteEphemeralSSHKeyFile,
} from '../runner/ssh-keys.ts';
import { validateTransition } from './state-machine.ts';
import {
  validateGitHubUrl,
  isValidAgent,
  type Run,
  type Ticket,
  type RunState,
  type FailureReason,
} from '../types.ts';
import type { AppConfig } from '../config.ts';

export interface StartRunOptions {
  githubToken?: string;
  skipClone?: boolean;
  allowExistingRemoteBranch?: boolean;
  extraMounts?: string[];
  gitInsteadOf?: Record<string, string>;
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

  private reconcileTimer: NodeJS.Timeout | null = null;
  private inFlightTerminations = new Set<string>();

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
    this.watchdog = new Watchdog(runRepo, ticketRepo, config.watchdogIntervalMs);
    this.watchdog.setOrchestrator(this);
    this.costTracker = new CostTracker(runRepo, eventBus);
  }

  async start(): Promise<void> {
    await this.reconcile();
    this.watchdog.start();
    // Periodic reconcile for retry of cleanup_pending and orphan collection (N3, M3)
    if (this.config.reconcileIntervalMs > 0) {
      this.reconcileTimer = setInterval(() => {
        this.reconcile().catch(() => {
          // Log or handle periodic reconcile background error
        });
      }, this.config.reconcileIntervalMs);
    }
  }

  async stop(): Promise<void> {
    this.watchdog.stop();
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  /**
   * Helper to determine agent configuration file path (M7, N8).
   * Validates strictly against SUPPORTED_AGENTS to prevent directory traversal.
   */
  getAgentConfigPath(agent: string): string {
    if (!isValidAgent(agent)) {
      throw new Error(`Unsupported agent '${agent}' (N8)`);
    }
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
    }
  }

  /**
   * Criterion 6 & H3, M6, N3, D15: Reconcile runs, containers, and networks on startup and periodically.
   */
  async reconcile(): Promise<{
    orphanedContainersRemoved: string[];
    orphanedNetworksRemoved: string[];
    runsMarkedFailed: string[];
  }> {
    const activeRuns = this.runRepo.listActive();
    const managedContainers = await this.dockerClient.listManagedContainers(this.config.instanceId);

    const activeContainerNames = new Set(
      activeRuns.map((r) => r.container_name).filter((n): n is string => Boolean(n))
    );

    const orphanedContainersRemoved: string[] = [];
    const orphanedNetworksRemoved: string[] = [];
    const runsMarkedFailed: string[] = [];

    // 1. Remove orphaned containers (no active run in DB). N3: Log and continue on errors.
    for (const c of managedContainers) {
      if (!activeContainerNames.has(c.name)) {
        try {
          await this.dockerClient.stopAndRemoveContainer(c.name);
          orphanedContainersRemoved.push(c.name);
        } catch {
          // Continue with next container (N3)
        }
      }
    }

    // 2. Mark active runs as failed if their container does not exist or exited (M6, H4)
    const liveContainersMap = new Map<string, string>();
    for (const c of managedContainers) {
      if (c.status.toLowerCase().includes('up')) {
        liveContainersMap.set(c.name, c.id);
      }
    }

    for (const run of activeRuns) {
      if (
        run.state === 'running' ||
        run.state === 'verifying' ||
        run.state === 'queued' ||
        run.state === 'blocked'
      ) {
        const isLive = run.container_name ? liveContainersMap.has(run.container_name) : false;
        if (!isLive) {
          // M6: If an exited container exists in Docker for this run, purge it!
          const exitedContainer = managedContainers.find((c) => c.name === run.container_name);
          if (exitedContainer) {
            try {
              await this.dockerClient.stopAndRemoveContainer(exitedContainer.name);
              orphanedContainersRemoved.push(exitedContainer.name);
            } catch {
              // ignore
            }
          }

          // Teardown network and key file
          try {
            await this.teardownRunResources(run.id, run.container_name);
          } catch {
            // ignore
          }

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
        } else {
          // D15: If run survived restart with a live container, check keyfile existence
          const keyPath =
            run.private_key_path ||
            path.join(this.config.sshKeysDir, `run-${run.id}.id_ed25519`);

          if (!fs.existsSync(keyPath)) {
            // Generate new key and rotate authorized_keys inside container
            try {
              const newKey = saveEphemeralSSHKeyFile(run.id, this.config.sshKeysDir);
              await this.dockerClient.updateAuthorizedKeys(run.container_name!, newKey.publicKey);
              this.runRepo.update(run.id, { private_key_path: newKey.privateKeyPath });
            } catch {
              // Rotation error logged
            }
          }
        }
      }
    }

    // 3. Remove orphaned networks that have no active run in the DB (M6)
    const updatedActiveRuns = this.runRepo.listActive();
    const updatedActiveRunIds = new Set(updatedActiveRuns.map((r) => r.id));
    const managedNetworks = await this.dockerClient.listManagedNetworks(this.config.instanceId);

    for (const n of managedNetworks) {
      if (!n.runId || !updatedActiveRunIds.has(n.runId)) {
        try {
          await this.dockerClient.removeNetwork(n.name);
          orphanedNetworksRemoved.push(n.name);
        } catch {
          // Continue (N3)
        }
      }
    }

    // 4. Retry any cleanup_pending runs (N3, M3)
    const pendingCleanups = this.runRepo.listCleanupPending();
    for (const pendingRun of pendingCleanups) {
      try {
        await this.teardownRunResources(pendingRun.id, pendingRun.container_name);
        this.runRepo.update(pendingRun.id, { cleanup_pending: false });
      } catch {
        // Will retry on next reconcile interval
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
   * N1: Re-checks run state after every await and aborts with teardown if cancelled or changed.
   * N4: Requires token, clones, checks out -B <target> origin/<base_branch>, and refuses existing remote branch.
   * D15: Saves ephemeral key to 0600 file within 0700 dir.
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
    this.runRepo.update(run.id, { state: 'queued' });
    this.ticketRepo.updateStatus(ticket.id, 'queued');
    this.eventBus.publish(run.id, ticket.id, 'run.state_changed', {
      run_id: run.id,
      ticket_id: ticket.id,
      old_state: run.state,
      new_state: 'queued',
      reason: null,
      timestamp: Date.now(),
    });

    const assertQueued = () => {
      const current = this.runRepo.get(runId);
      if (!current || current.state !== 'queued') {
        throw new Error(
          `Run '${runId}' aborted during start: run state is '${current?.state}' (no longer 'queued')`
        );
      }
    };

    let containerName: string | undefined;

    try {
      assertQueued();

      // 1. D15: Generate and save ephemeral SSH key to a 0600 file in 0700 dir
      const keyInfo = saveEphemeralSSHKeyFile(run.id, this.config.sshKeysDir);
      this.runRepo.update(run.id, { private_key_path: keyInfo.privateKeyPath });

      assertQueued();

      // 2. Create dedicated user-defined network per run
      const networkName = await this.dockerClient.createNetwork(run.id, this.config.instanceId);

      assertQueued();

      // 3. Provision Docker container attached to dedicated network
      const containerInfo = await this.dockerClient.createAndStartContainer({
        runId: run.id,
        ticketId: ticket.id,
        instanceId: this.config.instanceId,
        image: this.config.runnerImage,
        network: networkName,
        publicKey: keyInfo.publicKey,
        cpus: this.config.cpus,
        memory: this.config.memory,
        pidsLimit: this.config.pidsLimit,
        extraMounts: options.extraMounts,
      });

      containerName = containerInfo.containerName;
      this.runRepo.update(run.id, {
        container_id: containerInfo.containerId,
        container_name: containerInfo.containerName,
        ssh_port: containerInfo.port,
      });

      assertQueued();

      // 4. Healthcheck
      const healthy = await this.dockerClient.waitForHealthy(containerInfo.containerName);
      if (!healthy) {
        throw new Error('Container failed healthcheck');
      }

      assertQueued();

      // 5. Clone and Branch Checkout (Criterion 4, 10, M1, D14, N4)
      if (!options.skipClone) {
        if (!options.githubToken) {
          throw new Error("Missing 'githubToken' required for repository clone in startRun (N4)");
        }

        if (!validateGitHubUrl(ticket.repo_url)) {
          throw new Error(`Invalid repo_url '${ticket.repo_url}'`);
        }

        // Apply offline git rewrites if specified
        if (options.gitInsteadOf) {
          await this.dockerClient.exec(containerInfo.containerName, [
            'git',
            'config',
            '--system',
            '--add',
            'safe.directory',
            '*',
          ]);
          for (const [url, target] of Object.entries(options.gitInsteadOf)) {
            await this.dockerClient.exec(containerInfo.containerName, [
              'git',
              'config',
              '--system',
              `url.${target}.insteadOf`,
              url,
            ]);
            await this.dockerClient.exec(containerInfo.containerName, [
              'git',
              'config',
              '--system',
              `url.${target}/.insteadOf`,
              `${url}/`,
            ]);
          }
        }

        const cloneRes = await this.dockerClient.injectStdin(
          containerInfo.containerName,
          ['sh', '-c', 'if [ "$1" = "--" ]; then shift; fi; exec spike-clone "$@"', '--', '--', ticket.repo_url, '/workspace/repo'],
          options.githubToken
        );
        if (cloneRes.exitCode !== 0) {
          throw new Error(`Git clone failed with code ${cloneRes.exitCode}: ${cloneRes.stderr}`);
        }

        assertQueued();

        // N4 & D14: Branch checkout from origin/<base_branch> and existing remote branch check
        const targetBranch = ticket.target_branch || `feat/${ticket.id}`;
        const baseBranch = ticket.base_branch || 'main';

        if (!options.allowExistingRemoteBranch) {
          const lsRemoteRes = await this.dockerClient.exec(
            containerInfo.containerName,
            ['git', '-C', '/workspace/repo', 'ls-remote', '--heads', 'origin', targetBranch],
            'runner'
          );
          if (lsRemoteRes.stdout.trim()) {
            throw new Error(`Remote branch '${targetBranch}' already exists on origin (N4)`);
          }
        }

        const branchRes = await this.dockerClient.exec(
          containerInfo.containerName,
          ['git', '-C', '/workspace/repo', 'checkout', '-B', targetBranch, `origin/${baseBranch}`],
          'runner'
        );
        if (branchRes.exitCode !== 0) {
          throw new Error(`Git branch checkout failed with code ${branchRes.exitCode}: ${branchRes.stderr}`);
        }

        assertQueued();
      }

      // 6. Inject Agent credentials (D7, M7, L6)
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

      assertQueued();

      // 7. Atomic transition: queued -> running (N2)
      const { updated, run: runningRun } = this.runRepo.updateStateConditionally(
        run.id,
        'queued',
        'running',
        { started_at: new Date().toISOString() }
      );

      if (!updated) {
        assertQueued(); // throws abort error
      }

      this.ticketRepo.updateStatus(ticket.id, 'running');
      this.eventBus.publish(run.id, ticket.id, 'run.state_changed', {
        run_id: run.id,
        ticket_id: ticket.id,
        old_state: 'queued',
        new_state: 'running',
        reason: null,
        timestamp: Date.now(),
      });

      return runningRun!;
    } catch (err: unknown) {
      // N1: Teardown container, network, and delete key file unconditionally on abort/error
      await this.teardownRunResources(runId, containerName);

      const latest = this.runRepo.get(runId);
      if (latest && latest.state !== 'failed' && latest.state !== 'pr_ready') {
        this.runRepo.update(runId, {
          state: 'failed',
          failure_reason: 'container_error',
          finished_at: new Date().toISOString(),
        });
        this.ticketRepo.updateStatus(ticket.id, 'failed');
        this.eventBus.publish(runId, ticket.id, 'run.state_changed', {
          run_id: runId,
          ticket_id: ticket.id,
          old_state: latest.state,
          new_state: 'failed',
          reason: 'container_error',
          timestamp: Date.now(),
        });
      }
      throw err;
    }
  }

  /**
   * Teardown container, network and ephemeral SSH key file (N1, D15, M3, M4).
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
        this.runRepo.update(runId, { cleanup_pending: true });
        throw err;
      }
    } finally {
      // D15: Delete key file from disk
      deleteEphemeralSSHKeyFile(runId, this.config.sshKeysDir);
    }
  }

  /**
   * Criterion 5 & N1: Cancel a run.
   * ALWAYS invokes teardownRunResources, even if the run is already in terminal state.
   */
  async cancelRun(runId: string, reason: FailureReason = 'cancelled'): Promise<{ durationMs: number; run: Run }> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }

    const t0 = Date.now();

    // N1: Always teardown resources, even if already terminal
    await this.teardownRunResources(runId, run.container_name);

    // If run is already in terminal state, return current run without overwriting state/reason (L1)
    if (run.state === 'failed' || run.state === 'pr_ready') {
      return { durationMs: Date.now() - t0, run: this.runRepo.get(runId)! };
    }

    const updated = await this.terminateRun(runId, 'failed', reason);
    return {
      durationMs: Date.now() - t0,
      run: updated,
    };
  }

  /**
   * N2: Shared atomic termination path used by watchdog, cancelRun, and transitionRun.
   * Features:
   * - In-flight termination lock per run.
   * - Teardown of container, network and D15 key file.
   * - State re-read after await.
   * - Atomic conditional update: UPDATE runs ... WHERE id = ? AND state = ?.
   */
  async terminateRun(
    runId: string,
    targetState: 'failed' | 'pr_ready',
    reason?: FailureReason | string | null
  ): Promise<Run> {
    if (this.inFlightTerminations.has(runId)) {
      return this.runRepo.get(runId)!;
    }
    this.inFlightTerminations.add(runId);

    try {
      const run = this.runRepo.get(runId);
      if (!run) {
        throw new Error(`Run '${runId}' not found`);
      }

      if (run.state === 'failed' || run.state === 'pr_ready') {
        await this.teardownRunResources(runId, run.container_name);
        return run;
      }

      validateTransition(run.state, targetState);

      // Teardown resources
      let teardownFailed = false;
      try {
        await this.teardownRunResources(runId, run.container_name);
      } catch {
        teardownFailed = true;
      }

      // Re-read run state after async teardown
      const latest = this.runRepo.get(runId);
      if (!latest || latest.state === 'failed' || latest.state === 'pr_ready') {
        return latest || run;
      }

      const oldState = latest.state;
      const updates: Partial<Run> = {
        failure_reason: reason || undefined,
        finished_at: new Date().toISOString(),
        cleanup_pending: teardownFailed,
      };

      const { updated, run: updatedRun } = this.runRepo.updateStateConditionally(
        runId,
        oldState,
        targetState,
        updates
      );

      if (updated && updatedRun) {
        this.ticketRepo.updateStatus(updatedRun.ticket_id, targetState);
        this.eventBus.publish(runId, updatedRun.ticket_id, 'run.state_changed', {
          run_id: runId,
          ticket_id: updatedRun.ticket_id,
          old_state: oldState,
          new_state: targetState,
          reason: reason || null,
          timestamp: Date.now(),
        });
        return updatedRun;
      }

      return this.runRepo.get(runId)!;
    } finally {
      this.inFlightTerminations.delete(runId);
    }
  }

  /**
   * State transitions. Terminal transitions delegate directly to terminateRun (H4, N2).
   */
  async transitionRun(runId: string, newState: RunState, reason?: string | null): Promise<Run> {
    const run = this.runRepo.get(runId);
    if (!run) {
      throw new Error(`Run '${runId}' not found`);
    }

    if (newState === 'failed' || newState === 'pr_ready') {
      return this.terminateRun(runId, newState, reason);
    }

    validateTransition(run.state, newState);

    const oldState = run.state;
    const updates: Partial<Run> = {
      failure_reason: reason || undefined,
    };
    if (newState === 'running' && !run.started_at) {
      updates.started_at = new Date().toISOString();
    }

    const { updated, run: updatedRun } = this.runRepo.updateStateConditionally(
      runId,
      oldState,
      newState,
      updates
    );

    if (updated && updatedRun) {
      this.ticketRepo.updateStatus(updatedRun.ticket_id, newState);
      this.eventBus.publish(runId, updatedRun.ticket_id, 'run.state_changed', {
        run_id: runId,
        ticket_id: updatedRun.ticket_id,
        old_state: oldState,
        new_state: newState,
        reason: reason || null,
        timestamp: Date.now(),
      });
      return updatedRun;
    }

    return this.runRepo.get(runId)!;
  }
}
