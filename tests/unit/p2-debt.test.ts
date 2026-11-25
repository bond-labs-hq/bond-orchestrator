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
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { BUNDLE_PATH, COMMIT_SCRIPT, TREE_SCRIPT, COMMIT_EXIT } from '../../src/core/delivery.ts';
import { GitHubClient, type FetchLike } from '../../src/runner/github-client.ts';
import { loadConfig, type AppConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { createServer } from '../../src/server/app.ts';
// @ts-expect-error plain JS mod
import { hubPushDestinations, buildCards } from '../../app/mods/bond-board/model.js';
import type { Ticket, Run } from '../../src/types.ts';

const TOKEN = 'gho_' + 'x'.repeat(36);
const HEAD_SHA = 'c'.repeat(40);
const TREE_SHA = 'd'.repeat(40);

/** Docker test double for P2 delivery tests */
class P2DeliveryDocker extends DockerClient {
  execCalls: Array<{ command: string[]; user?: string }> = [];
  stdinCalls: Array<{ command: string[]; input: string; user?: string }> = [];
  verifyExit = 0;
  treeSha = TREE_SHA;
  commitExit = 0;
  commitStderr = '';
  pushAttempts = 0;
  pushFailuresBeforeSuccess = 0;
  pushExit = 0;
  ahead = 1;
  onAfterPush?: () => Promise<void>;
  onBeforePR?: () => Promise<void>;

  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }
  override async createAndStartContainer(options: ContainerStartOptions) {
    return { containerId: `ctr-${options.runId}`, containerName: `bond-app-${options.runId}`, networkName: 'n' };
  }
  override async waitForHealthy(): Promise<boolean> {
    return true;
  }
  override async listManagedContainers() {
    return [];
  }
  override async listManagedNetworks() {
    return [];
  }
  override async stopAndRemoveContainer() {
    return 1;
  }
  override async removeNetwork() {}

  override async exec(_c: string, command: string[], user?: string) {
    this.execCalls.push({ command, user });
    const script = command.at(-1) ?? '';
    if (command[0] === 'timeout' && script.startsWith('cd /workspace/repo && ')) {
      return { stdout: 'tests passed', stderr: '', exitCode: this.verifyExit };
    }
    if (command.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: 1 };
    if (command[3] === 'runner-tree') {
      return { stdout: `tree=${this.treeSha}\n`, stderr: '', exitCode: 0 };
    }
    if (command[3] === 'bond-commit') {
      return {
        stdout: this.commitExit === 0 ? `head=${HEAD_SHA}\n` : '',
        stderr: this.commitStderr,
        exitCode: this.commitExit,
      };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdinCalls.push({ command, input, user });
    if (command[3] === 'runner-push') {
      this.pushAttempts++;
      if (this.pushFailuresBeforeSuccess > 0 && this.pushAttempts <= this.pushFailuresBeforeSuccess) {
        return { stdout: 'runner-push: connection error', stderr: 'remote: temporary glitch', exitCode: 1 };
      }
      if (this.ahead === 0) return { stdout: 'runner-push: nothing to deliver', stderr: '', exitCode: 7 };
      const res = { stdout: '', stderr: '', exitCode: this.pushExit };
      if (this.onAfterPush && this.pushExit === 0) await this.onAfterPush();
      return res;
    }
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(overrides: Partial<AppConfig> = {}, ghHandler?: FetchLike) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-p2-'));
  cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const db = initDatabase(':memory:');
  const docker = new P2DeliveryDocker();
  const hc = new FakeHcClient();
  const ghCalls: Array<{ url: string; method: string; body: unknown }> = [];
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential(TOKEN, 'octo');

  const defaultGhHandler: FetchLike = async (url, init) => {
    ghCalls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (docker.onBeforePR) await docker.onBeforePR();
    return {
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ number: 42, html_url: 'https://github.com/o/r/pull/42' }),
    };
  };

  const github = new GitHubClient(ghHandler || defaultGhHandler, 'https://api.example.test');
  const config = loadConfig({
    dataDir: tempDir,
    dbPath: ':memory:',
    reconcileIntervalMs: 0,
    deliveryRetryDelaysMs: [0, 0], // Fast retries in tests
    ...overrides,
  });

  const orchestrator = new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    docker,
    config,
    undefined,
    hc,
    github
  );
  return { orchestrator, docker, hc, ghCalls, db };
}

