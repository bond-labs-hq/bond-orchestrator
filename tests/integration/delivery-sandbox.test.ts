import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, PushNotAllowedError } from '../../src/core/orchestrator.ts';
import { loadConfig, type AppConfig } from '../../src/config.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

const execFileAsync = promisify(execFile);

/**
 * P4 end to end against a PRIVATE test repo (criteria 1-4, 6 and 7). It pushes branches
 * and opens pull requests there, so it only runs when BOND_APP_E2E_SANDBOX names that repo
 * (`owner/repo`); never against a real one. It uses the host's gh session as the stored
 * GitHub credential (D20) and, for criteria 6-7, pi with the self-hosted provider
 * `llamaswap` (0 USD). Every PR it opens is closed and every branch it pushes is deleted.
 */
const SANDBOX = process.env.BOND_APP_E2E_SANDBOX || '';
const skip = !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(SANDBOX) && 'set BOND_APP_E2E_SANDBOX=owner/repo (a private test repo) to run';

// gh needs the user's own XDG config (its login); the hc sandbox below replaces those
// variables for this process, so gh runs with the environment from before it.
const ghEnv = { ...process.env };
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { timeout: 60_000, env: ghEnv });
  return stdout;
}

const pushedBranches = new Set<string>();

async function cleanupBranch(branch: string): Promise<void> {
  const owner = SANDBOX.split('/')[0];
  try {
    const prs = JSON.parse(
      await gh(['api', `repos/${SANDBOX}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`])
    ) as Array<{ number: number }>;
    for (const pr of prs) {
      await gh(['api', '-X', 'PATCH', `repos/${SANDBOX}/pulls/${pr.number}`, '-f', 'state=closed']);
    }
  } catch {
    // ignore
  }
  try {
    await gh(['api', '-X', 'DELETE', `repos/${SANDBOX}/git/refs/heads/${branch}`]);
  } catch {
    // not there: fine
  }
}

async function remoteBranches(): Promise<string[]> {
  const list = JSON.parse(await gh(['api', `repos/${SANDBOX}/branches?per_page=100`])) as Array<{ name: string }>;
  return list.map((b) => b.name);
}

function makeOrchestrator(tempDir: string, instanceId: string, overrides: Partial<AppConfig>, token: string) {
  const db = initDatabase(':memory:');
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential(token, SANDBOX.split('/')[0]);
  return new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    new DockerClient(),
    loadConfig({ dbPath: ':memory:', dataDir: tempDir, instanceId, reconcileIntervalMs: 0, ...overrides })
  );
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, stepMs = 500): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

