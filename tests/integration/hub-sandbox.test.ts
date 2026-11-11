import { describe, it, before, after } from 'node:test';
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
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig, type AppConfig } from '../../src/config.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';
import type { Run } from '../../src/types.ts';

const execFileAsync = promisify(execFile);

/**
 * P5 end to end against PRIVATE test repos: a test hub (`BOND_APP_E2E_HUB`, owner/repo,
 * e.g. jmanuelcorral/bond-app-sandbox-hub) whose hub.toml has two repos, one submodule
 * and one symlink with url. Criteria 1-3: mount an existing hub, create one from a list,
 * and block on an incomplete hub until «Aprobar arreglos». The hub agent and the team are
 * real pi agents on the self-hosted provider `llamaswap` (0 USD). Nothing is delivered:
 * the only thing pushed is a temporary branch of the test hub (criterion 3), deleted after.
 */
const HUB = process.env.BOND_APP_E2E_HUB || '';
const skip = !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(HUB) && 'set BOND_APP_E2E_HUB=owner/repo (a private test hub) to run';
const OWNER = HUB.split('/')[0];
const REPO2 = `https://github.com/${OWNER}/bond-app-sandbox-2.git`;
const REPO3 = `https://github.com/${OWNER}/bond-app-sandbox-3.git`;
const EXTRA = `https://github.com/${OWNER}/bond-app-sandbox.git`;
const MODEL = 'llamaswap/flash-halogen';

const ghEnv = { ...process.env };
const hcSandbox = skip ? null : useHcSandbox();
after(async () => {
  await hcSandbox?.cleanup();
});

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { timeout: 60_000, env: ghEnv });
  return stdout;
}

function piConfig(): string | null {
  const hostModels = path.join(os.homedir(), '.pi', 'agent', 'models.json');
  if (!fs.existsSync(hostModels)) return null;
  const m = JSON.parse(fs.readFileSync(hostModels, 'utf8'));
  return m.providers?.llamaswap ? JSON.stringify({ providers: { llamaswap: m.providers.llamaswap } }) : null;
}

function makeOrchestrator(tempDir: string, instanceId: string, overrides: Partial<AppConfig>, token: string) {
  const db = initDatabase(':memory:');
  const settings = new SettingsRepository(db);
  settings.setGitHubCredential(token, OWNER);
  const pi = piConfig();
  if (pi) settings.setCredential('pi', pi, 'llamaswap');
  return new Orchestrator(
    new TicketRepository(db),
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    new DockerClient(),
    loadConfig({ dataDir: tempDir, dbPath: ':memory:', instanceId, reconcileIntervalMs: 0, ...overrides })
  );
}

async function waitAnalysis(o: Orchestrator, runId: string): Promise<Run> {
  const p = o.analysisOf(runId);
  return p ? await p : o.runRepo.get(runId)!;
}

async function inRun(o: Orchestrator, run: Run, cmd: string[]): Promise<{ stdout: string; exitCode: number }> {
  return o.dockerClient.exec(run.container_name!, ['env', 'HOME=/home/runner', ...cmd], 'runner', 60_000);
}

/**
 * `bond hub check --json` failures in the run's hub. The `agentes` check is left out: the
 * repos' bond.toml list every agent bond supports and the image only carries pi (the
 * analysis reports it as a warning; the team's own agents are checked apart).
 */
async function hubCheckFailures(o: Orchestrator, run: Run): Promise<string[]> {
  const res = await inRun(o, run, ['sh', '-c', 'cd /workspace/hub && bond hub check --json </dev/null']);
  const parsed = JSON.parse(res.stdout) as { repos: Array<{ repo: string; checks: Array<{ check: string; level: string; detail?: string }> }> };
  return parsed.repos.flatMap((r) =>
    r.checks.filter((c) => c.level === 'fail' && c.check !== 'agentes').map((c) => `${r.repo}: ${c.check}: ${c.detail ?? ''}`)
  );
}

/** The team of a running hub run: one worktree and agent per repo, on the ticket branch. */
async function teamOf(o: Orchestrator, run: Run): Promise<Array<{ repo: string; branch: string; agent: string | null }>> {
  const res = await inRun(o, run, ['sh', '-c', 'cd /workspace/hub && bond team status --json </dev/null']);
  assert.strictEqual(res.exitCode, 0, `bond team status failed: ${res.stdout}`);
  const list = JSON.parse(res.stdout) as Array<{ repo: string; branch: string; agent?: { kind?: string } }>;
  return list.map((w) => ({ repo: w.repo, branch: w.branch, agent: w.agent?.kind ?? null }));
}