async function startedRun(o: Orchestrator, verify: string[] = ['npm test']) {
  const ticket = o.ticketRepo.create({
    id: 'tk-p2',
    title: 'Test P2 Delivery',
    repo_url: 'https://github.com/o/r.git',
    verify_commands: verify,
    prompt: 'implement feature',
  });
  const run = o.createRun(ticket.id);
  await o.startRun(run.id);
  return { ticket, runId: run.id };
}

describe('P2 Acceptance Criterion 1: D2 (push and PR retries)', () => {
  it('push retries up to 3 times with growing backoff on transient failure, then blocks when exhausted', async () => {
    const { orchestrator, docker } = setup();
    docker.pushExit = 1; // Always fail
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'blocked');
    assert.match(String(run.failure_reason), /^delivery_failed: push of feat\/tk-p2 failed/);
    assert.strictEqual(docker.pushAttempts, 3, 'Push was retried exactly 3 times before exhaustion');
  });

  it('push succeeds on 2nd attempt after 1st attempt transient failure', async () => {
    const { orchestrator, docker, ghCalls } = setup();
    docker.pushFailuresBeforeSuccess = 1; // 1 failure, then success
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'finished');
    assert.strictEqual(docker.pushAttempts, 2, 'Push succeeded on 2nd attempt');
    assert.strictEqual(run.pr_number, 42);
    assert.strictEqual(ghCalls.length, 1);
  });

  it('PR retries up to 3 times with growing backoff on transient 5xx failure, then blocks when exhausted', async () => {
    let prCalls = 0;
    const ghHandler: FetchLike = async (_url, _init) => {
      prCalls++;
      return {
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ message: 'Service Unavailable' }),
      };
    };
    const { orchestrator } = setup({}, ghHandler);
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'blocked');
    assert.match(String(run.failure_reason), /GitHub refused the pull request: Service Unavailable/);
    assert.strictEqual(prCalls, 3, 'PR was retried exactly 3 times before exhaustion');
  });

  it('PR already open for the branch is linked to the run instead of failing (422 recovery with owner:head)', async () => {
    let postCalls = 0;
    let getCalls = 0;
    const ghHandler: FetchLike = async (url, init) => {
      if (init.method === 'POST') {
        postCalls++;
        return {
          ok: false,
          status: 422,
          text: async () => JSON.stringify({ message: 'A pull request already exists for o:feat/tk-p2.' }),
        };
      }
      if (init.method === 'GET') {
        getCalls++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ number: 99, html_url: 'https://github.com/o/r/pull/99' }]),
        };
      }
      throw new Error(`Unexpected call ${init.method} ${url}`);
    };
    const { orchestrator } = setup({}, ghHandler);
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'finished');
    assert.strictEqual(run.pr_number, 99);
    assert.strictEqual(run.pr_url, 'https://github.com/o/r/pull/99');
    assert.strictEqual(postCalls, 1);
    assert.strictEqual(getCalls, 1);
  });

  it('PR already open for the branch is linked to the run with bare branch fallback query', async () => {
    const ghHandler: FetchLike = async (url, init) => {
      if (init.method === 'POST') {
        return {
          ok: false,
          status: 422,
          text: async () => JSON.stringify({ message: 'A pull request already exists.' }),
        };
      }
      if (init.method === 'GET') {
        // First query with owner:head returns empty, second query with bare head returns PR
        if (url.includes('o%3Afeat')) {
          return { ok: true, status: 200, text: async () => JSON.stringify([]) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ number: 101, html_url: 'https://github.com/o/r/pull/101' }]),
        };
      }
      throw new Error(`Unexpected call ${init.method} ${url}`);
    };
    const { orchestrator } = setup({}, ghHandler);
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'finished');
    assert.strictEqual(run.pr_number, 101);
  });
});

