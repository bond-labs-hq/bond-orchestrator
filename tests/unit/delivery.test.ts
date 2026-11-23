import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator, PushNotAllowedError } from '../../src/core/orchestrator.ts';
import { assertPushTarget, pullRequestBody } from '../../src/core/delivery.ts';
import { GitHubClient, parseGitHubRepo, type FetchLike } from '../../src/runner/github-client.ts';
import { agentStatusOf } from '../../src/runner/hc-client.ts';
import { loadConfig, type AppConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import type { Ticket } from '../../src/types.ts';

const TOKEN = 'gho_' + 'x'.repeat(36);
const HEAD_SHA = 'c'.repeat(40);

/** Docker double: scripted answers for the verify, commit and push steps; records calls. */
class DeliveryDocker extends DockerClient {
  execCalls: Array<{ command: string[]; user?: string }> = [];
  stdinCalls: Array<{ command: string[]; input: string; user?: string }> = [];
  verifyExit = 0;
  ahead = 1;
  pushExit = 0;
  workflows = 0;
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
      return { stdout: 'FAIL: 1 test', stderr: '', exitCode: this.verifyExit };
    }
    if (command.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: 1 };
    if (command[3] === 'runner-tree') return { stdout: 'tree=1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 };
    if (command[3] === 'bond-commit') return { stdout: `head=${HEAD_SHA}\n`, stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdinCalls.push({ command, input, user });
    if (command[3] === 'runner-push') {
      // Root's decisions (exercised for real in the sandbox e2e): nothing ahead -> 7,
      // workflows changed -> 8; else the push result.
      if (this.ahead === 0) return { stdout: 'runner-push: nothing to deliver', stderr: '', exitCode: 7 };
      if (this.workflows > 0) return { stdout: 'runner-push: the branch changes .github/workflows: .github/workflows/x.yml ', stderr: '', exitCode: 8 };
      return { stdout: '', stderr: '', exitCode: this.pushExit };
    }
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }
}

function fakeGitHub(calls: Array<{ url: string; method: string; auth: string; body: unknown }>, status = 201): GitHubClient {
  const f: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: status < 300,
      status,
      text: async () => JSON.stringify(status === 201 ? { number: 7, html_url: 'https://github.com/o/r/pull/7' } : { message: 'nope' }),
    };
  };
  return new GitHubClient(f, 'https://api.example.test');
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function setup(overrides: Partial<AppConfig> = {}, ghStatus = 201) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-delivery-'));
  cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const db = initDatabase(':memory:');
  const docker = new DeliveryDocker();
  const hc = new FakeHcClient();
  const ghCalls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential(TOKEN, 'octo');
  const orchestrator = new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    docker,
    loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, ...overrides }),
    undefined,
    hc,
    fakeGitHub(ghCalls, ghStatus)
  );
  return { orchestrator, docker, hc, ghCalls };
}

async function startedRun(o: Orchestrator, verify: string[] = ['npm test']) {
  const ticket = o.ticketRepo.create({
    id: 'tk1', title: 'Fix the thing', repo_url: 'https://github.com/o/r.git', verify_commands: verify, prompt: 'fix it',
  });
  const run = o.createRun(ticket.id);
  // skipClone: false needs a clone; the fake docker answers it.
  await o.startRun(run.id);
  return { ticket, runId: run.id };
}

function events(o: Orchestrator, runId: string) {
  return o.eventBus['eventRepo'].list({ runId }) as Array<{ type: string; payload: Record<string, unknown> }>;
}

