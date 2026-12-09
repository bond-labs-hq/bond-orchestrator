import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator, UnmergedBranchError } from '../../src/core/orchestrator.ts';
import { GitHubClient, type FetchLike } from '../../src/runner/github-client.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { validateGitHubIssueUrl, parseGitHubIssueUrl } from '../../src/types.ts';

const TOKEN = 'gho_' + 'x'.repeat(36);
const HEAD_SHA = 'd'.repeat(40);

class P7Docker extends DockerClient {
  execCalls: Array<{ command: string[]; user?: string }> = [];
  stdinCalls: Array<{ command: string[]; input: string; user?: string }> = [];
  execStreamCalls: Array<{
    container: string;
    command: string[];
    user?: string;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
  }> = [];
  filesWritten: Map<string, string> = new Map();
  lastStartOptions?: ContainerStartOptions;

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
  override async listManagedNetworks() {
    return [];
  }
  override async stopAndRemoveContainer() {
    return 1;
  }
  override async removeNetwork() {}
  async writeFile(_container: string, filePath: string, content: string | Buffer): Promise<void> {
    this.filesWritten.set(filePath, content.toString());
  }
  execHandler?: (container: string, command: string[], user?: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  override async exec(c: string, command: string[], user?: string) {
    this.execCalls.push({ command, user });
    if (this.execHandler) return this.execHandler(c, command, user);
    if (command[3] === 'bond-commit') return { stdout: `head=${HEAD_SHA}\n`, stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdinCalls.push({ command, input, user });
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override execStream(container: string, command: string[], user?: string) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const entry = { container, command, user, stdout, stderr, killed: false };
    this.execStreamCalls.push(entry);
    let resolveDone!: (code: number | null) => void;
    const done = new Promise<number | null>((r) => {
      resolveDone = r;
    });
    return {
      stdout,
      stderr,
      done,
      kill: () => {
        entry.killed = true;
        stdout.end();
        stderr.end();
        resolveDone(0);
      },
    };
  }
}

function fakeGitHubClient(options: {
  issue?: { title: string; body: string } | null;
  remoteExists?: boolean;
  merged?: boolean;
  prUrl?: string;
  prNumber?: number;
}): { client: GitHubClient; deletedBranches: string[]; openedPrs: string[] } {
  const deletedBranches: string[] = [];
  const openedPrs: string[] = [];

  const f: FetchLike = async (url, init) => {
    const method = init?.method || 'GET';
    const parsedUrl = new URL(url);

    // Issue get: /repos/:owner/:repo/issues/:num
    if (parsedUrl.pathname.includes('/issues/')) {
      if (options.issue) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            title: options.issue!.title,
            body: options.issue!.body,
            html_url: url,
          }),
        };
      }
      return { ok: false, status: 404, text: async () => '{"message":"Not Found"}' };
    }

    // Branch get: /repos/:owner/:repo/branches/:branch
    if (method === 'GET' && parsedUrl.pathname.includes('/branches/')) {
      if (options.remoteExists ?? true) {
        return { ok: true, status: 200, text: async () => '{"name":"feat/tk"}' };
      }
      return { ok: false, status: 404, text: async () => '{"message":"Branch not found"}' };
    }

    // Compare: /repos/:owner/:repo/compare/:base...:head
    if (method === 'GET' && parsedUrl.pathname.includes('/compare/')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          status: options.merged ? 'identical' : 'ahead',
          ahead_by: options.merged ? 0 : 2,
        }),
      };
    }

    // Delete ref: DELETE /repos/:owner/:repo/git/refs/heads/:branch
    if (method === 'DELETE' && parsedUrl.pathname.includes('/git/refs/heads/')) {
      const branch = decodeURIComponent(parsedUrl.pathname.split('/git/refs/heads/')[1]);
      deletedBranches.push(branch);
      return { ok: true, status: 204, text: async () => '' };
    }

    // PR open: POST /repos/:owner/:repo/pulls
    if (method === 'POST' && parsedUrl.pathname.endsWith('/pulls')) {
      openedPrs.push(url);
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({
          number: options.prNumber ?? 42,
          html_url: options.prUrl ?? 'https://github.com/o/r/pull/42',
        }),
      };
    }

    return { ok: true, status: 200, text: async () => '{}' };
  };

  return {
    client: new GitHubClient(f, 'https://api.example.test'),
    deletedBranches,
    openedPrs,
  };
}

