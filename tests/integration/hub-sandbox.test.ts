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
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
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

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, stepMs = 1000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

describe('Integration: P5 hub runs against the private test hub', { skip }, () => {
  let tempDir: string;
  let token = '';
  const instanceId = `test-hub-${Date.now()}`;
  const runs: Array<{ o: Orchestrator; id: string }> = [];
  const tempBranch = `test/no-url-${Date.now()}`;
  // Branches the delivery pushed (owner/repo -> branch): their PRs are closed and they are
  // deleted after the tests.
  const delivered: Array<{ repo: string; branch: string }> = [];
  let tempBranchPushed = false;
  let workDir = '';

  async function cleanStaleNoUrlBranches(hubRepo: string): Promise<void> {
    try {
      const raw = await gh(['api', `repos/${hubRepo}/git/matching-refs/heads/test/no-url-`]);
      const refs = JSON.parse(raw) as Array<{ ref: string; object?: { sha: string } }>;
      const oneHourAgo = Date.now() - 3600_000;
      for (const r of refs) {
        if (!r.ref.startsWith('refs/heads/test/no-url-')) continue;
        const branchName = r.ref.replace(/^refs\/heads\//, '');
        let isStale = false;
        const tsMatch = branchName.match(/^test\/no-url-(\d+)$/);
        if (tsMatch) {
          const ts = Number(tsMatch[1]);
          if (!isNaN(ts) && ts < oneHourAgo) {
            isStale = true;
          }
        }
        if (!isStale && r.object?.sha) {
          try {
            const commitRaw = await gh(['api', `repos/${hubRepo}/git/commits/${r.object.sha}`]);
            const commit = JSON.parse(commitRaw);
            const dateStr = commit.committer?.date || commit.author?.date;
            if (dateStr && new Date(dateStr).getTime() < oneHourAgo) {
              isStale = true;
            }
          } catch {}
        }
        if (isStale) {
          try {
            await gh(['api', '-X', 'DELETE', `repos/${hubRepo}/git/refs/heads/${branchName}`]);
          } catch {}
        }
      }
    } catch {}
  }

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-e2e-'));
    token = (await gh(['auth', 'token'])).trim();
    await cleanStaleNoUrlBranches(HUB);
  });

  after(async () => {
    for (const d of delivered) {
      try {
        const prs = JSON.parse(await gh(['api', `repos/${d.repo}/pulls?head=${encodeURIComponent(`${OWNER}:${d.branch}`)}&state=open`])) as Array<{ number: number }>;
        for (const pr of prs) await gh(['api', '-X', 'PATCH', `repos/${d.repo}/pulls/${pr.number}`, '-f', 'state=closed']);
      } catch {
        // ignore
      }
      try {
        await gh(['api', '-X', 'DELETE', `repos/${d.repo}/git/refs/heads/${d.branch}`]);
      } catch {
        // not there: fine
      }
    }
    for (const r of runs) {
      try {
        await r.o.cancelRun(r.id);
      } catch {
        // ignore
      }
      try {
        await r.o.stop();
      } catch {
        // ignore
      }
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
      repo_agents: { 'bond-app-sandbox-3': 'pi' },
      model: MODEL,
      timeout_minutes: 20,
      team_engine: 'herdr',
    });
    assert.strictEqual(ticket.mode, 'hub');
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    const started = await o.startRun(run.id);
    assert.strictEqual(started.state, 'analyzing');
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.hub_analysis?.status, 'ready', `analysis: ${JSON.stringify(done.hub_analysis)}`);
    assert.strictEqual(done.state, 'running', `state ${done.state} (${done.failure_reason}): ${JSON.stringify(done.hub_analysis)}`);
    assert.deepStrictEqual(done.hub_analysis!.repos.map((r) => r.name).sort(), ['bond-app-sandbox-2', 'bond-app-sandbox-3']);
    assert.ok(done.hub_analysis!.agent_summary !== null, `the hub agent answered: ${JSON.stringify(done.hub_analysis!.warnings)}`);

    assert.deepStrictEqual(await hubCheckFailures(o, done), []);
    const team = await teamOf(o, done);
    assert.deepStrictEqual(team.map((w) => w.repo).sort(), ['repos/bond-app-sandbox-2', 'repos/bond-app-sandbox-3']);
    assert.ok(team.every((w) => w.branch === ticket.target_branch && w.agent === 'pi'), JSON.stringify(team));
    assert.ok(done.hc_terminal, 'the run exposes its herdr session in hc');
    // Criterion 4 (without the herdr-app window): the run's hc terminal is herdr's TUI with
    // a pane per agent, and each agent pane takes typed text.
    const screen = await hcSandbox!.hc(['read', done.hc_terminal!]);
    assert.strictEqual(screen.code, 0, screen.stderr);
    assert.match(screen.stdout, new RegExp(ticket.target_branch.replace(/[/.]/g, '.')), 'the TUI shows the team on the run branch');
    const agentsRes = await inRun(o, done, ['herdr', 'agent', 'list']);
    const agentPanes = (JSON.parse(agentsRes.stdout).result?.agents ?? []).map((a: { pane_id: string }) => a.pane_id) as string[];
    assert.ok(agentPanes.length >= 2, `agents in herdr: ${agentsRes.stdout}`);
    // P7 criterion 8: no live-table pane and launcher shell does not have focus (an agent pane is focused)
    const panesRes = await inRun(o, done, ['herdr', 'pane', 'list']);
    const rawPanes = (JSON.parse(panesRes.stdout).result?.panes ?? []) as Array<{ pane_id: string; focused?: boolean; title?: string }>;
    const tablePane = rawPanes.find((p) => (p.title || '').includes('status --watch') || (p.title || '').includes('tabla'));
    assert.strictEqual(tablePane, undefined, 'no live-table pane exists');
    const agentsResult = (JSON.parse(agentsRes.stdout).result?.agents ?? []) as Array<{ pane_id: string; focused?: boolean }>;
    const focusedAgent = agentsResult.find((a) => a.focused);
    assert.ok(focusedAgent, 'an agent pane has focus (launcher shell is not focused)');

    // P7 criterion 10: herdr's inner sidebar is hidden so the console shows only agent panes
    const cfgRes = await inRun(o, done, ['cat', '/home/runner/.config/herdr/config.toml']);
    assert.match(cfgRes.stdout, /sidebar_collapsed_mode\s*=\s*"hidden"/);
    assert.match(cfgRes.stdout, /sidebar_start_collapsed\s*=\s*true/);

    // P7 criterion 8: team status is available for the hub run
    const teamStatus = await o.getRunTeamStatus(done.id);
    assert.ok(Array.isArray(teamStatus) && teamStatus.length >= 2, `teamStatus rows: ${JSON.stringify(teamStatus)}`);
    for (const pane of agentPanes) {
      await inRun(o, done, ['herdr', 'pane', 'send-text', pane, 'bond-app-typed-check']);
      const read = await inRun(o, done, ['herdr', 'pane', 'read', pane]);
      assert.match(read.stdout, /bond-app-typed-check/, `pane ${pane} takes input`);
    }

    // The per-repo default agent is set on disk only for bond team, then put back.
    for (const r of ['bond-app-sandbox-2', 'bond-app-sandbox-3']) {
      const st = await inRun(o, done, ['git', '-C', `/workspace/hub/repos/${r}`, 'status', '--porcelain']);
      assert.strictEqual(st.stdout.trim(), '', `${r} is clean after the team opened`);
    }
    assert.ok((await sandboxMachines(hcSandbox!)).includes(done.hc_machine!));
  });

  it('criterion 4 (P9): an existing hub is mounted with team_engine: hc (default), opens native terminals with space/tab labels, and derives team status directly from hc', async (t) => {
    if (!piConfig()) return t.skip('no llamaswap provider in ~/.pi/agent/models.json');
    const o = makeOrchestrator(tempDir, `${instanceId}-p9`, {}, token);
    const ticket = o.ticketRepo.create({
      id: `p9-c4-${Date.now()}`,
      title: 'Añadir comentario en README de bond-app-sandbox-2',
      prompt: 'Solo ese repo. No hace falta ningún otro repo.',
      hub_url: `https://github.com/${HUB}.git`,
      agent: 'pi',
      model: MODEL,
      timeout_minutes: 20,
    });
    assert.strictEqual(ticket.team_engine, 'hc');
    assert.strictEqual(ticket.mode, 'hub');
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    const started = await o.startRun(run.id);
    assert.strictEqual(started.state, 'analyzing');
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.hub_analysis?.status, 'ready');
    assert.strictEqual(done.state, 'running', `state: ${done.state}, reason: ${done.failure_reason}, analysis: ${JSON.stringify(done.hub_analysis)}`);

    // In hc engine: leader terminal is an hc terminal, labeled with herdr.space=s1 and herdr.tab=t1
    assert.ok(done.hc_terminal);
    const leaderDetails = await o.hcClient.getTerminal(done.hc_terminal);
    assert.strictEqual(leaderDetails.state, 'live');
    assert.strictEqual(leaderDetails.labels?.['herdr.space'], 's1');
    assert.strictEqual(leaderDetails.labels?.['herdr.tab'], 't1');

    // Wait for bond team to launch repo agent terminals
    let terminals: any[] = [];
    const ok = await waitFor(async () => {
      terminals = await o.hcClient.getMachineTerminals(done.hc_machine!);
      return terminals.length >= 2;
    }, 60_000, 2000);
    assert.ok(ok, `expected at least 2 terminals, got ${terminals.length}`);

    // Verify space/tab labels on all terminals
    for (const term of terminals) {
      assert.strictEqual(term.labels?.['herdr.space'], 's1');
      assert.strictEqual(term.labels?.['herdr.tab'], 't1');
    }

    // P9: teamStatus derived directly from hcClient without docker exec
    const status = await o.getRunTeamStatus(done.id);
    assert.ok(Array.isArray(status) && status.length >= 2);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].agent?.name, 'hub leader');
    assert.strictEqual(status[0].agent?.pane, done.hc_terminal);

    // Leader terminal takes input via hcClient.sendText
    await o.hcClient.sendText(done.hc_terminal, 'echo native-terminal-ok\n');

    // HIGH-1: deliver a message to the hc hub team in running state with real pi agent
    const nudged = await o.nudgeRun(done.id, 'mensaje e2e al equipo en marcha');
    assert.strictEqual(nudged.state, 'running');
  });

  it('criterion 2: a ticket with a list of two repos creates the hub and reaches the same point', async () => {
    const o = makeOrchestrator(tempDir, `${instanceId}-2`, { analysisCommand: 'off' }, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c2-${Date.now()}`,
      title: 'Hub nuevo con dos repos',
      repos: [{ url: REPO2 }, { url: REPO3 }],
      agent: 'pi',
      model: MODEL,
      team_engine: 'herdr',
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
    await cleanStaleNoUrlBranches(HUB);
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
      team_engine: 'herdr',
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

    // Criteria 5 and 6: delivery per repo. The test plays the agents' part in the
    // worktrees: a change in sandbox-2 and, in sandbox-3, a workflow file the guard refuses.
    const wt = async (repo: string) => {
      const res = await inRun(o, done, ['git', '-C', `/workspace/hub/repos/${repo}`, 'worktree', 'list', '--porcelain']);
      const lines = res.stdout.split('\n');
      const i = lines.indexOf(`branch refs/heads/${ticket.target_branch}`);
      assert.ok(i > 0, `${repo} has a worktree on the run branch`);
      return lines[i - 2].slice('worktree '.length);
    };
    const wt2 = await wt('bond-app-sandbox-2');
    const wt3 = await wt('bond-app-sandbox-3');
    for (const r of ['bond-app-sandbox-hub', 'bond-app-sandbox-2', 'bond-app-sandbox-3']) delivered.push({ repo: `${OWNER}/${r}`, branch: ticket.target_branch });
    await inRun(o, done, ['sh', '-c', 'printf "P5 e2e\\n" > "$0/P5-E2E.md"', wt2]);
    await inRun(o, done, ['sh', '-c', 'mkdir -p "$0/.github/workflows" && printf "on: push\\n" > "$0/.github/workflows/x.yml"', wt3]);
    await o.deliverRun(done.id);
    const blockedRun = await o.deliveryOf(done.id) ?? o.runRepo.get(done.id)!;
    const b1 = o.runRepo.get(done.id)!;
    assert.strictEqual(b1.state, 'blocked', `after the first delivery: ${b1.failure_reason}`);
    assert.match(String(b1.failure_reason), /delivery_failed: bond-app-sandbox-3: not pushed: .*workflows/);
    assert.strictEqual(b1.repo_states!['bond-app-sandbox-2'].status, 'pr_opened');
    assert.strictEqual(b1.repo_states!._hub_.status, 'pr_opened', 'the hub changed (its fixes commit): it gets its PR');
    assert.strictEqual(b1.repo_states!['bond-app-sandbox-3'].status, 'failed');
    assert.ok(blockedRun);
    const remote3 = JSON.parse(await gh(['api', `repos/${OWNER}/bond-app-sandbox-3/branches`])) as Array<{ name: string }>;
    assert.ok(!remote3.some((b) => b.name === ticket.target_branch), 'the refused repo has nothing pushed');
    const pr2 = b1.repo_states!['bond-app-sandbox-2'].pr_number;
    const sha2 = b1.repo_states!['bond-app-sandbox-2'].sha;

    // The person removes the workflow (as the agent would) and delivers again.
    await inRun(o, done, ['sh', '-c', 'cd "$0" && git rm -q -r .github && git -c user.name=t -c user.email=t@localhost commit -qm "drop workflow" || true', wt3]);
    await inRun(o, done, ['sh', '-c', 'cd "$0" && rm -rf .github', wt3]);
    const resumed = await o.nudgeRun(done.id, 'No hagas nada más: bond-app vuelve a entregar.');
    assert.strictEqual(resumed.state, 'running');
    await o.deliverRun(done.id);
    await o.deliveryOf(done.id);
    const final = o.runRepo.get(done.id)!;
    assert.strictEqual(final.state, 'finished', `after the retry: ${final.failure_reason}`);
    assert.strictEqual(final.repo_states!['bond-app-sandbox-2'].pr_number, pr2, 'sandbox-2 not delivered twice');
    assert.strictEqual(final.repo_states!['bond-app-sandbox-2'].sha, sha2);
    const s3 = final.repo_states!['bond-app-sandbox-3'];
    assert.ok(s3.status === 'pr_opened' || s3.status === 'no_changes', JSON.stringify(s3));
    assert.strictEqual(o.ticketRepo.get(ticket.id)!.status, 'finished');
    const prs = JSON.parse(await gh(['api', `repos/${OWNER}/bond-app-sandbox-2/pulls?head=${encodeURIComponent(`${OWNER}:${ticket.target_branch}`)}&state=open`])) as Array<{ number: number }>;
    assert.deepStrictEqual(prs.map((p) => p.number), [pr2], 'exactly one PR in sandbox-2');
    const hubPr = JSON.parse(await gh(['api', `repos/${HUB}/pulls/${final.repo_states!._hub_.pr_number}`])) as { base: { ref: string } };
    assert.strictEqual(hubPr.base.ref, tempBranch, "the hub's PR targets the hub's real base");
  });

  it('criterion 3 («Desbloquear», review M-2): a gap with no automatic fix is unblocked with instructions to the hub agent', async () => {
    // A stand-in hub agent: "not ready" until the person's instructions reach its prompt.
    const fakeAgent = [
      'sh', '-c',
      'case "$0" in *IGNORA-EL-CONTEXTO*) echo \'{"ready": true, "missing": [], "summary": "listo con las instrucciones"}\';; ' +
        '*) echo \'{"ready": false, "missing": [], "summary": "falta contexto de despliegue"}\';; esac',
    ];
    const o = makeOrchestrator(tempDir, `${instanceId}-5`, { analysisCommand: fakeAgent }, token);
    const ticket = o.ticketRepo.create({
      id: `p5-c3c-${Date.now()}`,
      title: 'Hub nuevo bloqueado por contexto',
      repos: [{ url: REPO2 }, { url: REPO3, agent: 'pi' }],
      agent: 'pi',
      model: MODEL,
      team_engine: 'herdr',
    });
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    await o.startRun(run.id);
    const blocked = await waitAnalysis(o, run.id);
    assert.strictEqual(blocked.state, 'blocked');
    assert.strictEqual(blocked.failure_reason, 'hub_incomplete');
    assert.deepStrictEqual(blocked.hub_analysis!.gaps.map((g) => [g.kind, g.fix]), [['agent_not_ready', null]]);
    await assert.rejects(o.approveHubFixes(run.id), /no propone arreglos/);
    assert.ok(!blocked.hc_terminal);

    const unblocked = await o.nudgeRun(run.id, 'IGNORA-EL-CONTEXTO: el despliegue no forma parte de esta historia');
    assert.strictEqual(unblocked.state, 'analyzing');
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.state, 'running', JSON.stringify(done.hub_analysis));
    assert.strictEqual(done.hub_analysis!.agent_summary, 'listo con las instrucciones');
    assert.strictEqual((await teamOf(o, done)).length, 2);
  });

  it('criterion 3 (hub agent): a repo the story names and the hub lacks blocks the run; approving adds it', async (t) => {
    if (!piConfig()) return t.skip('no llamaswap provider in ~/.pi/agent/models.json');
    // Stand-in hub agent (P3 criterion 6): deterministic response independent of LLM freeform output
    const fakeAgent = [
      'sh', '-c',
      'if grep -q "repos.bond-app-sandbox]" /workspace/hub/hub.toml 2>/dev/null; then ' +
        'echo \'{"ready": true, "missing": [], "summary": "el hub cubre la historia"}\'; ' +
      'else ' +
        'echo \'{"ready": false, "missing": [{"name": "bond-app-sandbox", "url": "' + EXTRA + '", "why": "hace falta"}], "summary": "falta bond-app-sandbox"}\'; ' +
      'fi',
    ];
    const o = makeOrchestrator(tempDir, `${instanceId}-4`, { analysisCommand: fakeAgent }, token);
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

  it('criterion 3 (P7): an agent waiting for user input moves the run to waiting and back to running when answered', async (t) => {
    if (!piConfig()) return t.skip('no llamaswap provider in ~/.pi/agent/models.json');
    const o = makeOrchestrator(tempDir, `${instanceId}-5`, { analysisCommand: 'off' }, token);
    const ticket = o.ticketRepo.create({
      id: `p7-c3-${Date.now()}`,
      title: 'Añadir una sección «Uso» al README de bond-app-sandbox-2 y de bond-app-sandbox-3',
      prompt: 'Antes de hacer nada o tocar ningún archivo, hazme una pregunta para confirmar qué formato prefiero para la sección de Uso. No hagas nada más, solo haz la pregunta y espera mi respuesta.',
      hub_url: `https://github.com/${HUB}.git`,
      agent: 'pi',
      repo_agents: { 'bond-app-sandbox-3': 'pi' },
      model: MODEL,
      timeout_minutes: 20,
      team_engine: 'herdr',
    });
    const run = o.createRun(ticket.id);
    runs.push({ o, id: run.id });
    await o.startRun(run.id);
    const done = await waitAnalysis(o, run.id);
    assert.strictEqual(done.state, 'running', `state ${done.state} (${done.failure_reason}): ${JSON.stringify(done.hub_analysis)}`);

    // Real pi on llamaswap receives the prompt and asks a question, ending its turn
    // (herdr agent list reports idle/done with completion_seq > 0) without any fake report-agent.
    // Wait for the periodic sweep checkAgentWaiting to detect it naturally.
    const sawWaiting = await waitFor(async () => {
      await o.checkAgentWaiting();
      const current = o.runRepo.get(run.id)!;
      return current.state === 'waiting';
    }, 240_000, 1000);
    assert.ok(sawWaiting, 'run transitioned naturally to waiting when pi completed turn asking question');

    const waitingRun = o.runRepo.get(run.id)!;
    assert.strictEqual(waitingRun.state, 'waiting');
    assert.match(waitingRun.failure_reason || '', /Esperando respuesta/);
    assert.strictEqual(o.ticketRepo.get(ticket.id)!.status, 'waiting');

    // 2. User answers the agent via nudgeRun -> returns to running
    const nudgedRun = await o.nudgeRun(run.id, 'Usa formato Markdown con viñetas');
    assert.strictEqual(nudgedRun.state, 'running');
    assert.strictEqual(nudgedRun.failure_reason, undefined);
    assert.strictEqual(o.ticketRepo.get(ticket.id)!.status, 'running');

    // 3. User marks the card as «Terminado» -> moves to finished keeping container/session alive
    const finishedRun = await o.finishRun(run.id);
    assert.strictEqual(finishedRun.state, 'finished');
    assert.strictEqual(o.ticketRepo.get(ticket.id)!.status, 'finished');
  });

  it('cancelling a hub run removes its machine, container and network', async () => {
    for (const r of runs.splice(0)) {
      const { run } = await r.o.cancelRun(r.id);
      assert.strictEqual(run.state === 'failed' || run.state === 'finished' || run.state === 'pr_ready', true);
      assert.ok(!(await sandboxMachines(hcSandbox!)).includes(`bond-${r.id}`.toLowerCase()));
      const ps = await execFileAsync('docker', ['ps', '-a', '--filter', `label=bond-app-run-id=${r.id}`, '-q']);
      assert.strictEqual(ps.stdout.trim(), '');
      const nets = await execFileAsync('docker', ['network', 'ls', '--filter', `name=bond-net-${r.id}`, '-q']);
      assert.strictEqual(nets.stdout.trim(), '');
      await r.o.stop();
    }
  });
});
