import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import {
  DockerClient,
  type ContainerStartOptions,
  type DockerNetworkSummary,
} from '../../src/runner/docker-client.ts';
import {
  Orchestrator,
  NotFoundError,
  ValidationError,
  ConflictError,
  PayloadTooLargeError,
} from '../../src/core/orchestrator.ts';
import { InvalidStateTransitionError } from '../../src/core/state-machine.ts';
import { COMMIT_SCRIPT, TREE_SCRIPT } from '../../src/core/delivery.ts';
import { parseHubToml, parseAgentAnswer, HubTomlError } from '../../src/core/hub.ts';
import { HubSession } from '../../src/core/hub-session.ts';
import { GitHubClient } from '../../src/runner/github-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { createServer } from '../../src/server/app.ts';
import type { Ticket, Run } from '../../src/types.ts';

const VALID_TOKEN = 'gho_' + 'x'.repeat(36);
const HEAD_SHA = 'a'.repeat(40);
const TREE_SHA = 'b'.repeat(40);

class P3TestDocker extends DockerClient {
  execCalls: Array<{ command: string[]; user?: string }> = [];
  lastStartOptions: ContainerStartOptions | null = null;
  managedNetworks: DockerNetworkSummary[] = [];
  networkInspects = new Map<string, Record<string, unknown>>();
  removedNetworks: string[] = [];
  treeSha: string | null = TREE_SHA;
  commitExit = 0;
  pushExit = 0;

  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }

  override async createAndStartContainer(options: ContainerStartOptions) {
    this.lastStartOptions = options;
    return { containerId: `ctr-${options.runId}`, containerName: `bond-app-${options.runId}`, networkName: 'n' };
  }

  override async waitForHealthy(): Promise<boolean> {
    return true;
  }

  override async listManagedContainers() {
    return [];
  }

  override async listManagedNetworks(_instanceId?: string): Promise<DockerNetworkSummary[]> {
    return this.managedNetworks;
  }

  override async inspectNetwork(networkName: string): Promise<Record<string, unknown> | null> {
    return this.networkInspects.get(networkName) ?? null;
  }

  override async removeNetwork(networkName: string): Promise<void> {
    this.removedNetworks.push(networkName);
  }

  override async stopAndRemoveContainer() {
    return 1;
  }

  override async injectStdin(
    _containerName: string,
    _command: string[],
    _inputData: string,
    _user?: string,
    _timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async exec(
    _containerName: string,
    command: string[],
    user?: string,
    _timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.execCalls.push({ command, user });

    if (command[3] === 'runner-tree') {
      if (this.treeSha === null) {
        return { stdout: '', stderr: 'tree error', exitCode: 1 };
      }
      return { stdout: `tree=${this.treeSha}\n`, stderr: '', exitCode: 0 };
    }

    if (command[3] === 'runner-commit') {
      return { stdout: '', stderr: '', exitCode: this.commitExit };
    }

    if (command.some((c) => c.includes('hub.toml'))) {
      return {
        stdout: `name = "test-hub"\nbase = "main"\n\n[repos.good-repo]\nurl = "https://github.com/org/good.git"\npath = "repos/good-repo"\nbase = "main"\n`,
        stderr: '',
        exitCode: 0,
      };
    }

    if (command[3] === 'runner-push') {
      return { stdout: '', stderr: '', exitCode: this.pushExit };
    }

    if (command[0] === 'git' && command[1] === 'rev-parse' && command[2] === 'HEAD') {
      return { stdout: `${HEAD_SHA}\n`, stderr: '', exitCode: 0 };
    }

    if (command[0] === 'git' && command[1] === 'rev-list') {
      return { stdout: '1\n', stderr: '', exitCode: 0 };
    }

    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

describe('P3: robustez del orquestador y tests', () => {
  let tempDirs: string[] = [];

  function makeTempDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-p3-test-'));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  describe('Criterion 3: Códigos de estado HTTP salen del tipo de error', () => {
    it('returns 404 for NotFoundError, 400 for ValidationError, 409 for ConflictError / UnmergedBranchError, 413 for PayloadTooLargeError', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig();

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const app = createServer(orch);
      const server = app.listen(0);
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const authHeaders = {
        Authorization: `Bearer ${config.authToken}`,
        'Content-Type': 'application/json',
      };

      try {
        // 1. NotFoundError -> 404
        const resNotFound = await fetch(`${baseUrl}/api/v1/tickets/nonexistent-ticket-id`, {
          headers: { Authorization: `Bearer ${config.authToken}` },
        });
        assert.strictEqual(resNotFound.status, 404);
        const jsonNotFound = await resNotFound.json() as { error: string };
        assert.match(jsonNotFound.error, /Ticket.*not found/);

        // 2. ValidationError -> 400
        const resBadValidation = await fetch(`${baseUrl}/api/v1/tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ title: '' }), // Invalid: empty title
        });
        assert.strictEqual(resBadValidation.status, 400);

        // 3. InvalidStateTransitionError -> 400
        const ticket = ticketRepo.create({
          id: 't-transition-err',
          title: 'Test Transition',
          repos: [{ url: 'https://github.com/org/repo.git' }],
          agent: 'pi',
          target_branch: 'feat/test',
        });
        const run = runRepo.create(ticket.id);

        // Trying an invalid direct state transition (e.g. from queued to pr_ready) -> 400
        const resTransition = await fetch(`${baseUrl}/api/v1/runs/${run.id}/transition`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ state: 'pr_ready' }),
        });
        assert.strictEqual(resTransition.status, 400);

        // 4. ConflictError / UnmergedBranchError / RebuildInProgressError -> 409
        ticketRepo.create({
          id: 't-branch-conflict',
          title: 'Conflict test',
          repos: [{ url: 'https://github.com/org/repo.git' }],
          agent: 'pi',
          target_branch: 'feat/t-branch-conflict',
        });
        const runConflict = runRepo.create('t-branch-conflict');
        runRepo.update(runConflict.id, {
          state: 'running',
        });
        const resConflict = await fetch(`${baseUrl}/api/v1/tickets/t-branch-conflict`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ target_branch: 'feat/new' }),
        });
        assert.strictEqual(resConflict.status, 409);

        // 5. PayloadTooLargeError -> 413
        const largeString = 'a'.repeat(2 * 1024 * 1024); // 2MB exceeds 1MB limit
        const resLarge = await fetch(`${baseUrl}/api/v1/tickets`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ title: largeString }),
        });
        assert.strictEqual(resLarge.status, 413);
        const jsonLarge = await resLarge.json() as { error: string };
        assert.match(jsonLarge.error, /Payload too large/);
      } finally {
        server.close();
      }
    });
  });

  describe('Criterion 4: Barrido de redes con periodo de gracia y startRun filtrando opciones', () => {
    it('reconcile preserves orphan networks younger than gracePeriod (60s) and deletes older ones', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig({ instanceId: 'inst-1' });

      docker.managedNetworks = [
        { id: 'net-young', name: 'bond-net-young', runId: 'run-young' },
        { id: 'net-old', name: 'bond-net-old', runId: 'run-old' },
      ];

      // Young network: created 10 seconds ago
      docker.networkInspects.set('bond-net-young', {
        Created: new Date(Date.now() - 10_000).toISOString(),
      });
      // Old network: created 90 seconds ago
      docker.networkInspects.set('bond-net-old', {
        Created: new Date(Date.now() - 90_000).toISOString(),
      });

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const sweep = await orch.reconcile({ boot: false });
      assert.ok(!docker.removedNetworks.includes('bond-net-young'), 'young network preserved within grace period');
      assert.ok(docker.removedNetworks.includes('bond-net-old'), 'old network removed after grace period');
      assert.ok(sweep.orphanedNetworksRemoved.includes('bond-net-old'));
    });

    it('startRun filters options, stripping internal/test options from container creation', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig();

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const ticket = ticketRepo.create({
        id: 't-filter-opts',
        title: 'Filter options test',
        repos: [{ url: 'https://github.com/org/repo.git' }],
        agent: 'pi',
      });
      const run = orch.createRun(ticket.id);

      // Pass unsafe / test options along with allowed options:
      const opts = {
        githubToken: 'ghp_secret',
        allowExistingRemoteBranch: true,
        skipClone: true,
        extraMounts: ['/host:/container'],
      } as unknown as Parameters<typeof orch.startRun>[1];

      await orch.startRun(run.id, opts);

      assert.ok(docker.lastStartOptions, 'container started');
      assert.strictEqual((orch as any).runTokens.get(run.id), 'ghp_secret');
      // Verify stripped options: test extraMounts is not passed
      assert.ok(!docker.lastStartOptions.extraMounts?.includes('/host:/container'));
      assert.strictEqual((docker.lastStartOptions as unknown as Record<string, unknown>).skipClone, undefined);
    });
  });

  describe('Criterion 5: P5 L-1..L-6 (validaciones de hub y orquestador)', () => {
    it('parseHubToml rejects repo named _hub_ to avoid collision with hub delivery state', () => {
      const toml = `
name = "test-hub"
base = "main"

[repos._hub_]
url = "https://github.com/org/hub.git"
path = "repos/_hub_"
base = "main"
`;
      assert.throws(() => parseHubToml(toml), (err: unknown) => {
        assert.ok(err instanceof HubTomlError);
        assert.match((err as Error).message, /_hub_/);
        return true;
      });
    });

    it('unblockHub validates repo names with NAME_RE and rejects invalid names or _hub_', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig();

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const ticket = ticketRepo.create({
        id: 't-unblock-hub',
        title: 'Unblock Hub Test',
        hub_url: 'https://github.com/org/hub.git',
        agent: 'pi',
      });
      const run = orch.createRun(ticket.id);
      runRepo.update(run.id, {
        container_name: 'test-ctr',
        state: 'blocked',
        failure_reason: 'hub_incomplete',
        hub_analysis: {
          hub: 'test-hub',
          status: 'gaps',
          gaps: [],
          repos: [],
          created: false,
          warnings: [],
          agent_summary: null,
          checked_at: new Date().toISOString(),
        },
      });

      // Intercept hubSessionOf to verify missing list in unblockHub
      let capturedMissing: Set<string> | undefined;
      const origHubSessionOf = (orch as any).hubSessionOf.bind(orch);
      (orch as any).hubSessionOf = (r: Run) => {
        const session = origHubSessionOf(r);
        session.readHubToml = async () => ({
          hub: { name: 'test-hub' },
          repos: [
            { name: '../evil', path: 'repos/../evil', url: 'https://github.com/org/evil.git', base: 'main', link: 'symlink' },
            { name: '_hub_', path: 'repos/_hub_', url: 'https://github.com/org/_hub_.git', base: 'main', link: 'symlink' },
            { name: 'good-repo', path: 'repos/good-repo', url: 'https://github.com/org/good-repo.git', base: 'main', link: 'symlink' },
          ],
        });
        session.runner = async () => ({ stdout: '', stderr: '', exitCode: 1 });
        session.mountRepos = async (_hub: any, _token: any, only?: Set<string>) => {
          capturedMissing = only;
          return { inaccessible: {} };
        };
        return session;
      };

      const updated = await orch.nudgeRun(run.id, 'repo: ../evil: no accesible; repo: _hub_: no accesible; repo: good-repo: ok');
      assert.strictEqual(updated.state, 'analyzing');
      assert.ok(capturedMissing, 'mountRepos must have been called with missing repos');
      assert.strictEqual(capturedMissing.has('../evil'), false, '../evil must NOT be in missing list');
      assert.strictEqual(capturedMissing.has('_hub_'), false, '_hub_ must NOT be in missing list');
      assert.strictEqual(capturedMissing.has('good-repo'), true, 'good-repo must be in missing list');
    });

    it('check() in HubSession uses teamAgent default returning "pi"', async () => {
      class FakeCheckDocker extends DockerClient {
        override async injectStdin(
    _containerName: string,
    _command: string[],
    _inputData: string,
    _user?: string,
    _timeoutMs?: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async exec(): Promise<{ stdout: string; stderr: string; exitCode: number }> {
          return {
            stdout: JSON.stringify({
              repos: [
                {
                  repo: 'repo-a',
                  path: 'repos/repo-a',
                  checks: [
                    { check: 'agentes', level: 'fail', detail: 'agente no encontrado: claude' },
                  ],
                },
              ],
            }),
            stderr: '',
            exitCode: 0,
          };
        }
      }

      const session = new HubSession(new FakeCheckDocker(), 'test-ctr');
      // With default teamAgent returning 'pi', claude failure is treated as warning, not failure
      const checkResult = await session.check();
      assert.strictEqual(checkResult.failures.length, 0);
      assert.strictEqual(checkResult.warnings.length, 1);
      assert.match(checkResult.warnings[0], /agentes: agente no encontrado: claude/);
    });

    it('check(): la config que regenera bond y los cambios del hub solo en ficheros de bond son avisos; otros cambios bloquean', async () => {
      const make = (statusOut: string) => {
        class FakeDriftDocker extends DockerClient {
          override async exec(_c: string, cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
            if (cmd.includes('status')) return { stdout: statusOut, stderr: '', exitCode: 0 };
            return {
              stdout: JSON.stringify({ repos: [
                { repo: 'hub', path: '.', checks: [{ check: 'cambios', level: 'fail', detail: '3 cambio(s) sin commitear' }] },
                { repo: 'api', path: 'repos/api', checks: [{ check: 'config', level: 'fail', detail: '16 cambio(s) de config de agente pendientes' }] },
              ] }),
              stderr: '',
              exitCode: 0,
            };
          }
        }
        return new HubSession(new FakeDriftDocker(), 'test-ctr');
      };
      const generated = await make(' M .agents/skills/plan-team/SKILL.md\n M .bond/manifest.json\n M AGENTS.md\n').check();
      assert.deepStrictEqual(generated.failures, []);
      assert.strictEqual(generated.warnings.length, 2);
      assert.match(generated.warnings.join('\n'), /config generada por bond/);
      assert.match(generated.warnings.join('\n'), /solo lo que genera bond/);
      const userWork = await make(' M .bond/manifest.json\n M docs/plan.md\n').check();
      assert.deepStrictEqual(userWork.failures, ['hub: cambios: 3 cambio(s) sin commitear'], 'un fichero del usuario sigue bloqueando');
      assert.match(userWork.warnings.join('\n'), /config generada por bond/);
      assert.deepStrictEqual((await make(' M .bond/bond.toml\n').check()).failures.length, 1, 'bond.toml es del usuario');
    });

    it('check(): a repo of the hub that only moved by bond’s own config commit (the run’s sync gave it bond) is a warning; any other commit or change blocks', async () => {
      const PIN = 'a'.repeat(40);
      const make = (sub: { subjects: string; files: string; dirty?: string }) => {
        class FakeSubDocker extends DockerClient {
          override async exec(_c: string, cmd: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
            const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
            const git = cmd.indexOf('git');
            const dir = git >= 0 ? cmd[git + 2] : '';
            if (cmd.includes('ls-tree')) return ok(`160000 commit ${PIN}\trepos/infra\n`);
            if (cmd.includes('status')) return ok(dir.endsWith('repos/infra') ? (sub.dirty ?? '') : ' M repos/infra\n');
            if (cmd.includes('log')) return ok(sub.subjects);
            if (cmd.includes('diff')) return ok(sub.files);
            return ok(JSON.stringify({ repos: [{ repo: 'hub', path: '.', checks: [{ check: 'cambios', level: 'fail', detail: '1 cambio(s) sin commitear' }] }] }));
          }
        }
        return new HubSession(new FakeSubDocker(), 'test-ctr');
      };
      const bondOnly = await make({ subjects: 'chore: add bond config\n', files: '.bond/bond.toml\n.agents/skills/x/SKILL.md\nAGENTS.md\ndocs/decisions/README.md\n' }).check();
      assert.deepStrictEqual(bondOnly.failures, []);
      assert.match(bondOnly.warnings.join('\n'), /chore: add bond config/);
      const work = await make({ subjects: 'feat: x\n', files: 'src/a.ts\n' }).check();
      assert.deepStrictEqual(work.failures, ['hub: cambios: 1 cambio(s) sin commitear'], 'a real commit blocks');
      const sneaky = await make({ subjects: 'chore: add bond config\n', files: 'AGENTS.md\nsrc/a.ts\n' }).check();
      assert.strictEqual(sneaky.failures.length, 1, 'that commit touching other files blocks');
      const dirty = await make({ subjects: 'chore: add bond config\n', files: 'AGENTS.md\n', dirty: ' M src/a.ts\n' }).check();
      assert.strictEqual(dirty.failures.length, 1, 'uncommitted work in the repo blocks');
    });

    it('hub analysis agent runs with pi in print mode even when ticket.agent is different', () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig();

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const ticket = ticketRepo.create({
        id: 't-other-agent',
        title: 'Other agent test',
        repos: [{ url: 'https://github.com/org/r1.git' }],
        agent: 'codex', // Not pi!
      });

      // Access private analysisArgv via any
      const argv = (orch as any).analysisArgv(ticket) as string[];
      assert.ok(Array.isArray(argv));
      assert.strictEqual(argv[0], 'pi');
      assert.ok(argv.includes('-p'));
      assert.ok(argv.includes('--no-approve'));
    });

    it('M-4: analysisArgv passes model only when ticket.agent is pi', () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        new P3TestDocker(),
        loadConfig({ analysisCommand: undefined }),
        undefined,
        new FakeHcClient(),
        new GitHubClient()
      );

      // Non-pi ticket (e.g. claude) with model
      const claudeTicket = ticketRepo.create({
        id: 't-claude-model',
        title: 'Claude Ticket with Model',
        repo_url: 'https://github.com/org/repo.git',
        agent: 'claude',
        model: 'claude-3-5-sonnet-20241022',
      });
      const claudeArgv = (orch as any).analysisArgv(claudeTicket) as string[];
      assert.ok(Array.isArray(claudeArgv));
      assert.strictEqual(claudeArgv[0], 'pi');
      assert.strictEqual(claudeArgv.includes('--model'), false, 'Non-pi ticket model must not be passed to pi');

      // Pi ticket with model
      const piTicket = ticketRepo.create({
        id: 't-pi-model',
        title: 'Pi Ticket with Model',
        repo_url: 'https://github.com/org/repo.git',
        agent: 'pi',
        model: 'llamaswap/flash-halogen',
      });
      const piArgv = (orch as any).analysisArgv(piTicket) as string[];
      assert.ok(Array.isArray(piArgv));
      assert.strictEqual(piArgv[0], 'pi');
      assert.ok(piArgv.includes('--model'), 'Pi ticket model must be passed to pi');
      const modelIdx = piArgv.indexOf('--model');
      assert.strictEqual(piArgv[modelIdx + 1], 'llamaswap/flash-halogen');
    });

    it('B-3: periodic network sweep skips deletion when inspectNetwork returns null', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);

      class NetworkTestDocker extends P3TestDocker {
        public removedNetNames: string[] = [];
        override async listManagedNetworks(_instanceId: string) {
          return [{ name: 'bond-net-orphaned', id: 'net-1', runId: 'run-gone' }];
        }
        override async inspectNetwork(_networkName: string) {
          // Transient Docker error returning null
          return null;
        }
        override async removeNetwork(networkName: string) {
          this.removedNetNames.push(networkName);
        }
      }

      const docker = new NetworkTestDocker();
      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        loadConfig({ reconcileIntervalMs: 0 }),
        undefined,
        new FakeHcClient(),
        new GitHubClient()
      );

      const res = await orch.reconcile({ boot: false });
      assert.strictEqual(
        docker.removedNetNames.includes('bond-net-orphaned'),
        false,
        'Network must not be removed when inspectNetwork returns null'
      );
      assert.strictEqual(res.orphanedNetworksRemoved.includes('bond-net-orphaned'), false);
    });
  });

  describe('Criterion 6: parseAgentAnswer parses multi-line JSON and markdown code blocks', () => {
    it('parses single-line JSON, markdown json blocks, and multi-line responses cleanly', () => {
      // 1. Single-line JSON
      const single = 'Extra thought\n{"ready": true, "missing": [], "summary": "ok"}\nGoodbye';
      const parsed1 = parseAgentAnswer(single);
      assert.ok(parsed1);
      assert.strictEqual(parsed1.ready, true);
      assert.strictEqual(parsed1.summary, 'ok');

      // 2. Markdown code block
      const md = `Here is my analysis:
\`\`\`json
{
  "ready": false,
  "missing": [
    {
      "name": "extra-repo",
      "url": "https://github.com/org/extra.git",
      "why": "mentioned in ticket"
    }
  ],
  "summary": "needs extra-repo"
}
\`\`\`
Let me know if you need more details.`;
      const parsed2 = parseAgentAnswer(md);
      assert.ok(parsed2);
      assert.strictEqual(parsed2.ready, false);
      assert.strictEqual(parsed2.missing.length, 1);
      assert.strictEqual(parsed2.missing[0].name, 'extra-repo');
      assert.strictEqual(parsed2.summary, 'needs extra-repo');

      // 3. Multi-line formatted JSON without markdown block
      const multiline = `Thinking process completed.
{
  "ready": true,
  "missing": [],
  "summary": "all repos are ready"
}`;
      const parsed3 = parseAgentAnswer(multiline);
      assert.ok(parsed3);
      assert.strictEqual(parsed3.ready, true);
      assert.strictEqual(parsed3.summary, 'all repos are ready');
    });
  });

  describe('Criterion 7: MEDIUM-2 complete guard (M-1, M-2, M-3)', () => {
    it('M-1: blocks delivery when tree capture fails and verify_commands is present', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential(VALID_TOKEN, 'testuser');
      const eventRepo = new EventRepository(db);
      const eventBus = new EventBus(eventRepo);
      const docker = new P3TestDocker();
      docker.treeSha = null; // Tree capture fails!
      const hc = new FakeHcClient();
      const github = new GitHubClient();
      const config = loadConfig();

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        docker,
        config,
        async () => {},
        hc,
        github
      );

      const ticket = ticketRepo.create({
        id: 't-tree-capture-fail',
        title: 'Tree capture fail test',
        repos: [{ url: 'https://github.com/org/repo.git' }],
        agent: 'pi',
        verify_commands: ['npm test'],
      });
      const run = orch.createRun(ticket.id);
      runRepo.update(run.id, { state: 'running', container_name: 'test-ctr' });

      await orch.deliverRun(run.id);
      await orch.deliveryOf(run.id);

      const finalRun = runRepo.get(run.id)!;
      assert.strictEqual(finalRun.state, 'blocked');
      assert.match(String(finalRun.failure_reason), /working tree capture failed before verification/);
    });

    it('M-2: COMMIT_SCRIPT commits from verified tree using GIT_INDEX_FILE, immune to corrupted .git/index', { skip: process.platform === 'win32' }, () => {
      const dir = makeTempDir();
      execFileSync('git', ['init', '-q', '-b', 'main', dir]);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);

      // Initial commit
      fs.writeFileSync(path.join(dir, 'file.txt'), 'version 1\n');
      execFileSync('git', ['-C', dir, 'add', 'file.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'initial']);
      const parentSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim();

      // Modify working tree and capture verified tree SHA using TREE_SCRIPT
      fs.writeFileSync(path.join(dir, 'file.txt'), 'version 2 verified\n');
      const treeOut = execFileSync('sh', ['-c', TREE_SCRIPT, 'runner-tree', dir], { encoding: 'utf8' });
      const verifiedTree = /tree=([0-9a-f]{40})\b/.exec(treeOut)![1];

      // Corrupt the shared .git/index with an unwanted file not in the working directory
      execFileSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', '100644', parentSha, 'unwanted.txt']);

      // Verify that shared .git/index would create a tampered tree
      const tamperedSharedTree = execFileSync('git', ['-C', dir, 'write-tree']).toString().trim();
      assert.notStrictEqual(tamperedSharedTree, verifiedTree, 'shared index is indeed corrupted');

      // Run COMMIT_SCRIPT with the verified tree via sh -c
      const bundlePath = path.join(dir, 'test.bundle');
      execFileSync('sh', [
        '-c',
        COMMIT_SCRIPT,
        'bond-commit',
        'main',
        'feat: delivery',
        'Test User',
        'test@example.com',
        dir,
        bundlePath,
        verifiedTree,
      ]);

      // Check the resulting commit:
      const newHeadSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim();
      assert.notStrictEqual(newHeadSha, parentSha);

      // The commit's tree MUST be the verifiedTree
      const committedTree = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD^{tree}']).toString().trim();
      assert.strictEqual(committedTree, verifiedTree, 'commit tree matches verified tree');

      // Verify unwanted.txt is NOT part of the committed tree
      const filesInCommit = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', 'HEAD']).toString().trim().split('\n');
      assert.deepStrictEqual(filesInCommit, ['file.txt']);
      assert.ok(!filesInCommit.includes('unwanted.txt'));
    });

    it('M-2: COMMIT_SCRIPT exits with 9 when current working tree does not match expected verified tree', () => {
      const dir = makeTempDir();
      execFileSync('git', ['init', '-q', '-b', 'main', dir]);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);

      fs.writeFileSync(path.join(dir, 'file.txt'), 'version 1\n');
      execFileSync('git', ['-C', dir, 'add', 'file.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'initial']);
      const parentSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD']).toString().trim();

      const bundlePath = path.join(dir, 'test.bundle');
      const fakeExpectedTree = '0'.repeat(40);

      try {
        execFileSync('sh', [
          '-c',
          COMMIT_SCRIPT,
          'bond-commit',
          'main',
          'feat: delivery',
          'Test User',
          'test@example.com',
          dir,
          bundlePath,
          fakeExpectedTree,
        ], { stdio: 'pipe' });
        assert.fail('COMMIT_SCRIPT should have failed with exit 9');
      } catch (err: any) {
        assert.strictEqual(err.status, 9);
      }
    });

    it('A-1: COMMIT_SCRIPT seeds temp index from HEAD so tracked files matching .gitignore are not dropped (with and without verify_commands)', { skip: process.platform === 'win32' }, () => {
      const dir = makeTempDir();
      execFileSync('git', ['init', '-q', '-b', 'main', dir]);
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);

      // 1. Initial commit with tracked logs/app.log and README.md
      fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'logs', 'app.log'), 'initial log content\n');
      fs.writeFileSync(path.join(dir, 'README.md'), 'initial readme\n');
      execFileSync('git', ['-C', dir, 'add', '.']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'initial commit']);

      // 2. Add .gitignore ignoring *.log
      fs.writeFileSync(path.join(dir, '.gitignore'), '*.log\n');
      execFileSync('git', ['-C', dir, 'add', '.gitignore']);
      execFileSync('git', ['-C', dir, 'commit', '-qm', 'add gitignore']);

      // Verify logs/app.log is tracked in HEAD
      const headFilesBefore = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(headFilesBefore.includes('logs/app.log'), 'logs/app.log must be tracked in HEAD');

      // --- Part 1: WITH verify_commands ($7 passed) ---
      // Agent modifies README.md
      fs.writeFileSync(path.join(dir, 'README.md'), 'updated readme with verify\n');

      // Capture working tree with TREE_SCRIPT
      const treeOut = execFileSync('sh', ['-c', TREE_SCRIPT, 'runner-tree', dir], { encoding: 'utf8' });
      const verifiedTreeMatch = /tree=([0-9a-f]{40})\b/.exec(treeOut);
      assert.ok(verifiedTreeMatch, 'TREE_SCRIPT captured tree sha');
      const verifiedTree = verifiedTreeMatch[1];

      // Delivery commit with verifiedTree as $7
      const bundlePath1 = path.join(dir, 'test-with-verify.bundle');
      execFileSync('sh', [
        '-c',
        COMMIT_SCRIPT,
        'bond-commit',
        'main',
        'feat: delivery with verify',
        'Test User',
        'test@example.com',
        dir,
        bundlePath1,
        verifiedTree,
      ]);

      // Assert commit succeeded (no exit 9) and retained logs/app.log
      const filesInCommitWithVerify = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(filesInCommitWithVerify.includes('logs/app.log'), 'logs/app.log must remain in commit with verify_commands');
      const logContentWithVerify = execFileSync('git', ['-C', dir, 'show', 'HEAD:logs/app.log'], { encoding: 'utf8' });
      assert.strictEqual(logContentWithVerify, 'initial log content\n');

      // --- Part 2: WITHOUT verify_commands ($7 omitted / empty) ---
      // Agent modifies README.md again
      fs.writeFileSync(path.join(dir, 'README.md'), 'updated readme without verify\n');

      const bundlePath2 = path.join(dir, 'test-without-verify.bundle');
      execFileSync('sh', [
        '-c',
        COMMIT_SCRIPT,
        'bond-commit',
        'main',
        'feat: delivery without verify',
        'Test User',
        'test@example.com',
        dir,
        bundlePath2,
        '', // empty $7: no verify_commands
      ]);

      // Assert commit succeeded and retained logs/app.log
      const filesInCommitWithoutVerify = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(filesInCommitWithoutVerify.includes('logs/app.log'), 'logs/app.log must remain in commit without verify_commands');
      const logContentWithoutVerify = execFileSync('git', ['-C', dir, 'show', 'HEAD:logs/app.log'], { encoding: 'utf8' });
      assert.strictEqual(logContentWithoutVerify, 'initial log content\n');
    });
  });
});