describe('P7 Phase 7: Five states flow, issue registration, bond-app pr and card deletion', () => {
  let cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const c of cleanups) {
      try { c(); } catch {}
    }
    cleanups = [];
  });

  function setup(ghOptions: Parameters<typeof fakeGitHubClient>[0] = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p7-test-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const db = initDatabase(path.join(dir, 'test.db'));
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);
    const docker = new P7Docker();
    const hc = new FakeHcClient();
    const config = loadConfig({ dbPath: path.join(dir, 'test.db'), dataDir: dir });
    const gh = fakeGitHubClient(ghOptions);

    settingsRepo.setGitHubCredential(TOKEN, 'user1');

    const orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      docker,
      config,
      undefined,
      hc,
      gh.client
    );

    return { orchestrator, ticketRepo, runRepo, docker, hc, gh, dir };
  }

  it('validates and parses GitHub issue URLs correctly', () => {
    assert.strictEqual(validateGitHubIssueUrl('https://github.com/org/repo/issues/123'), true);
    assert.strictEqual(validateGitHubIssueUrl('https://github.com/org-team/my.repo/issues/1#issuecomment-99'), true);
    assert.strictEqual(validateGitHubIssueUrl('http://github.com/org/repo/issues/1'), false);
    assert.strictEqual(validateGitHubIssueUrl('https://gitlab.com/org/repo/issues/1'), false);
    assert.strictEqual(validateGitHubIssueUrl('https://github.com/org/repo/pull/1'), false);
    assert.strictEqual(validateGitHubIssueUrl('not a url'), false);

    const parsed = parseGitHubIssueUrl('https://github.com/alice/project/issues/42#foo');
    assert.deepStrictEqual(parsed, {
      owner: 'alice',
      repo: 'project',
      issueNumber: 42,
      repoUrl: 'https://github.com/alice/project.git',
    });
    assert.throws(() => parseGitHubIssueUrl('https://github.com/bad/url'));
  });

  it('registration: fetches GitHub issue story on startRun and injects into agent command', async () => {
    const { orchestrator, ticketRepo, runRepo, docker } = setup({
      issue: { title: 'User authentication bug', body: 'When logging in with oauth, session expires.' },
    });

    const ticket = ticketRepo.create({
      title: 'Fix auth',
      agent: 'pi',
      repo_url: 'https://github.com/o/r',
      issue_url: 'https://github.com/o/r/issues/10',
    });
    assert.strictEqual(ticket.issue_url, 'https://github.com/o/r/issues/10');
    assert.strictEqual(ticket.story, null);

    const run = orchestrator.createRun(ticket.id);
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });

    assert.strictEqual(started.state, 'running');
    const updatedTicket = ticketRepo.get(ticket.id)!;
    assert.strictEqual(updatedTicket.story, 'User authentication bug\n\nWhen logging in with oauth, session expires.');

    // Check that bond-app PR channel config, long-lived FIFO execStream, and script were installed (no unix socket mount)
    assert.ok(!docker.lastStartOptions?.extraMounts?.some((b) => b.includes('/var/run/bond-app')));

    const prEnvCall = docker.stdinCalls.find((c) => c.command[2]?.includes('/var/run/bond-app/pr.env'));
    assert.ok(prEnvCall, 'pr.env must be injected via stdin');
    assert.ok(prEnvCall.command[2]?.includes('chmod 0600 /var/run/bond-app/pr.env'));
    assert.ok(!prEnvCall.input.includes('BOND_APP_PR_URL'), 'pr.env must not include any URL');
    assert.match(prEnvCall.input, /^BOND_APP_PR_TOKEN=[a-f0-9]{64}\n$/);

    assert.strictEqual(docker.execStreamCalls.length, 1, 'long-lived FIFO execStream must be started');
    assert.strictEqual(docker.execStreamCalls[0].user, 'root');
    assert.ok(docker.execStreamCalls[0].command[2]?.includes('mkfifo -m 0600 "$FIFO"'));

    // Check that /usr/local/bin/bond-app was written to container via injectStdin
    const scriptCall = docker.stdinCalls.find((c) => c.command[2]?.includes('/usr/local/bin/bond-app'));
    assert.ok(scriptCall);
    // The channel's folder: the container's unless the run sets it («Sin contenedor»).
    assert.ok(scriptCall.input.includes('BOND_APP_RUN_DIR="${BOND_APP_RUN_DIR:-/var/run/bond-app}"'));
    assert.ok(scriptCall.input.includes('FIFO="$BOND_APP_RUN_DIR/pr.fifo"'));
    assert.ok(scriptCall.input.includes('PR_ENV="$BOND_APP_RUN_DIR/pr.env"'));
    assert.ok(scriptCall.input.includes('bond-app pr takes no parameters'));

    // Check that ticket.story is included in agent command
    const agentCmd = orchestrator.agentCommandFor(updatedTicket).join(' ');
    assert.ok(agentCmd.includes('User authentication bug'));
    assert.ok(agentCmd.includes('When logging in with oauth'));
  });

  it('registration: invalid or inaccessible issue transitions run to blocked (Waiting)', async () => {
    const { orchestrator, ticketRepo, runRepo } = setup({ issue: null }); // 404

    const ticket = ticketRepo.create({
      title: 'Fix issue',
      repo_url: 'https://github.com/o/r',
      issue_url: 'https://github.com/o/r/issues/999',
    });

    const run = orchestrator.createRun(ticket.id);
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });

    assert.strictEqual(started.state, 'blocked');
    assert.ok(started.failure_reason?.startsWith('issue_inaccessible'));
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'blocked');
  });

  it('hub analysis agent failure fails closed to blocked (Criterion 2 bug fix from P5)', async () => {
    const { orchestrator, ticketRepo, runRepo } = setup();

    const ticket = ticketRepo.create({
      title: 'Hub ticket',
      repos: [{ url: 'https://github.com/o/a.git' }, { url: 'https://github.com/o/b.git' }],
    });

    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, { state: 'analyzing', container_name: 'test-ctr' });

    // Mock hub session to return error when hub analysis agent runs
    (orchestrator as unknown as Record<string, unknown>).hubSessionOf = () => ({
      sync: async () => null,
      check: async () => ({ failures: [], warnings: [] }),
      readHubToml: async () => ({ name: 'hub', repos: [] }),
      runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      missingAgents: async () => [],
      makePrivateDir: async () => {},
      removeDir: async () => {},
      runAgent: async () => ({ stdout: '', stderr: 'fatal error: crash', exitCode: 1 }),
      close: async () => {},
    });

    const analysis = await orchestrator.analyzeHub(run.id);
    assert.strictEqual(analysis.status, 'gaps');
    assert.ok(analysis.gaps.some((g) => g.kind === 'agent_not_ready' && g.message.includes('falló')));
  });

  it('sweep transitions agent exit code 0 to finished without auto-delivery (Criterion 3)', async () => {
    const { orchestrator, ticketRepo, runRepo, hc } = setup();

    const ticket = ticketRepo.create({ title: 'Task', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(started.state, 'running');

    // Simulate agent exiting with 0 in hc
    hc.terminalStates.set(started.hc_terminal!, { state: 'finished', status: null, exit_code: 0 });
    await orchestrator.reconcile({ boot: false });

    // In P7, run transitions to finished, NO auto delivery
    const finishedRun = runRepo.get(run.id)!;
    assert.strictEqual(finishedRun.state, 'finished');
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'finished');
    assert.strictEqual(orchestrator.deliveryOf(run.id), undefined, 'no delivery started automatically');
  });

  it('bond-app pr: delivers run from finished state, keeping container alive', async () => {
    const { orchestrator, ticketRepo, runRepo, docker, gh } = setup({
      prUrl: 'https://github.com/o/r/pull/101',
      prNumber: 101,
    });

    const ticket = ticketRepo.create({ title: 'Deliver me', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    runRepo.update(run.id, { state: 'finished' });

    // In finished state, delivery can be requested
    const delivered = await orchestrator.deliverRun(run.id);
    assert.strictEqual(delivered.state, 'finished');
    assert.strictEqual(delivered.pr_url, 'https://github.com/o/r/pull/101');
    assert.strictEqual(delivered.pr_number, 101);
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'finished');
    assert.strictEqual(gh.openedPrs.length, 1);
  });

  it('deleteTicket: deletes container, worktrees, branches and guards unmerged remote branches (Criterion 6)', async () => {
    const { orchestrator, ticketRepo, runRepo, gh } = setup({
      remoteExists: true,
      merged: false, // unmerged!
    });

    const ticket = ticketRepo.create({ title: 'Ticket to delete', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    runRepo.update(run.id, { state: 'finished' });

    // 1. Delete preview shows unmerged remote branch
    const preview = await orchestrator.getDeletePreview(ticket.id);
    assert.strictEqual(preview.ticket_id, ticket.id);
    assert.strictEqual(preview.remote_branches.length, 1);
    assert.strictEqual(preview.remote_branches[0].merged, false);

    // 2. deleteTicket with force: false throws UnmergedBranchError
    await assert.rejects(
      () => orchestrator.deleteTicket(ticket.id, { force: false }),
      (err: unknown) => {
        assert.ok(err instanceof UnmergedBranchError);
        assert.strictEqual(err.branch, ticket.target_branch);
        return true;
      }
    );
    assert.strictEqual(ticketRepo.get(ticket.id) !== null, true, 'ticket still exists');
    assert.strictEqual(gh.deletedBranches.length, 0, 'remote branch was NOT deleted');

    // 3. deleteTicket with force: true succeeds and deletes remote branch
    await orchestrator.deleteTicket(ticket.id, { force: true });
    assert.strictEqual(ticketRepo.get(ticket.id), null, 'ticket was deleted');
    assert.strictEqual(runRepo.get(run.id), null, 'run was deleted');
    assert.strictEqual(gh.deletedBranches.length, 1, 'remote branch was deleted on GitHub');
    assert.strictEqual(gh.deletedBranches[0], ticket.target_branch);
  });

  it('deleteTicket: fail-closed if GitHub API check throws during merge status check', async () => {
    const { orchestrator, ticketRepo, runRepo, gh } = setup({
      remoteExists: true,
      merged: false,
    });
    // Make isBranchMerged throw an error (simulating network failure or 500)
    gh.client.isBranchMerged = async () => { throw new Error('GitHub API network error'); };

    const ticket = ticketRepo.create({ title: 'Fail-closed ticket', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    runRepo.update(run.id, { state: 'finished' });

    // Preview treats error as unmerged/requires_force
    const preview = await orchestrator.getDeletePreview(ticket.id);
    assert.strictEqual(preview.requires_force, true);

    // deleteTicket fails closed: throws UnmergedBranchError instead of deleting
    await assert.rejects(
      () => orchestrator.deleteTicket(ticket.id, { force: false }),
      (err: unknown) => {
        assert.ok(err instanceof UnmergedBranchError);
        return true;
      }
    );
    assert.strictEqual(gh.deletedBranches.length, 0, 'branch was protected from deletion');
  });

  it('checkAgentWaiting (Criterion 3): single-repo run moves running <-> waiting based on hc status', async () => {
    const { orchestrator, ticketRepo, runRepo, hc } = setup();
    const ticket = ticketRepo.create({ title: 'Single repo agent', repo_url: 'https://github.com/o/r', agent: 'pi' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 0. Agent is idle before receiving first prompt (turn 0): stays running
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'idle', exit_code: null, turn: 0 });
    const initialRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(initialRuns, []);
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 1. Terminal status becomes 'blocked': transitions running -> waiting
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'blocked', exit_code: null, turn: 0 });
    const waitingRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(waitingRuns, [run.id]);
    const waitingRun = runRepo.get(run.id)!;
    assert.strictEqual(waitingRun.state, 'waiting');
    assert.strictEqual(waitingRun.failure_reason, 'Esperando respuesta: pi');
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'waiting');

    // 2. Terminal status is no longer 'blocked': transitions waiting -> running
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'working', exit_code: null, turn: 0 });
    const resumedRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(resumedRuns, [run.id]);
    const resumedRun = runRepo.get(run.id)!;
    assert.strictEqual(resumedRun.state, 'running');
    assert.strictEqual(resumedRun.failure_reason, undefined);
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'running');

    // 3. Agent asks a question in text and completes first turn (turn 1, idle): transitions to waiting
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'idle', exit_code: null, turn: 1 });
    const turnWaitingRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(turnWaitingRuns, [run.id]);
    assert.strictEqual(runRepo.get(run.id)!.state, 'waiting');
    assert.strictEqual(runRepo.get(run.id)!.failure_reason, 'Esperando respuesta: pi');

    // 4. User answers via nudge or typing: agent becomes working -> transitions back to running
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'working', exit_code: null, turn: 1 });
    const turnResumedRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(turnResumedRuns, [run.id]);
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 5. Agent finishes turn and reports 'done' (turn 2, done): transitions to waiting
    hc.terminalStates.set(runRepo.get(run.id)!.hc_terminal!, { state: 'live', status: 'done', exit_code: null, turn: 2 });
    const doneWaitingRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(doneWaitingRuns, [run.id]);
    assert.strictEqual(runRepo.get(run.id)!.state, 'waiting');
  });

  it('checkAgentWaiting (Criterion 3): hub run moves running <-> waiting based on herdr agent list', async () => {
    const { orchestrator, ticketRepo, runRepo, docker } = setup();
    const ticket = ticketRepo.create({
      title: 'Hub team waiting',
      repos: [{ url: 'https://github.com/o/r1' }, { url: 'https://github.com/o/r2' }],
      agent: 'pi',
      team_engine: 'herdr',
    });
    assert.strictEqual(ticket.mode, 'hub');
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'bond-app-hub-test',
      container_id: 'ctr-hub-test',
    });
    ticketRepo.updateStatus(ticket.id, 'running');
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 0. Agents are idle before prompt (completion_seq: 0): stays running
    let agentListResponse: any = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { name: 'frontend', agent: 'pi', agent_status: 'idle', completion_seq: 0, pane_id: 'w1:p1' },
          { name: 'backend', agent: 'pi', agent_status: 'idle', completion_seq: 0, pane_id: 'w1:p2' },
        ],
      },
    };
    docker.exec = async (_c: string, cmd: string[], user?: string) => {
      docker.execCalls.push({ command: cmd, user });
      if (cmd.join(' ') === 'herdr agent list') {
        return { stdout: JSON.stringify(agentListResponse), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const initialRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(initialRuns, []);
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 1. One agent waiting, another working: stays running (criterion 9: any working -> Running)
    agentListResponse = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { name: 'frontend', agent: 'pi', agent_status: 'idle', completion_seq: 1, pane_id: 'w1:p1' },
          { name: 'backend', agent: 'pi', agent_status: 'working', completion_seq: 0, pane_id: 'w1:p2' },
        ],
      },
    };
    const stillRunning = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(stillRunning, []);
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 2. Both agents are now waiting: transitions running -> waiting (criterion 9: all waiting -> Waiting)
    agentListResponse = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { name: 'frontend', agent: 'pi', agent_status: 'idle', completion_seq: 1, pane_id: 'w1:p1' },
          { name: 'backend', agent: 'pi', agent_status: 'done', completion_seq: 1, pane_id: 'w1:p2' },
        ],
      },
    };
    const waitingRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(waitingRuns, [run.id]);
    const waitingRun = runRepo.get(run.id)!;
    assert.strictEqual(waitingRun.state, 'waiting');
    assert.strictEqual(waitingRun.failure_reason, 'Esperando respuesta: frontend, backend');
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'waiting');

    // 3. Every agent is working again: sweep transitions waiting -> running
    agentListResponse = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { name: 'frontend', agent: 'pi', agent_status: 'working', completion_seq: 1, pane_id: 'w1:p1' },
          { name: 'backend', agent: 'pi', agent_status: 'working', completion_seq: 1, pane_id: 'w1:p2' },
        ],
      },
    };
    const resumedRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(resumedRuns, [run.id]);
    const resumedRun = runRepo.get(run.id)!;
    assert.strictEqual(resumedRun.state, 'running');
    assert.strictEqual(resumedRun.failure_reason, undefined);
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'running');

    // 4. Hub leader waiting in hub root: names "hub leader" in Waiting reason
    agentListResponse = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { agent: 'pi', agent_status: 'idle', completion_seq: 1, pane_id: 'w1:p1', cwd: '/workspace/hub' },
        ],
      },
    };
    const leaderWaitingRuns = await orchestrator.checkAgentWaiting();
    assert.deepStrictEqual(leaderWaitingRuns, [run.id]);
    const leaderRun = runRepo.get(run.id)!;
    assert.strictEqual(leaderRun.state, 'waiting');
    assert.strictEqual(leaderRun.failure_reason, 'Esperando respuesta: hub leader');

    // 5. Hub leader and repo agent both waiting: names both
    agentListResponse = {
      id: 'cli:agent:list',
      result: {
        agents: [
          { agent: 'pi', agent_status: 'idle', completion_seq: 1, pane_id: 'w1:p1', cwd: '/workspace/hub' },
          { name: 'backend', agent: 'pi', agent_status: 'done', completion_seq: 1, pane_id: 'w1:p2', cwd: '/workspace/hub/repos/backend' },
        ],
      },
    };
    await orchestrator.checkAgentWaiting();
    const bothWaitingRun = runRepo.get(run.id)!;
    assert.strictEqual(bothWaitingRun.state, 'waiting');
    assert.strictEqual(bothWaitingRun.failure_reason, 'Esperando respuesta: hub leader, backend');

    // M-4: nudgeRun sends reply ONLY to the waiting agent (leader first), not broadcasting to all panes
    docker.execCalls = [];
    await orchestrator.nudgeRun(run.id, 'Respuesta del usuario');
    const sendCalls = docker.execCalls.filter((c) => c.command[0] === 'herdr' && c.command[1] === 'pane' && c.command[2] === 'send-text');
    assert.strictEqual(sendCalls.length, 1, 'sent to exactly one waiting agent pane');
    assert.strictEqual(sendCalls[0].command[3], 'w1:p1', 'sent to the leader pane w1:p1');
    assert.strictEqual(sendCalls[0].command[4], 'Respuesta del usuario\n');
  });

  it('finishRun & POST /api/v1/runs/:id/finish: marks running or waiting run as finished', async () => {
    const { orchestrator, ticketRepo, runRepo } = setup();
    const server = createServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => server.close());

    const ticket = ticketRepo.create({ title: 'Finish test', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(runRepo.get(run.id)!.state, 'running');

    // 1. finishRun on running run
    const finished = await orchestrator.finishRun(run.id);
    assert.strictEqual(finished.state, 'finished');
    assert.ok(finished.finished_at);
    assert.strictEqual(ticketRepo.get(ticket.id)!.status, 'finished');

    // 2. finishRun on waiting run
    const ticket2 = ticketRepo.create({ title: 'Finish waiting test', repo_url: 'https://github.com/o/r' });
    const run2 = orchestrator.createRun(ticket2.id);
    await orchestrator.startRunForTest(run2.id, { skipClone: true });
    runRepo.update(run2.id, { state: 'waiting' });
    const finished2 = await orchestrator.finishRun(run2.id);
    assert.strictEqual(finished2.state, 'finished');

    // 3. finishRun on already finished run throws
    await assert.rejects(() => orchestrator.finishRun(run2.id), /Only a running or waiting run/);

    // 4. API endpoint POST /api/v1/runs/:id/finish
    const ticket3 = ticketRepo.create({ title: 'Finish API test', repo_url: 'https://github.com/o/r' });
    const run3 = orchestrator.createRun(ticket3.id);
    await orchestrator.startRunForTest(run3.id, { skipClone: true });

    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/${run3.id}/finish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as any;
    assert.strictEqual(body.state, 'finished');
    assert.strictEqual(runRepo.get(run3.id)!.state, 'finished');

    // Unknown run returns 404
    const res404 = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/unknown-run/finish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res404.status, 404);
  });

  it('MEDIUM-3 & L-1: socket server recreation, reregistration of waiting/finished runs, and network preview name', async () => {
    const { orchestrator, ticketRepo, runRepo, hc, docker } = setup();
    const ticket = ticketRepo.create({ title: 'Reconciliation ticket', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });
    runRepo.update(run.id, { state: 'finished' });

    // L-1: Delete preview reports bond-net-<runId>
    const preview = await orchestrator.getDeletePreview(ticket.id);
    assert.strictEqual(preview.network, `bond-net-${run.id}`);

    // MEDIUM-3: reregisterLostMachines includes 'finished' and 'waiting' runs
    const machine = runRepo.get(run.id)!.hc_machine!;
    hc.machines.delete(machine);
    const reregistered = await orchestrator.reregisterLostMachines();
    assert.ok(reregistered.includes(run.id), 'finished run machine was reregistered in hc');

    // MEDIUM-3 / D6-rev: ensureRunPrWatcher recreates FIFO watcher, rejects bad token, delivers on valid token, and kills on teardown
    const watcherBefore = docker.execStreamCalls[0];
    assert.ok(watcherBefore);
    // Simulate orchestrator restart by stopping watchers and calling ensureRunPrWatcher again
    await orchestrator.stop();
    assert.strictEqual(watcherBefore.killed, true);

    const { token } = await orchestrator.ensureRunPrWatcher(run.id, runRepo.get(run.id)!.container_name!);
    assert.match(token, /^[a-f0-9]{64}$/);
    const watcher = docker.execStreamCalls[1];
    assert.ok(watcher);

    const prevStdinCount = docker.stdinCalls.length;
    // Wrong token must be ignored (no result written)
    watcher.stdout.write(`wrong-token req-bad\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(docker.stdinCalls.length, prevStdinCount);

    // Valid token triggers deliverRun and writes /var/run/bond-app/pr-<reqId>.json via stdin (0600, runner)
    watcher.stdout.write(`${token} req-123\n`);
    await new Promise((r) => setTimeout(r, 50));
    const resCall = docker.stdinCalls.slice(prevStdinCount).find((c) => c.command[2]?.includes('/var/run/bond-app/pr-req-123.json'));
    assert.ok(resCall, 'deliverRun result must be written via injectStdin');
    assert.ok(resCall.command[2]?.includes('chmod 0600'));
    assert.ok(resCall.command[2]?.includes('chown runner:runner'));
    const parsed = JSON.parse(resCall.input);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.pr_url, 'https://github.com/o/r/pull/42');

    await orchestrator.teardownRunResources(run.id);
    assert.strictEqual(watcher.killed, true);
  });

  it('criterion 8: getRunTeamStatus and GET /api/v1/runs/:id/team-status', async () => {
    const fakeRows = [
      {
        branch: 'feat/p7-ticket',
        path: '/workspace/hub/repos/repo-a',
        state: 'trabajando',
        ahead: 2,
        files: ['file1.ts', 'file2.ts'],
        dirty: 0,
        integrated: false,
        repo: 'repo-a',
        agent: { name: 'kevin', kind: 'agy', status: 'working', pane: 'w1:p2' },
      },
      {
        branch: 'feat/p7-ticket',
        path: '/workspace/hub/repos/repo-b',
        state: 'bloqueado',
        ahead: 0,
        files: [],
        dirty: 0,
        integrated: false,
        repo: 'repo-b',
        agent: { name: 'stuart', kind: 'agy', status: 'blocked', pane: 'w1:p3', question: 'Confirm deploy?' },
      },
    ];

    const { orchestrator, ticketRepo, runRepo, docker } = setup();
    docker.execHandler = async (_ctr, cmd) => {
      const fullCmd = Array.isArray(cmd) ? cmd.join(' ') : String(cmd);
      if (fullCmd.includes('bond team status --json')) {
        return { stdout: JSON.stringify(fakeRows), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const server = createServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => server.close());

    const ticket = ticketRepo.create({ title: 'Hub team status ticket', repo_url: 'https://github.com/o/r', team_engine: 'herdr' });
    const run = orchestrator.createRun(ticket.id);
    await orchestrator.startRunForTest(run.id, { skipClone: true });

    // 1. Direct call on orchestrator
    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 2);
    assert.strictEqual(status[0].repo, 'repo-a');
    assert.strictEqual(status[0].state, 'trabajando');
    assert.strictEqual(status[0].agent?.name, 'kevin');
    assert.strictEqual(status[1].agent?.question, 'Confirm deploy?');

    // 2. HTTP API GET /api/v1/runs/:id/team-status
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/${run.id}/team-status`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as any[];
    assert.strictEqual(body.length, 2);
    assert.strictEqual(body[0].ahead, 2);
    assert.strictEqual(body[1].state, 'bloqueado');

    // 3. Unknown run returns 404
    const res404 = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/unknown-run/team-status`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res404.status, 404);

    // 4. Hub ticket includes hub leader first with status and question
    docker.execHandler = async (_ctr, cmd) => {
      const fullCmd = Array.isArray(cmd) ? cmd.join(' ') : String(cmd);
      if (fullCmd.includes('bond team status --json')) {
        return { stdout: JSON.stringify(fakeRows), stderr: '', exitCode: 0 };
      }
      if (fullCmd.includes('herdr agent list')) {
        return {
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  pane_id: 'w1:p1',
                  cwd: '/workspace/hub',
                  agent: 'pi',
                  agent_status: 'idle',
                  completion_seq: 1,
                  question: { text: '¿Proceder con la tarea vertical?' },
                },
              ],
            },
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };

    const hubTicket = ticketRepo.create({
      title: 'Hub Ticket with Leader',
      repos: [{ url: 'https://github.com/o/ra' }, { url: 'https://github.com/o/rb' }],
      agent: 'pi',
      team_engine: 'herdr',
    });
    const hubRun = orchestrator.createRun(hubTicket.id);
    runRepo.update(hubRun.id, {
      state: 'running',
      container_name: 'bond-app-hub-leader-test',
      container_id: 'ctr-hub-leader-test',
    });
    ticketRepo.updateStatus(hubTicket.id, 'running');

    const hubStatus = await orchestrator.getRunTeamStatus(hubRun.id);
    assert.strictEqual(hubStatus.length, 3);
    assert.strictEqual(hubStatus[0].agent?.name, 'hub leader');
    assert.strictEqual(hubStatus[0].repo, 'orquestador');
    assert.strictEqual(hubStatus[0].state, 'bloqueado');
    assert.strictEqual(hubStatus[0].agent?.status, 'en espera');
    assert.strictEqual(hubStatus[0].agent?.question, '¿Proceder con la tarea vertical?');
    assert.strictEqual(hubStatus[0].agent?.pane, 'w1:p1');
    assert.strictEqual(hubStatus[1].repo, 'repo-a');
    assert.strictEqual(hubStatus[2].repo, 'repo-b');
  });
});