describe('P4 delivery: push target guard (criterion 2)', () => {
  const ticket = {
    id: 't', repo_url: 'https://github.com/o/r.git', target_branch: 'feat/t', base_branch: 'main',
  } as Ticket;

  it('allows only the ticket branch on the ticket repo', () => {
    assert.doesNotThrow(() => assertPushTarget(ticket, 'https://github.com/o/r.git', 'feat/t'));
    assert.doesNotThrow(() => assertPushTarget(ticket, 'https://github.com/O/r', 'feat/t'));
    for (const [url, branch] of [
      ['https://github.com/o/other.git', 'feat/t'],
      ['https://github.com/evil/r.git', 'feat/t'],
      ['https://gitlab.com/o/r.git', 'feat/t'],
      ['https://github.com/o/r.git', 'main'],
      ['https://github.com/o/r.git', 'feat/other'],
      ['https://github.com/o/r.git', 'refs/heads/feat/t'],
      ['https://github.com/o/r.git', 'feat/t:main'],
    ]) {
      assert.throws(() => assertPushTarget(ticket, url, branch), PushNotAllowedError, `${url} ${branch}`);
    }
  });

  it('refuses a ticket whose branch is its base branch', () => {
    const { orchestrator } = setup();
    assert.throws(
      () => orchestrator.ticketRepo.create({ title: 'x', repo_url: 'https://github.com/o/r', target_branch: 'main' }),
      /must differ from base_branch/
    );
  });

  it('the orchestrator refuses a push to another repo or branch before running anything', async () => {
    const { orchestrator, docker } = setup();
    const { runId } = await startedRun(orchestrator);
    const before = docker.stdinCalls.length;
    await assert.rejects(() => orchestrator.pushRunBranch(runId, 'https://github.com/o/other.git', 'feat/tk1', 'a'.repeat(40)), PushNotAllowedError);
    await assert.rejects(() => orchestrator.pushRunBranch(runId, 'https://github.com/o/r.git', 'main', 'a'.repeat(40)), PushNotAllowedError);
    assert.strictEqual(docker.stdinCalls.length, before, 'no docker exec for a refused push');
  });
});

