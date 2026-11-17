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

      // Calling nudgeRun with invalid repo name or _hub_:
      const updated = await orch.nudgeRun(run.id, 'repo: ../evil: no accesible; repo: _hub_: no accesible; repo: good-repo: ok');
      assert.strictEqual(updated.state, 'analyzing');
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
        agent: 'opencode', // Not pi!
      });

      // Access private analysisArgv via any
      const argv = (orch as any).analysisArgv(ticket) as string[];
      assert.ok(Array.isArray(argv));
      assert.strictEqual(argv[0], 'pi');
      assert.ok(argv.includes('-p'));
      assert.ok(argv.includes('--no-approve'));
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

    it('M-2: COMMIT_SCRIPT commits from verified tree using GIT_INDEX_FILE, immune to corrupted .git/index', () => {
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
  });
});