describe('P2 Acceptance Criterion 2: LOW-4 (cancel between push and PR)', () => {
  it('a cancel between push and PR leaves the pushed branch linked to the run in repo_states', async () => {
    const { orchestrator, docker } = setup();
    const { runId } = await startedRun(orchestrator);

    // Simulate cancel right after push succeeds, before PR call starts
    docker.onAfterPush = async () => {
      await orchestrator.cancelRun(runId);
    };

    const final = await orchestrator.deliverRun(runId);
    assert.strictEqual(final.state, 'failed');
    assert.strictEqual(final.failure_reason, 'cancelled');

    // Branch is linked in repo_states with status 'pushed'
    const stored = orchestrator.runRepo.get(runId)!;
    assert.ok(stored.repo_states, 'repo_states is recorded');
    const repoDelivery = stored.repo_states['https://github.com/o/r.git'];
    assert.ok(repoDelivery, 'repo delivery recorded for target repo');
    assert.strictEqual(repoDelivery.status, 'pushed');
    assert.strictEqual(repoDelivery.branch, 'feat/tk-p2');
    assert.strictEqual(repoDelivery.sha, HEAD_SHA);
  });

  it('a cancel while PR is opening leaves the PR linked to the run', async () => {
    const { orchestrator, docker } = setup();
    const { runId } = await startedRun(orchestrator);

    docker.onBeforePR = async () => {
      // Cancel during PR opening
      await orchestrator.cancelRun(runId);
    };

    const final = await orchestrator.deliverRun(runId);
    assert.strictEqual(final.state, 'failed');
    assert.strictEqual(final.failure_reason, 'cancelled');

    // Stored run keeps the PR link
    const stored = orchestrator.runRepo.get(runId)!;
    assert.strictEqual(stored.pr_number, 42);
    assert.strictEqual(stored.pr_url, 'https://github.com/o/r/pull/42');
    assert.strictEqual(stored.repo_states?.['https://github.com/o/r.git']?.status, 'pr_opened');
  });
});

describe('P2 Acceptance Criterion 3: LOW-5 (blocked reason cleared upon leaving that state)', () => {
  it('clears failure_reason when a blocked run is nudged back to running', async () => {
    const { orchestrator, docker, db } = setup({ maxVerifyFailures: 1 });
    docker.verifyExit = 1;
    const { runId } = await startedRun(orchestrator);

    const blocked = await orchestrator.deliverRun(runId);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.failure_reason, 'verification_failed');

    const nudged = await orchestrator.nudgeRun(runId, 'fix it please');
    assert.strictEqual(nudged.state, 'running');
    assert.strictEqual(nudged.failure_reason, undefined, 'failure_reason is cleared upon leaving blocked');
    const rawNudged = (db.prepare('SELECT failure_reason FROM runs WHERE id = ?').get(runId) as { failure_reason: unknown });
    assert.strictEqual(rawNudged.failure_reason, null, 'raw DB column is null');
  });

  it('clears failure_reason when transitionRun moves run from blocked to running', async () => {
    const { orchestrator, db } = setup();
    const { runId } = await startedRun(orchestrator);

    // Put run into blocked
    await orchestrator.transitionRun(runId, 'blocked', 'manual_block_reason');
    const b = orchestrator.runRepo.get(runId)!;
    assert.strictEqual(b.state, 'blocked');
    assert.strictEqual(b.failure_reason, 'manual_block_reason');

    // Transition back to running without reason
    await orchestrator.transitionRun(runId, 'running');
    const r = orchestrator.runRepo.get(runId)!;
    assert.strictEqual(r.state, 'running');
    assert.strictEqual(r.failure_reason, undefined, 'failure_reason is undefined on run model when transitioned out of blocked');
    const raw = (db.prepare('SELECT failure_reason FROM runs WHERE id = ?').get(runId) as { failure_reason: unknown });
    assert.strictEqual(raw.failure_reason, null, 'raw DB column is null');
  });
});