describe('P4 delivery pipeline (criteria 1, 3, 4)', () => {
  it('verifies, commits, pushes with the token on stdin only and opens the PR (finished, run.pr_opened)', async () => {
    const { orchestrator, docker, ghCalls } = setup();
    const { runId } = await startedRun(orchestrator);
    const p = orchestrator.deliverRun(runId);
    assert.strictEqual(orchestrator.runRepo.get(runId)!.state, 'verifying', 'verifying as soon as delivery starts');
    const final = await p;
    assert.strictEqual(final.state, 'finished');
    assert.strictEqual(final.pr_url, 'https://github.com/o/r/pull/7');
    assert.strictEqual(final.pr_number, 7);
    assert.strictEqual(orchestrator.ticketRepo.get('tk1')!.status, 'finished');

    const push = docker.stdinCalls.find((c) => c.command[3] === 'runner-push')!;
    assert.deepStrictEqual(push.command.slice(4), ['https://github.com/o/r.git', 'feat/tk1', '/tmp/bond-delivery.bundle', HEAD_SHA, 'main']);
    assert.strictEqual(push.user, undefined, 'push runs as root, out of the agent user reach');
    assert.strictEqual(push.input, `${TOKEN}\n`);
    const argv = JSON.stringify([...docker.execCalls.map((c) => c.command), ...docker.stdinCalls.map((c) => c.command)]);
    assert.ok(!argv.includes(TOKEN), 'token never in argv');

    assert.strictEqual(ghCalls.length, 1);
    assert.strictEqual(ghCalls[0].url, 'https://api.example.test/repos/o/r/pulls');
    assert.strictEqual(ghCalls[0].auth, `Bearer ${TOKEN}`);
    const body = ghCalls[0].body as { head: string; base: string; title: string; body: string };
    assert.deepStrictEqual([body.head, body.base, body.title], ['feat/tk1', 'main', 'Fix the thing']);
    assert.match(body.body, /fix it/);
    assert.match(body.body, /`npm test`: OK/);

    const ev = events(orchestrator, runId);
    const opened = ev.find((e) => e.type === 'run.pr_opened');
    assert.ok(opened, 'run.pr_opened published');
    assert.strictEqual(opened!.payload.pr_number, 7);
    assert.ok(!JSON.stringify(ev).includes(TOKEN), 'token not in events');
  });

  it('after N verification failures the run is blocked; under N it goes back to running and the agent is told', async () => {
    const { orchestrator, docker, hc } = setup({ maxVerifyFailures: 3 });
    docker.verifyExit = 1;
    const { runId } = await startedRun(orchestrator);
    for (let i = 1; i <= 2; i++) {
      const r = await orchestrator.deliverRun(runId);
      assert.strictEqual(r.state, 'running', `attempt ${i}`);
      assert.strictEqual(r.verify_failures, i);
    }
    assert.strictEqual(hc.sent.length, 2, 'the agent got each failure');
    assert.match(hc.sent[0].text, /npm test/);
    const blocked = await orchestrator.deliverRun(runId);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.failure_reason, 'verification_failed');
    assert.strictEqual(blocked.verify_failures, 3);
    assert.strictEqual(orchestrator.ticketRepo.get('tk1')!.status, 'blocked');
    assert.strictEqual(docker.stdinCalls.filter((c) => c.command[3] === 'runner-push').length, 0, 'nothing pushed');

    // Criterion 4: a nudge reaches the agent and the run is running again.
    await assert.rejects(() => orchestrator.nudgeRun(runId, '   '), /1 to 4000/);
    const nudged = await orchestrator.nudgeRun(runId, 'mira el test de fechas');
    assert.strictEqual(nudged.state, 'running');
    assert.strictEqual(nudged.verify_failures, 0);
    assert.strictEqual(hc.sent.at(-1)!.text, 'mira el test de fechas');
    assert.ok(events(orchestrator, runId).some((e) => e.type === 'agent.event' && e.payload.event === 'nudge'));

    docker.verifyExit = 0;
    assert.strictEqual((await orchestrator.deliverRun(runId)).state, 'finished');
  });

  it('a nudge to an agent that exited starts a new agent terminal with the message', async () => {
    // runnerLauncher 'pi' (P5): the default bond wrap is covered in launcher-bond.test.ts.
    const { orchestrator, docker, hc } = setup({ maxVerifyFailures: 1, runnerLauncher: 'pi' });
    docker.verifyExit = 1;
    const { runId } = await startedRun(orchestrator);
    const run = orchestrator.runRepo.get(runId)!;
    hc.terminalStates.set(run.hc_terminal!, { state: 'finished', status: null, exit_code: 0 });
    assert.strictEqual((await orchestrator.deliverRun(runId)).state, 'blocked');
    const nudged = await orchestrator.nudgeRun(runId, 'prueba otra vez');
    assert.strictEqual(nudged.hc_terminal, `${run.hc_machine}/t2`);
    assert.deepStrictEqual(hc.terminals.at(-1)!.argv, ['pi', 'prueba otra vez']);
  });

  it('nothing to deliver ends as failed/no_changes; a failed push or PR blocks the run with the reason', async () => {
    const a = setup();
    a.docker.ahead = 0;
    const r1 = await startedRun(a.orchestrator);
    const f = await a.orchestrator.deliverRun(r1.runId);
    assert.strictEqual(f.state, 'failed');
    assert.strictEqual(f.failure_reason, 'no_changes');

    const b = setup();
    b.docker.pushExit = 1;
    const r2 = await startedRun(b.orchestrator);
    const blocked = await b.orchestrator.deliverRun(r2.runId);
    assert.strictEqual(blocked.state, 'blocked');
    assert.match(String(blocked.failure_reason), /^delivery_failed: push of feat\/tk1 failed/);

    const c = setup({}, 403);
    const r3 = await startedRun(c.orchestrator);
    const blocked2 = await c.orchestrator.deliverRun(r3.runId);
    assert.strictEqual(blocked2.state, 'blocked');
    assert.match(String(blocked2.failure_reason), /GitHub refused the pull request: nope/);
  });

  it('a branch that changes .github/workflows is not pushed (review M4): blocked with the reason', async () => {
    const { orchestrator, docker } = setup();
    docker.workflows = 1;
    const { runId } = await startedRun(orchestrator);
    const r = await orchestrator.deliverRun(runId);
    assert.strictEqual(r.state, 'blocked');
    assert.match(String(r.failure_reason), /\.github\/workflows/);
  });

  it('the push output is masked before it is cut (review LOW-6)', async () => {
    const { orchestrator, docker } = setup();
    docker.pushExit = 1;
    docker.injectStdin = async (_c, command) =>
      command[3] === 'runner-push'
        ? { stdout: `${'line\n'.repeat(10)}remote: bad ${TOKEN} here\n`, stderr: '', exitCode: 1 }
        : { stdout: 'ok', stderr: '', exitCode: 0 };
    const { runId } = await startedRun(orchestrator);
    const r = await orchestrator.deliverRun(runId);
    assert.strictEqual(r.state, 'blocked');
    assert.ok(!String(r.failure_reason).includes(TOKEN.slice(0, 12)), String(r.failure_reason));
    assert.match(String(r.failure_reason), /\*\*\*/);
  });

  it('a failed agent notification after a verification failure blocks the run (review L6)', async () => {
    const { orchestrator, docker, hc } = setup();
    docker.verifyExit = 1;
    const { runId } = await startedRun(orchestrator);
    hc.sendText = async () => {
      throw new Error('hc down');
    };
    const r = await orchestrator.deliverRun(runId);
    assert.strictEqual(r.state, 'blocked');
    assert.match(String(r.failure_reason), /could not be told/);
  });

  it('a nudge is refused while a delivery is in progress (review L8)', async () => {
    const { orchestrator } = setup();
    const { runId } = await startedRun(orchestrator);
    const p = orchestrator.deliverRun(runId);
    await assert.rejects(() => orchestrator.nudgeRun(runId, 'hola'), /being verified or delivered/);
    await p;
  });

  it('only a running or verifying run can be delivered, and a running one only nudged or delivered once at a time', async () => {
    const { orchestrator } = setup();
    const ticket = orchestrator.ticketRepo.create({ title: 'x', repo_url: 'https://github.com/o/r' });
    const run = orchestrator.createRun(ticket.id);
    assert.throws(() => orchestrator.deliverRun(run.id), /Invalid state transition/);
    await assert.rejects(() => orchestrator.nudgeRun(run.id, 'hola'), /Only a blocked or running run/);
  });
});

