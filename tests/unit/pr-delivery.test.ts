/**
 * Unit tests for plan bond-app-ticket-desde-pr P2:
 * - startRun checks out origin/<target_branch> for tickets with source_pr_url (and keeps
 *   origin/<base_branch> + N4 guard for tickets created from scratch).
 * - PUSH_SCRIPT fetches origin/<branch>, requires fast-forward (never force), and fails
 *   clearly without deleting the bundle if the remote branch advanced.
 * - deliverRun handles non-fast-forward without retrying and links existing PRs (created: false).
 * - agentCommandFor / promptArgvFor tell the agent it is working on the PR (url, title, story).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator, ValidationError } from '../../src/core/orchestrator.ts';
import { PUSH_EXIT, PUSH_SCRIPT, assertPushTarget, PushNotAllowedError } from '../../src/core/delivery.ts';
import { loadConfig } from '../../src/config.ts';

const execFileAsync = promisify(execFile);

function makeHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p2-pr-'));
  const db = initDatabase(':memory:');
  const tickets = new TicketRepository(db);
  const runs = new RunRepository(db);
  const eventRepo = new EventRepository(db);
  const events = new EventBus(eventRepo);
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential('ghp_testtoken000000000000000000000000', 'octo');

  const execCalls: Array<{ cmd: string[]; user?: string }> = [];
  const injectCalls: Array<{ cmd: string[]; input: string; user?: string }> = [];

  const docker = {
    createNetwork: async () => 'net-test',
    removeNetwork: async () => {},
    createAndStartContainer: async (opts: { runId: string }) => ({
      containerId: `cid-${opts.runId}`,
      containerName: `ctr-${opts.runId}`,
    }),
    waitForHealthy: async () => true,
    removeContainer: async () => {},
    inspectRunnerImage: async () => ({ tools: [] }),
    exec: async (_ctr: string, cmd: string[], user?: string) => {
      execCalls.push({ cmd, user });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    injectStdin: async (_ctr: string, cmd: string[], input: string, user?: string) => {
      injectCalls.push({ cmd, input, user });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };

  const hc = {
    addMachine: async () => {},
    removeMachine: async () => {},
    startTerminal: async () => 'term-1',
    assertTerminalAlive: async () => {},
    getTerminal: async () => ({ id: 'term-1', state: 'running', status: 'running' }),
    stopTerminal: async () => {},
    sendInput: async () => {},
    listTerminals: async () => [],
  };

  const orch = new Orchestrator(
    tickets,
    runs,
    settings,
    events,
    docker as never,
    loadConfig({
      dbPath: ':memory:',
      dataDir: tempDir,
      instanceId: 'test-p2-pr',
      reconcileIntervalMs: 0,
      deliveryRetryDelaysMs: [0, 0],
    })
  );
  orch.hcClient = hc as never;

  return { tempDir, tickets, runs, eventRepo, settings, docker, hc, orch, execCalls, injectCalls };
}

describe('P2: PR/branch ticket checkout, fast-forward delivery & prompt', () => {
  it('startRun checks out origin/<target_branch> when source_pr_url is set (no N4 rejection)', async () => {
    const h = makeHarness();
    try {
      const ticket = h.tickets.create({
        id: 'gh-octo-api-pr-7',
        title: 'Fix bug',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
        target_branch: 'feat/x',
        source_pr_url: 'https://github.com/octo/api/pull/7',
      });
      const run = h.orch.createRun(ticket.id);
      const started = await h.orch.startRun(run.id);
      assert.strictEqual(started.state, 'running');

      const revParse = h.execCalls.find((c) => c.cmd.includes('rev-parse') && c.cmd.includes('refs/remotes/origin/feat/x'));
      assert.strictEqual(revParse, undefined, 'must not reject existing remote branch for source_pr_url ticket');

      const checkout = h.execCalls.find((c) => c.cmd.includes('checkout') && c.cmd.includes('-B'));
      assert.ok(checkout, 'must run git checkout -B');
      assert.deepStrictEqual(checkout.cmd.slice(-3), ['-B', 'feat/x', 'origin/feat/x']);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('regression: ticket from scratch checks N4 and checks out origin/<base_branch>', async () => {
    const h = makeHarness();
    try {
      const ticket = h.tickets.create({
        title: 'From scratch',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
      });
      const run = h.orch.createRun(ticket.id);
      const origExec = h.docker.exec;
      // Simulate origin/<target_branch> not existing (rev-parse exits 1)
      h.docker.exec = async (ctr, cmd, user) => {
        h.execCalls.push({ cmd, user });
        if (cmd.includes('rev-parse') && cmd.includes(`refs/remotes/origin/${ticket.target_branch}`)) {
          return { stdout: '', stderr: '', exitCode: 1 };
        }
        return origExec(ctr, cmd, user).then(() => ({ stdout: '', stderr: '', exitCode: 0 }));
      };
      const started = await h.orch.startRun(run.id);
      assert.strictEqual(started.state, 'running');
      const checkout = h.execCalls.find((c) => c.cmd.includes('checkout') && c.cmd.includes('-B'));
      assert.ok(checkout);
      assert.deepStrictEqual(checkout.cmd.slice(-3), ['-B', ticket.target_branch, 'origin/main']);

      // And if origin/<target_branch> already exists on a scratch ticket, N4 still rejects it
      const ticket2 = h.tickets.create({
        title: 'From scratch conflict',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
      });
      const run2 = h.orch.createRun(ticket2.id);
      h.docker.exec = async (_ctr, cmd, user) => {
        h.execCalls.push({ cmd, user });
        return { stdout: 'abc123\n', stderr: '', exitCode: 0 };
      };
      await assert.rejects(() => h.orch.startRun(run2.id), (err: Error) => err instanceof ValidationError && /already exists on origin/.test(err.message));
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('PUSH_SCRIPT: fast-forward succeeds, remote advance fails with nonFastForward and keeps bundle', { skip: process.platform === 'win32' }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-push-script-'));
    try {
      const bare = path.join(tmp, 'remote.git');
      const work = path.join(tmp, 'work');
      const agent = path.join(tmp, 'agent');
      await execFileAsync('git', ['init', '--bare', bare]);
      await execFileAsync('git', ['clone', bare, work]);
      await execFileAsync('git', ['-C', work, 'config', 'user.email', 't@example.com']);
      await execFileAsync('git', ['-C', work, 'config', 'user.name', 'T']);
      fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
      await execFileAsync('git', ['-C', work, 'add', '.']);
      await execFileAsync('git', ['-C', work, 'commit', '-m', 'base']);
      await execFileAsync('git', ['-C', work, 'branch', '-M', 'main']);
      await execFileAsync('git', ['-C', work, 'push', 'origin', 'main']);

      // Existing PR branch feat/pr-7
      await execFileAsync('git', ['-C', work, 'checkout', '-b', 'feat/pr-7']);
      fs.writeFileSync(path.join(work, 'pr.txt'), 'pr-1\n');
      await execFileAsync('git', ['-C', work, 'add', '.']);
      await execFileAsync('git', ['-C', work, 'commit', '-m', 'pr commit 1']);
      await execFileAsync('git', ['-C', work, 'push', 'origin', 'feat/pr-7']);

      // Agent clones and adds a commit on feat/pr-7
      await execFileAsync('git', ['clone', bare, agent]);
      await execFileAsync('git', ['-C', agent, 'config', 'user.email', 'a@example.com']);
      await execFileAsync('git', ['-C', agent, 'config', 'user.name', 'A']);
      await execFileAsync('git', ['-C', agent, 'checkout', '-B', 'feat/pr-7', 'origin/feat/pr-7']);
      fs.writeFileSync(path.join(agent, 'agent.txt'), 'agent work\n');
      await execFileAsync('git', ['-C', agent, 'add', '.']);
      await execFileAsync('git', ['-C', agent, 'commit', '-m', 'agent work']);
      const agentSha = (await execFileAsync('git', ['-C', agent, 'rev-parse', 'HEAD'])).stdout.trim();
      const bundle = path.join(tmp, 'delivery.bundle');
      await execFileAsync('git', ['-C', agent, 'bundle', 'create', '-q', bundle, 'refs/heads/feat/pr-7']);

      // Strip setpriv so PUSH_SCRIPT runs unprivileged on host
      const hostScript = PUSH_SCRIPT.replace('setpriv --reuid=runner --regid=runner --clear-groups ', '');
      const runPush = async (branch: string, expectedSha: string) => {
        const { spawn } = await import('node:child_process');
        return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
          const child = spawn('bash', ['-c', hostScript, 'runner-push', bare, branch, bundle, expectedSha, 'main']);
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += d));
          child.stderr.on('data', (d) => (stderr += d));
          child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
          child.stdin.write('tok_secret\n');
          child.stdin.end();
        });
      };

      // 1) Fast-forward push succeeds
      const okRes = await runPush('feat/pr-7', agentSha);
      assert.strictEqual(okRes.exitCode, 0, `expected 0, got ${okRes.exitCode}: ${okRes.stderr}`);
      const remoteShaAfterOk = (await execFileAsync('git', ['-C', bare, 'rev-parse', 'refs/heads/feat/pr-7'])).stdout.trim();
      assert.strictEqual(remoteShaAfterOk, agentSha);

      // 2) Remote advances independently -> agent's new commit is not fast-forward
      await execFileAsync('git', ['-C', work, 'pull', '--ff-only', 'origin', 'feat/pr-7']);
      fs.writeFileSync(path.join(work, 'other.txt'), 'remote advance\n');
      await execFileAsync('git', ['-C', work, 'add', '.']);
      await execFileAsync('git', ['-C', work, 'commit', '-m', 'remote advance']);
      await execFileAsync('git', ['-C', work, 'push', 'origin', 'feat/pr-7']);
      const remoteAdvancedSha = (await execFileAsync('git', ['-C', bare, 'rev-parse', 'refs/heads/feat/pr-7'])).stdout.trim();

      fs.writeFileSync(path.join(agent, 'agent2.txt'), 'diverged\n');
      await execFileAsync('git', ['-C', agent, 'add', '.']);
      await execFileAsync('git', ['-C', agent, 'commit', '-m', 'diverged']);
      const divergedSha = (await execFileAsync('git', ['-C', agent, 'rev-parse', 'HEAD'])).stdout.trim();
      await execFileAsync('git', ['-C', agent, 'bundle', 'create', '-q', bundle, 'refs/heads/feat/pr-7']);

      const failRes = await runPush('feat/pr-7', divergedSha);
      assert.strictEqual(failRes.exitCode, PUSH_EXIT.nonFastForward, `expected ${PUSH_EXIT.nonFastForward}, got ${failRes.exitCode}: ${failRes.stderr}`);
      assert.match(failRes.stderr, /not fast-forward/);
      assert.ok(fs.existsSync(bundle), 'bundle must not be deleted on non-fast-forward failure');
      const remoteShaAfterFail = (await execFileAsync('git', ['-C', bare, 'rev-parse', 'refs/heads/feat/pr-7'])).stdout.trim();
      assert.strictEqual(remoteShaAfterFail, remoteAdvancedSha, 'remote branch must not be overwritten');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('deliverRun blocks with clear message on nonFastForward without retrying, and links existing PR (created: false)', async () => {
    const h = makeHarness();
    try {
      const sha = 'a'.repeat(40);
      const ticket = h.tickets.create({
        id: 'gh-octo-api-pr-7',
        title: 'Fix bug',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
        target_branch: 'feat/x',
        source_pr_url: 'https://github.com/octo/api/pull/7',
      });

      // Case 1: nonFastForward -> blocked immediately (1 push attempt, no retries)
      const run1 = h.orch.createRun(ticket.id);
      h.runs.update(run1.id, { state: 'running', container_name: 'ctr-1' });
      let pushAttempts = 0;
      h.docker.exec = async () => ({ stdout: `head=${sha}\n`, stderr: '', exitCode: 0 });
      h.docker.injectStdin = async () => {
        pushAttempts++;
        return { stdout: '', stderr: 'runner-push: remote branch feat/x advanced (not fast-forward); bundle kept at /tmp/bond-delivery.bundle\n', exitCode: PUSH_EXIT.nonFastForward };
      };
      const blocked = await h.orch.deliverRun(run1.id);
      assert.strictEqual(blocked.state, 'blocked');
      assert.match(blocked.failure_reason || '', /not fast-forward/);
      assert.match(blocked.failure_reason || '', /bundle preserved/);
      assert.strictEqual(pushAttempts, 1, 'non-fast-forward must not retry');

      // Case 2: push succeeds and openPullRequest returns existing PR (created: false)
      const ticket2 = h.tickets.create({
        id: 'gh-octo-api-pr-8',
        title: 'Fix bug 2',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
        target_branch: 'feat/x2',
        source_pr_url: 'https://github.com/octo/api/pull/8',
      });
      const run2 = h.orch.createRun(ticket2.id);
      h.runs.update(run2.id, { state: 'running', container_name: 'ctr-2' });
      h.docker.injectStdin = async () => ({ stdout: 'ahead=2\n', stderr: '', exitCode: 0 });
      h.orch.github.openPullRequest = async () => ({
        number: 7,
        url: 'https://github.com/octo/api/pull/7',
        created: false,
      });
      const finished = await h.orch.deliverRun(run2.id);
      assert.strictEqual(finished.state, 'finished');
      assert.strictEqual(finished.pr_url, 'https://github.com/octo/api/pull/7');
      assert.strictEqual(finished.pr_number, 7);
      const prEvent = h.eventRepo.list({ runId: run2.id }).find((e) => e.type === 'run.pr_opened');
      assert.ok(prEvent, 'run.pr_opened event should be published');
      assert.strictEqual((prEvent.payload as { created?: boolean }).created, false);

      // Push barrier still refuses base branch
      assert.throws(() => assertPushTarget(ticket, ticket.repo_url, ticket.base_branch), PushNotAllowedError);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('prompt includes PR context when source_pr_url is set and stays identical for scratch tickets', async () => {
    const h = makeHarness();
    try {
      const prTicket = h.tickets.create({
        id: 'gh-octo-api-pr-7',
        title: 'Fix auth timeout',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
        target_branch: 'feat/auth-timeout',
        source_pr_url: 'https://github.com/octo/api/pull/7',
        story: 'PR #7: Fix auth timeout\nhttps://github.com/octo/api/pull/7\n\nIncrease timeout to 30s',
      });
      const prCmd = h.orch.agentCommandFor(prTicket).join(' ');
      assert.match(prCmd, /https:\/\/github\.com\/octo\/api\/pull\/7/);
      assert.match(prCmd, /Fix auth timeout/);
      assert.match(prCmd, /feat\/auth-timeout/);
      assert.match(prCmd, /Increase timeout to 30s/);

      const branchTicket = h.tickets.create({
        title: 'Continue wip',
        repo_url: 'https://github.com/octo/api.git',
        base_branch: 'main',
        target_branch: 'wip/y',
        source_pr_url: 'https://github.com/octo/api/tree/wip/y',
      });
      const branchCmd = h.orch.agentCommandFor(branchTicket).join(' ');
      assert.match(branchCmd, /wip\/y/);
      assert.match(branchCmd, /https:\/\/github\.com\/octo\/api\/tree\/wip\/y/);

      const scratchTicket = h.tickets.create({
        title: 'Scratch',
        repo_url: 'https://github.com/octo/api.git',
        story: 'Do something',
        prompt: 'Extra hint',
      });
      assert.deepStrictEqual(h.orch.agentCommandFor(scratchTicket), ['pi', 'Do something\n\nExtra hint']);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});