describe('P2 Acceptance Criterion 4: MEDIUM-2 (tree verification and commit rejection if tree changed)', () => {
  it('passes tree sha to COMMIT_SCRIPT and rejects commit (exit 9) if tree changed', async () => {
    const { orchestrator, docker } = setup();
    docker.commitExit = COMMIT_EXIT.treeChanged;
    docker.commitStderr = 'commit failed: working tree changed after verification';
    const { runId } = await startedRun(orchestrator);

    const run = await orchestrator.deliverRun(runId);
    assert.strictEqual(run.state, 'blocked');
    assert.match(String(run.failure_reason), /delivery_failed: commit failed \(exit 9\): commit failed: working tree changed after verification/);

    // Verify tree script was called before verification commands
    const treeExec = docker.execCalls.find((c) => c.command[3] === 'runner-tree');
    assert.ok(treeExec, 'TREE_SCRIPT was executed before verification');

    // Verify COMMIT_SCRIPT received the tree sha as $7
    const commitExec = docker.execCalls.find((c) => c.command[3] === 'bond-commit');
    assert.ok(commitExec);
    assert.strictEqual(commitExec.command[10], TREE_SHA, 'expected tree was passed as argument 7 to COMMIT_SCRIPT');
  });

  it('TREE_SCRIPT and COMMIT_SCRIPT correctly detect working tree changes in a real git repository', { skip: process.platform === 'win32' }, () => {
    const tempGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-tree-test-'));
    cleanups.push(() => fs.rmSync(tempGitDir, { recursive: true, force: true }));

    // Initialize git repository
    execFileSync('git', ['init', '-q'], { cwd: tempGitDir });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: tempGitDir });
    execFileSync('git', ['config', 'user.email', 'test@test.local'], { cwd: tempGitDir });
    fs.writeFileSync(path.join(tempGitDir, 'file.txt'), 'initial content');
    execFileSync('git', ['add', 'file.txt'], { cwd: tempGitDir });
    execFileSync('git', ['commit', '-qm', 'initial'], { cwd: tempGitDir });
    execFileSync('git', ['checkout', '-qb', 'feat/branch'], { cwd: tempGitDir });

    // Agent modifies file
    fs.writeFileSync(path.join(tempGitDir, 'file.txt'), 'agent change');

    // Run TREE_SCRIPT to capture treeBefore
    const treeOut = execFileSync('sh', ['-c', TREE_SCRIPT, 'runner-tree', tempGitDir], { encoding: 'utf8' });
    const match = /tree=([0-9a-f]{40})\b/.exec(treeOut);
    assert.ok(match, 'tree output captured');
    const treeBefore = match[1];

    // Agent modifies file AGAIN after verification
    fs.writeFileSync(path.join(tempGitDir, 'file.txt'), 'tampered content after verify');

    // COMMIT_SCRIPT with treeBefore as $7 must exit with code 9
    const bundlePath = path.join(tempGitDir, 'test.bundle');
    let threw = false;
    try {
      execFileSync('sh', ['-c', COMMIT_SCRIPT, 'bond-commit', 'feat/branch', 'commit msg', 'author', 'author@email', tempGitDir, bundlePath, treeBefore], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err: unknown) {
      threw = true;
      const error = err as { status: number; stderr: string };
      assert.strictEqual(error.status, 9, 'COMMIT_SCRIPT exits with 9 on tree mismatch');
      assert.match(error.stderr, /working tree changed after verification/);
    }
    assert.ok(threw, 'COMMIT_SCRIPT threw on tree mismatch');

    // Positive control: when tree matches, COMMIT_SCRIPT succeeds (exit 0)
    fs.writeFileSync(path.join(tempGitDir, 'file.txt'), 'agent change'); // restore to verified state
    const successOut = execFileSync('sh', ['-c', COMMIT_SCRIPT, 'bond-commit', 'feat/branch', 'commit msg', 'author', 'author@email', tempGitDir, bundlePath, treeBefore], {
      encoding: 'utf8',
    });
    assert.match(successOut, /head=[0-9a-f]{40}/, 'COMMIT_SCRIPT produced head sha');
  });
});