describe('P4/P7 M-3 and M-1 in the periodic sweep (fakes)', () => {
  it('an agent that exits with 0 transitions to finished (no auto-delivery); with another code waits, keeping the run (E5)', async () => {
    const { orchestrator, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    const t = orchestrator.runRepo.get(runId)!.hc_terminal!;
    hc.terminalStates.set(t, { state: 'finished', status: null, exit_code: 0 });
    await orchestrator.reconcile({ boot: false });
    assert.strictEqual(orchestrator.deliveryOf(runId), undefined, 'delivery is not auto-started in P7');
    assert.strictEqual(orchestrator.runRepo.get(runId)!.state, 'finished');
    assert.ok(events(orchestrator, runId).some((e) => e.payload.event === 'agent.exited'));

    // In finished, delivery can be requested
    const delivery = orchestrator.deliverRun(runId);
    assert.strictEqual((await delivery).state, 'finished');
    assert.ok(events(orchestrator, runId).some((e) => e.payload.event === 'agent.exited'));

    const b = setup();
    const r2 = await startedRun(b.orchestrator);
    b.hc.terminalStates.set(b.orchestrator.runRepo.get(r2.runId)!.hc_terminal!, { state: 'finished', status: null, exit_code: 2 });
    await b.orchestrator.reconcile({ boot: false });
    const waiting = b.orchestrator.runRepo.get(r2.runId)!;
    assert.strictEqual(waiting.state, 'waiting', 'a closed or crashed agent does not tear the run down');
    assert.match(String(waiting.failure_reason), /El agente se cerró \(código 2\)/);
    assert.ok(waiting.container_name, 'the container is kept');
    // The waiting sweep leaves it waiting (no bounce back to running) on the next passes.
    await b.orchestrator.checkAgentWaiting();
    await b.orchestrator.checkAgentWaiting();
    assert.strictEqual(b.orchestrator.runRepo.get(r2.runId)!.state, 'waiting');
  });

  it('a live agent keeps the run running; a lost machine is added again', async () => {
    const { orchestrator, hc } = setup();
    const { runId } = await startedRun(orchestrator);
    const machine = orchestrator.runRepo.get(runId)!.hc_machine!;
    hc.machines.delete(machine);
    hc.added.length = 0;
    await orchestrator.reconcile({ boot: false });
    assert.deepStrictEqual(hc.added, [machine]);
    assert.strictEqual(orchestrator.runRepo.get(runId)!.state, 'running');
    await orchestrator.reconcile({ boot: false });
    assert.deepStrictEqual(hc.added, [machine], 'not added twice');
  });
});

describe('P4 helpers', () => {
  it('parses GitHub repo URLs and reads hc agent status in both shapes', () => {
    assert.deepStrictEqual(parseGitHubRepo('https://github.com/a/b.git'), { owner: 'a', repo: 'b' });
    assert.throws(() => parseGitHubRepo('https://example.com/a/b'));
    assert.strictEqual(agentStatusOf({ app: 'pi', state: 'working' }), 'working');
    assert.strictEqual(agentStatusOf('idle'), 'idle');
    assert.strictEqual(agentStatusOf(null), null);
  });

  it('the PR body carries the ticket summary', () => {
    const body = pullRequestBody(
      { id: 't', title: 'T', description: 'desc', prompt: 'do', agent: 'pi', target_branch: 'feat/t', base_branch: 'main' } as Ticket,
      { id: 'run-1' } as never,
      []
    );
    assert.match(body, /## T/);
    assert.match(body, /desc/);
    assert.match(body, /> do/);
    assert.match(body, /run-1/);
  });
});