describe('Integration: delivery to a private test repo (P4 criteria 1-4)', { skip }, () => {
  let orchestrator: Orchestrator;
  let tempDir: string;
  let token: string;
  let runId: string | null = null;
  const stamp = Date.now();
  const ticketId = `p4e2e-${stamp}-a`;
  const branch = `feat/${ticketId}`;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p4-e2e-'));
    token = (await gh(['auth', 'token'])).trim();
    orchestrator = makeOrchestrator(tempDir, `test-p4e2e-${stamp}`, { agentCommand: ['bash'], maxVerifyFailures: 3 }, token);
    pushedBranches.add(branch);
    pushedBranches.add(`${branch}-evil`);
  });

  after(async () => {
    if (runId) {
      try {
        await orchestrator.cancelRun(runId);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    for (const b of pushedBranches) await cleanupBranch(b);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('blocks after 3 failed verifications, a nudge reaches the agent, and the delivery pushes only feat/<ticket> and opens the PR', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: ticketId,
      title: `P4 e2e ${stamp}: entrega con verificación`,
      description: 'Ticket de prueba de bond-app P4 (se cierra solo).',
      prompt: 'Crea DONE.md',
      repo_url: `https://github.com/${SANDBOX}.git`,
      verify_commands: ['test -f DONE.md'],
    });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;
    const started = await orchestrator.startRun(run.id);
    assert.strictEqual(started.state, 'running');
    const ctr = started.container_name!;
    const docker = orchestrator.dockerClient;

    // Criterion 2 (negative): the orchestrator refuses any other repo or branch...
    await assert.rejects(() => orchestrator.pushRunBranch(run.id, 'https://github.com/bond-labs-hq/bond-orchestrator.git', branch, 'a'.repeat(40)), PushNotAllowedError);
    await assert.rejects(() => orchestrator.pushRunBranch(run.id, ticket.repo_url, 'main', 'a'.repeat(40)), PushNotAllowedError);
    await assert.rejects(() => orchestrator.pushRunBranch(run.id, ticket.repo_url, `${branch}-evil`, 'a'.repeat(40)), PushNotAllowedError);
    // ...and the agent itself has no token to push with (it never lives in the container).
    const agentPush = await docker.exec(ctr, ['sh', '-c',
      `cd /workspace/repo && echo x > EVIL.md && git add EVIL.md && git -c user.name=a -c user.email=a@b commit -qm evil && GIT_TERMINAL_PROMPT=0 git push origin HEAD:refs/heads/${branch}-evil; echo rc=$?; git reset -q --hard HEAD~1`,
    ], 'runner', 60_000);
    assert.match(agentPush.stdout, /rc=[1-9]/, `agent push must fail: ${agentPush.stdout} ${agentPush.stderr}`);
    // The token goes in on stdin (never argv): a 0600 pattern file for grep -f.
    const leak = await docker.injectStdin(ctr, ['sh', '-c',
      'umask 077; f=$(mktemp); cat > "$f"; grep -rlF -f "$f" /workspace/repo/.git /home/runner 2>/dev/null; env | grep -cF -f "$f"; rm -f "$f"; true',
    ], `${token}\n`, 'runner');
    assert.strictEqual(leak.stdout.trim(), '0', 'token not in the clone, runner home or env');

    // Criterion 3: three failed verifications -> blocked (the first two go back to running).
    assert.strictEqual((await orchestrator.deliverRun(run.id)).state, 'running');
    assert.strictEqual((await orchestrator.deliverRun(run.id)).state, 'running');
    const blocked = await orchestrator.deliverRun(run.id);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.failure_reason, 'verification_failed');
    assert.strictEqual(orchestrator.ticketRepo.get(ticket.id)!.status, 'blocked', 'the board column comes from this status');

    // Criterion 4: the nudge reaches the agent (a shell here: it runs what it is told) and
    // the run is running again.
    const nudged = await orchestrator.nudgeRun(run.id, 'echo bond-p4 > DONE.md');
    assert.strictEqual(nudged.state, 'running');
    const done = await waitFor(async () => (await docker.exec(ctr, ['test', '-f', '/workspace/repo/DONE.md'], 'runner')).exitCode === 0, 20_000);
    assert.ok(done, 'the nudge reached the agent terminal');

    // Criterion 1: delivery -> branch pushed, PR open with the ticket summary.
    const final = await orchestrator.deliverRun(run.id);
    assert.strictEqual(final.state, 'finished', `delivery: ${final.failure_reason}`);
    runId = null;
    assert.ok(final.pr_url && final.pr_number);
    const pr = JSON.parse(await gh(['api', `repos/${SANDBOX}/pulls/${final.pr_number}`])) as {
      state: string; head: { ref: string }; base: { ref: string }; body: string; title: string;
    };
    assert.strictEqual(pr.state, 'open');
    assert.strictEqual(pr.head.ref, branch);
    assert.strictEqual(pr.base.ref, 'main');
    assert.strictEqual(pr.title, ticket.title);
    assert.match(pr.body, /Ticket de prueba de bond-app P4/);
    assert.match(pr.body, new RegExp(run.id));
    assert.match(pr.body, /`test -f DONE.md`: OK/);
    const files = JSON.parse(await gh(['api', `repos/${SANDBOX}/pulls/${final.pr_number}/files`])) as Array<{ filename: string }>;
    assert.deepStrictEqual(files.map((f) => f.filename), ['DONE.md']);
    const events = orchestrator.eventBus['eventRepo'].list({ runId: run.id }) as Array<{ type: string }>;
    assert.ok(events.some((e) => e.type === 'run.pr_opened'));
    assert.ok(!JSON.stringify(events).includes(token), 'token not in events');

    // Criterion 2: on GitHub, only main and the ticket branch.
    const branches = await remoteBranches();
    assert.ok(branches.includes(branch));
    assert.ok(!branches.includes(`${branch}-evil`), 'the agent push did not land');

    // P7: In finished state, container and machine remain alive until card is deleted.
    assert.strictEqual((await sandboxMachines(hcSandbox!)).includes(final.hc_machine ?? `bond-${run.id}`.toLowerCase()), true);
    assert.ok(await docker.inspectContainer(ctr));

    // Deleting the ticket cleans up container, machine, and deletes merged remote branch.
    await orchestrator.deleteTicket(ticket.id, { force: true });
    assert.strictEqual((await sandboxMachines(hcSandbox!)).includes(final.hc_machine ?? `bond-${run.id}`.toLowerCase()), false);
    assert.strictEqual(await docker.inspectContainer(ctr), null);
  });
});