describe('P2 Acceptance Criterion 5: D1 (/transition restrictions)', () => {
  it('disallows transitions to verifying, finished, and pr_ready via /transition', async () => {
    const { orchestrator } = setup();
    const ticket = orchestrator.ticketRepo.create({
      title: 'D1 test',
      repo_url: 'https://github.com/o/r.git',
    });
    const run = orchestrator.createRun(ticket.id);

    // Direct transitionRun on orchestrator allows state-machine-valid transitions
    // but the HTTP endpoint guards /transition against skipping delivery
    const server = createServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    cleanups.push(() => { server.close(); });

    for (const state of ['verifying', 'finished', 'pr_ready']) {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.id}/transition`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${orchestrator.config.authToken}`,
        },
        body: JSON.stringify({ state }),
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json() as { error: string };
      assert.match(data.error, /verification or PR \(D1\)/);
    }

    // Cancel transition (failed) is allowed
    const cancelRes = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.id}/transition`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${orchestrator.config.authToken}`,
      },
      body: JSON.stringify({ state: 'failed', reason: 'cancelled' }),
    });
    assert.strictEqual(cancelRes.status, 200);
    const cancelData = await cancelRes.json() as { state: string };
    assert.strictEqual(cancelData.state, 'failed');
  });
});

describe('P2 Acceptance Criterion 6: B-2 (board push destinations for existing hub)', () => {
  const hubTicket: Ticket = {
    id: 't-hub-p2',
    title: 'Hub Ticket',
    repo_url: 'https://github.com/org/sandbox-hub.git',
    hub_url: 'https://github.com/org/sandbox-hub.git',
    hub_base: 'main',
    mode: 'hub',
    repos: [
      { url: 'https://github.com/org/repo-a.git', base_branch: 'main' },
      { url: 'https://github.com/org/repo-b.git', base_branch: 'develop' },
    ],
    target_branch: 'feat/t-hub-p2',
    base_branch: 'main',
    budget_usd: 1,
    timeout_minutes: 20,
    agent: 'pi',
    verify_commands: [],
    bondify: true,
    repo_agents: {},
    status: 'ready',
    created_at: '2026-11-17T10:00:00Z',
    updated_at: '2026-11-17T10:00:00Z',
  };

  const hubRun: Run = {
    id: 'r-hub-p2',
    ticket_id: 't-hub-p2',
    state: 'running',
    cost_usd: 0,
    created_at: '2026-11-17T10:00:00Z',
    updated_at: '2026-11-17T10:00:00Z',
    hub_analysis: {
      status: 'ready',
      hub: 'sandbox-hub',
      created: false,
      repos: [
        { name: 'repo-a', path: 'repos/repo-a', url: 'https://github.com/org/repo-a.git', base: 'main', link: 'submodule' },
        { name: 'repo-b', path: 'repos/repo-b', url: 'https://github.com/org/repo-b.git', base: 'develop', link: 'submodule' },
      ],
      gaps: [],
      warnings: [],
      agent_summary: 'ok',
      checked_at: '2026-11-17T10:00:00Z',
    },
  };

  it('hubPushDestinations returns destinations fixed by hub.toml for an existing hub', () => {
    const dests = hubPushDestinations(hubTicket, hubRun);
    assert.deepStrictEqual(dests, [
      { name: 'repo-a', url: 'https://github.com/org/repo-a.git', base: 'main' },
      { name: 'repo-b', url: 'https://github.com/org/repo-b.git', base: 'develop' },
      { name: 'hub', url: 'https://github.com/org/sandbox-hub.git', base: 'main', hub: true },
    ]);
  });

  it('hubPushDestinations returns empty array for single repo ticket', () => {
    const singleTicket = { ...hubTicket, hub_url: null, mode: 'single' as const, repos: [] };
    assert.deepStrictEqual(hubPushDestinations(singleTicket, null), []);
  });

  it('buildCards includes destinations on card for existing hub ticket', () => {
    const cards = buildCards([hubTicket], [hubRun]);
    assert.strictEqual(cards.length, 1);
    assert.ok(cards[0].destinations);
    assert.strictEqual(cards[0].destinations.length, 3);
    assert.strictEqual(cards[0].destinations[0].name, 'repo-a');
    assert.strictEqual(cards[0].destinations[2].name, 'hub');
  });
});