describe('Integration: P5 hub runs against the private test hub', { skip }, () => {
  let tempDir: string;
  let token = '';
  const instanceId = `test-hub-${Date.now()}`;
  const runs: Array<{ o: Orchestrator; id: string }> = [];
  const tempBranch = `test/no-url-${Date.now()}`;
  let tempBranchPushed = false;
  let workDir = '';

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-e2e-'));
    token = (await gh(['auth', 'token'])).trim();
  });

  after(async () => {
    for (const r of runs) {
      try {
        await r.o.cancelRun(r.id);
      } catch {
        // ignore
      }
      await r.o.stop();
    }
    if (tempBranchPushed) {
      try {
        await gh(['api', '-X', 'DELETE', `repos/${HUB}/git/refs/heads/${tempBranch}`]);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('criterion 1: an existing hub with two repos is mounted, passes the analysis and opens one agent per repo', async (t) => {
    if (!piConfig()) return t.skip('no llamaswap provider in ~/.pi/agent/models.json');
    const o = makeOrchestrator(tempDir, `${instanceId}-1`, {}, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c1-${Date.now()}`,
      title: 'Añadir una sección «Uso» al README de bond-app-sandbox-2 y de bond-app-sandbox-3',
      prompt: 'Solo esos dos repos, que ya están en el hub. No hace falta ningún otro repo.',
      hub_url: `https://github.com/${HUB}.git`,
      agent: 'pi',
      model: MODEL,
      timeout_minutes: 20,
    });
    assert.strictEqual(ticket.mode, 'hub');
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    const started = await o.startRun(run.id);
    assert.strictEqual(started.state, 'analyzing');
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.hub_analysis?.status, 'ready', `analysis: ${JSON.stringify(done.hub_analysis)}`);
    assert.strictEqual(done.state, 'running', `state ${done.state} (${done.failure_reason})`);
    assert.deepStrictEqual(done.hub_analysis!.repos.map((r) => r.name).sort(), ['bond-app-sandbox-2', 'bond-app-sandbox-3']);
    assert.ok(done.hub_analysis!.agent_summary !== null, `the hub agent answered: ${JSON.stringify(done.hub_analysis!.warnings)}`);

    assert.deepStrictEqual(await hubCheckFailures(o, done), []);
    const team = await teamOf(o, done);
    assert.deepStrictEqual(team.map((w) => w.repo).sort(), ['repos/bond-app-sandbox-2', 'repos/bond-app-sandbox-3']);
    assert.ok(team.every((w) => w.branch === ticket.target_branch && w.agent === 'pi'), JSON.stringify(team));
    assert.ok(done.hc_terminal, 'the run exposes its herdr session in hc');
    assert.ok((await sandboxMachines(hcSandbox!)).includes(done.hc_machine!));
  });

  it('criterion 2: a ticket with a list of two repos creates the hub and reaches the same point', async () => {
    const o = makeOrchestrator(tempDir, `${instanceId}-2`, { analysisCommand: 'off' }, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c2-${Date.now()}`,
      title: 'Hub nuevo con dos repos',
      repos: [{ url: REPO2 }, { url: REPO3 }],
      agent: 'pi',
      model: MODEL,
    });
    assert.strictEqual(ticket.mode, 'hub');
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    await o.startRun(run.id);
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.state, 'running', `state ${done.state}: ${JSON.stringify(done.hub_analysis)}`);
    assert.strictEqual(done.hub_analysis?.created, true);
    const toml = await inRun(o, done, ['cat', '/workspace/hub/hub.toml']);
    assert.match(toml.stdout, /bond-app-sandbox-2\.git/);
    assert.match(toml.stdout, /bond-app-sandbox-3\.git/);
    assert.deepStrictEqual(await hubCheckFailures(o, done), []);
    const team = await teamOf(o, done);
    assert.strictEqual(team.length, 2, JSON.stringify(team));
  });

  it('criterion 3 (fixed checks): a repo without url blocks the run with no agent, and «Aprobar arreglos» completes it', async () => {
    // A temporary branch of the test hub where bond-app-sandbox-3 has no url.
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-nourl-'));
    await execFileAsync('git', ['clone', '-q', `https://github.com/${HUB}.git`, workDir], { env: ghEnv });
    const tomlPath = path.join(workDir, 'hub.toml');
    const text = fs.readFileSync(tomlPath, 'utf8').replace(/^url\s*=\s*".*bond-app-sandbox-3\.git"\n/m, '');
    assert.ok(!text.includes('bond-app-sandbox-3.git'));
    fs.writeFileSync(tomlPath, text);
    await execFileAsync('git', ['-C', workDir, 'checkout', '-q', '-b', tempBranch]);
    await execFileAsync('git', ['-C', workDir, '-c', 'user.name=bond-app test', '-c', 'user.email=test@localhost', 'commit', '-qam', 'test: hub without url'], { env: ghEnv });
    await execFileAsync('git', ['-C', workDir, 'push', '-q', 'origin', tempBranch], { env: ghEnv });
    tempBranchPushed = true;

    const o = makeOrchestrator(tempDir, `${instanceId}-3`, { analysisCommand: 'off' }, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c3-${Date.now()}`,
      title: 'Hub sin url',
      hub_url: `https://github.com/${HUB}.git`,
      hub_base: tempBranch,
      agent: 'pi',
      model: MODEL,
    });
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    await o.startRun(run.id);
    const blocked = await waitAnalysis(o, run.id);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.failure_reason, 'hub_incomplete');
    const gap = blocked.hub_analysis!.gaps.find((g) => g.kind === 'repo_without_url');
    assert.ok(gap, JSON.stringify(blocked.hub_analysis));
    assert.deepStrictEqual(gap!.fix, { action: 'set_url', name: 'bond-app-sandbox-3', url: REPO3 });
    // Negative: no repo agent was launched.
    assert.ok(!blocked.hc_terminal, 'no team terminal while blocked');
    const panes = await inRun(o, blocked, ['herdr', 'pane', 'list']);
    assert.notStrictEqual(panes.exitCode, 0, 'herdr is not even running while the hub is incomplete');
    const worktrees = await inRun(o, blocked, ['sh', '-c', 'ls /home/runner/.herdr/worktrees 2>/dev/null | wc -l']);
    assert.strictEqual(worktrees.stdout.trim(), '0');

    const approved = await o.approveHubFixes(run.id);
    assert.deepStrictEqual(approved.failed, []);
    assert.strictEqual(approved.run.state, 'analyzing');
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.state, 'running', `after approval: ${JSON.stringify(done.hub_analysis)}`);
    const log = await inRun(o, done, ['git', '-C', '/workspace/hub', 'log', '--format=%s', '-1', ticket.target_branch]);
    assert.match(log.stdout, /complete the hub/);
    const team = await teamOf(o, done);
    assert.strictEqual(team.length, 2, JSON.stringify(team));
  });

  it('criterion 3 (hub agent): a repo the story names and the hub lacks blocks the run; approving adds it', async (t) => {
    if (!piConfig()) return t.skip('no llamaswap provider in ~/.pi/agent/models.json');
    const o = makeOrchestrator(tempDir, `${instanceId}-4`, {}, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c3b-${Date.now()}`,
      title: 'Enlazar los README de los tres repos de prueba',
      description:
        `La historia toca tres repos: bond-app-sandbox-2, bond-app-sandbox-3 y bond-app-sandbox (${EXTRA}). ` +
        'bond-app-sandbox no está en el hub y hace falta.',
      hub_url: `https://github.com/${HUB}.git`,
      agent: 'pi',
      model: MODEL,
      timeout_minutes: 20,
    });
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    await o.startRun(run.id);
    const blocked = await waitAnalysis(o, run.id);
    assert.strictEqual(blocked.state, 'blocked', `state ${blocked.state}: ${JSON.stringify(blocked.hub_analysis)}`);
    const gap = blocked.hub_analysis!.gaps.find((g) => g.kind === 'missing_repo' && g.repo === 'bond-app-sandbox');
    assert.ok(gap?.fix, JSON.stringify(blocked.hub_analysis));
    assert.ok(!blocked.hc_terminal, 'no agent launched');

    await o.approveHubFixes(run.id);
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.state, 'running', `after approval: ${JSON.stringify(done.hub_analysis)}`);
    const team = await teamOf(o, done);
    assert.deepStrictEqual(team.map((w) => w.repo).sort(), ['repos/bond-app-sandbox', 'repos/bond-app-sandbox-2', 'repos/bond-app-sandbox-3']);
  });

  it('cancelling a hub run removes its machine, container and network', async () => {
    for (const r of runs.splice(0)) {
      const { run } = await r.o.cancelRun(r.id);
      assert.strictEqual(run.state === 'failed' || run.state === 'pr_ready', true);
      assert.ok(!(await sandboxMachines(hcSandbox!)).includes(`bond-${r.id}`.toLowerCase()));
      const ps = await execFileAsync('docker', ['ps', '-a', '--filter', `label=bond-app-run-id=${r.id}`, '-q']);
      assert.strictEqual(ps.stdout.trim(), '');
      const nets = await execFileAsync('docker', ['network', 'ls', '--filter', `name=bond-net-${r.id}`, '-q']);
      assert.strictEqual(nets.stdout.trim(), '');
      await r.o.stop();
    }
  });
});