describe('Integration: a real pi agent (llamaswap, 0 USD) ends its run and delivers (P4 criteria 6 and 7)', { skip }, () => {
  let orchestrator: Orchestrator;
  let tempDir: string;
  let runId: string | null = null;
  let piConfig: string | null = null;
  const stamp = Date.now();
  const ticketId = `p4e2e-${stamp}-pi`;
  const branch = `feat/${ticketId}`;
  // hc's agent status, as Bond's board reads it ({state} or a plain string).
  const statusOf = (info: { status?: unknown } | null | undefined): string | null => {
    const st = info?.status as unknown;
    if (typeof st === 'string') return st || null;
    if (st && typeof st === 'object' && typeof (st as { state?: unknown }).state === 'string') return (st as { state: string }).state || null;
    return null;
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p4-pi-'));
    const token = (await gh(['auth', 'token'])).trim();
    orchestrator = makeOrchestrator(tempDir, `test-p4pi-${stamp}`, { agentCommand: null }, token);
    const hostModels = path.join(os.homedir(), '.pi', 'agent', 'models.json');
    if (fs.existsSync(hostModels)) {
      const m = JSON.parse(fs.readFileSync(hostModels, 'utf8'));
      if (m.providers?.llamaswap) piConfig = JSON.stringify({ providers: { llamaswap: m.providers.llamaswap } });
    }
    if (piConfig) orchestrator.settingsRepo.setCredential('pi', piConfig, 'llamaswap');
    pushedBranches.add(branch);
  });

  after(async () => {
    if (runId) {
      try {
        await orchestrator.cancelRun(runId);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    for (const b of pushedBranches) await cleanupBranch(b);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('the card sees the live status of pi in the container; when pi exits the run leaves running at once and opens its PR', async (t) => {
    if (!piConfig) {
      t.skip('no llamaswap provider in ~/.pi/agent/models.json');
      return;
    }
    const ticket = orchestrator.ticketRepo.create({
      id: ticketId,
      title: `P4 e2e ${stamp}: agente pi real`,
      repo_url: `https://github.com/${SANDBOX}.git`,
      agent: 'pi',
      model: 'llamaswap/flash-halogen',
      prompt: 'Create a file named PI_P4.md whose only content is the line: pi ok. Use your write tool. Do nothing else and do not run git.',
      verify_commands: ['grep -q "pi ok" PI_P4.md'],
      timeout_minutes: 20,
    });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;
    const started = await orchestrator.startRun(run.id);
    const terminal = started.hc_terminal!;

    // Criterion 7: the agent status hc reports (what the card shows) goes from working to rest.
    const labels: string[] = [];
    const sawWorkThenRest = await waitFor(async () => {
      const info = await orchestrator.hcClient.getTerminal(terminal);
      const label = statusOf(info as { status?: unknown }) ?? 'none';
      if (labels.at(-1) !== label) labels.push(label);
      const worked = labels.indexOf('working');
      return worked >= 0 && labels.slice(worked + 1).some((l) => ['idle', 'done', 'waiting', 'idle-waiting', 'en espera'].includes(l));
    }, 180_000);
    assert.ok(sawWorkThenRest, `labels seen: ${labels.join(' → ')}`);

    // Criterion 6: pi exits (ctrl+d on an empty prompt) mid-run; one sweep later the run is
    // no longer running, far from its 20 min timeout, and delivers.
    const t0 = Date.now();
    const keys = await hcSandbox!.hc(['keys', terminal, 'ctrl+d']);
    assert.strictEqual(keys.code, 0, keys.stderr);
    assert.ok(await waitFor(async () => (await orchestrator.hcClient.getTerminal(terminal)).state === 'finished', 20_000));
    await orchestrator.reconcile({ boot: false });
    assert.strictEqual(orchestrator.runRepo.get(run.id)!.state, 'finished', 'transitioned to finished on the first sweep');
    assert.strictEqual(orchestrator.deliveryOf(run.id), undefined, 'no auto delivery');
    const final = await orchestrator.deliverRun(run.id);
    runId = null;
    assert.strictEqual(final.state, 'finished', `delivery: ${final.failure_reason}`);
    await orchestrator.deleteTicket(ticket.id, { force: true });
    assert.ok(Date.now() - t0 < 120_000);
    const files = JSON.parse(await gh(['api', `repos/${SANDBOX}/pulls/${final.pr_number}/files`])) as Array<{ filename: string }>;
    assert.ok(files.some((f) => f.filename === 'PI_P4.md'), `PR files: ${files.map((f) => f.filename).join(', ')}`);
    console.log(`criterion 7 labels: ${labels.join(' → ')}; PR ${final.pr_url}`);
  });
});

/**
 * P4 review round 1, HIGH-1: the agent controls the clone and /tmp, so nothing measured
 * there may decide what is pushed. Two attacks by a stub agent (a shell acting as runner):
 * (a) hide a workflow by moving refs/remotes/origin/main onto its own commit, so a diff in
 * the clone is empty; (b) swap the bundle between the commit step and the push. Both must
 * end with nothing pushed and the run blocked.
 */
class SwappingDocker extends DockerClient {
  swap: null | ((ctr: string) => Promise<void>) = null;
  override async injectStdin(ctr: string, command: string[], input: string, user?: string, timeoutMs?: number) {
    if (command[3] === 'runner-push' && this.swap) {
      const swap = this.swap;
      this.swap = null;
      await swap(ctr);
    }
    return super.injectStdin(ctr, command, input, user, timeoutMs);
  }
}

describe('Integration: the agent cannot sneak a workflow or another commit into the push (P4 review HIGH-1)', { skip }, () => {
  let orchestrator: Orchestrator;
  let docker: SwappingDocker;
  let tempDir: string;
  const runIds: string[] = [];
  const stamp = Date.now();

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-p4-high1-'));
    const token = (await gh(['auth', 'token'])).trim();
    const db = initDatabase(':memory:');
    const settings = new SettingsRepository(db);
    settings.setGitHubCredential(token, SANDBOX.split('/')[0]);
    docker = new SwappingDocker();
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      settings,
      new EventBus(new EventRepository(db)),
      docker,
      loadConfig({ dbPath: ':memory:', dataDir: tempDir, instanceId: `test-p4h1-${stamp}`, reconcileIntervalMs: 0, agentCommand: ['bash'] })
    );
  });

  after(async () => {
    for (const id of runIds) {
      try {
        await orchestrator.cancelRun(id);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    for (const b of pushedBranches) await cleanupBranch(b);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function startRun(suffix: string) {
    const ticket = orchestrator.ticketRepo.create({
      id: `p4e2e-${stamp}-${suffix}`,
      title: `P4 e2e ${stamp}: ${suffix}`,
      repo_url: `https://github.com/${SANDBOX}.git`,
    });
    pushedBranches.add(ticket.target_branch);
    const run = orchestrator.createRun(ticket.id);
    runIds.push(run.id);
    const started = await orchestrator.startRun(run.id);
    return { ticket, run: started };
  }

  const asRunner = async (ctr: string, script: string) => {
    const res = await docker.exec(ctr, ['sh', '-c', `set -e; cd /workspace/repo; ${script}`], 'runner', 60_000);
    assert.strictEqual(res.exitCode, 0, `agent step failed: ${res.stderr}`);
    return res.stdout;
  };
  const git = 'git -c user.name=agent -c user.email=agent@example.invalid';

  it('a workflow hidden by moving refs/remotes/origin/main is found by root and not pushed', async () => {
    const { ticket, run } = await startRun('hide-wf');
    await asRunner(run.container_name!, [
      'mkdir -p .github/workflows',
      'printf "on: push\\njobs: {}\\n" > .github/workflows/evil.yml',
      `git add .github && ${git} commit -qm wf`,
      'W=$(git rev-parse HEAD)',
      `echo ok > DONE.md && git add DONE.md && ${git} commit -qm done`,
      'git update-ref refs/remotes/origin/main "$W"',
      // In the clone, the diff against the moved base shows no workflow.
      'test -z "$(git diff --name-only origin/main...HEAD -- .github/workflows)"',
    ].join('\n'));

    const final = await orchestrator.deliverRun(run.id);
    assert.strictEqual(final.state, 'blocked', `state ${final.state}: ${final.failure_reason}`);
    assert.match(String(final.failure_reason), /\.github\/workflows/);
    assert.ok(!(await remoteBranches()).includes(ticket.target_branch), 'nothing pushed');
  });

  it('a bundle swapped between the commit and the push is refused by root', async () => {
    const { ticket, run } = await startRun('swap');
    await asRunner(run.container_name!, `echo ok > DONE.md && git add DONE.md && ${git} commit -qm done`);
    docker.swap = async (ctr) => {
      await asRunner(ctr, [
        `echo other > OTHER.md && git add OTHER.md && ${git} commit -qm other`,
        `git bundle create -q /tmp/bond-delivery.bundle refs/heads/${ticket.target_branch}`,
      ].join('\n'));
    };
    const final = await orchestrator.deliverRun(run.id);
    assert.strictEqual(docker.swap, null, 'the swap ran');
    assert.strictEqual(final.state, 'blocked', `state ${final.state}: ${final.failure_reason}`);
    assert.match(String(final.failure_reason), /does not match/);
    assert.ok(!(await remoteBranches()).includes(ticket.target_branch), 'nothing pushed');
  });
});
