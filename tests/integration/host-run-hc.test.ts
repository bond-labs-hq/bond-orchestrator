/**
 * «Sin contenedor» (plan bond-ticket-sin-contenedor F1) with a real hc and no Docker: the run's
 * machine is this computer through a local --via, with a core session of its own; the agent
 * starts in the run's folder with the run's environment, and cancelling stops that session,
 * forgets the machine and removes the folder. Every hc call goes to a throwaway session.
 */
import { describe, it, after } from 'node:test';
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
import { hostRunLayout } from '../../src/core/run-place.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

const execFileAsync = promisify(execFile);
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Integration: a run without a container on a real hc', { skip: process.platform === 'win32' ? 'no host runs on Windows yet' : false }, () => {
  it('starts the agent in the run folder on its own session and leaves nothing after cancelling', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-host-hc-'));
    // The person's HOME is a throwaway one: the run trusts its folder in pi's config there.
    const savedHome = process.env.HOME;
    const home = path.join(dataDir, 'home');
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    process.env.HOME = home;
    const db = initDatabase(':memory:');
    const config = loadConfig({
      dbPath: ':memory:',
      dataDir,
      reconcileIntervalMs: 0,
      runnerLauncher: 'pi',
      agentCommand: ['sh', '-c', 'printf "%s\\n%s\\n" "$BOND_APP_RUN_DIR" "$(pwd)" > ../started.txt; command -v bond-app >> ../started.txt; echo $$ >> ../started.txt; exec sleep 300'],
    });
    const o = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      config
    );
    const ticket = o.ticketRepo.create({ title: 'host', repo_url: 'https://github.com/o/r.git', host: true, loop: { enabled: true } });
    const run = o.createRun(ticket.id);
    const layout = hostRunLayout(dataDir, run.id);
    const machine = `bond-${run.id}`.toLowerCase();
    try {
      const started = await o.startRunForTest(run.id, { skipClone: true });
      assert.strictEqual(started.state, 'running', String(started.failure_reason));
      assert.ok((await sandboxMachines(hcSandbox)).includes(machine));

      const marker = path.join(layout.root, 'started.txt');
      for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
      const [chan, cwd, cli, pidText] = fs.readFileSync(marker, 'utf8').trim().split('\n');
      assert.strictEqual(chan, layout.chan);
      assert.strictEqual(fs.realpathSync(cwd), fs.realpathSync(layout.repo));
      assert.strictEqual(cli, path.join(layout.bin, 'bond-app'));
      const trust = JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'trust.json'), 'utf8'));
      assert.strictEqual(trust[path.join(dataDir, 'runs')], true, 'pi trusts the runs folder');
      const pid = Number(pidText);
      assert.ok(alive(pid), 'the agent runs');

      fs.mkdirSync(path.join(layout.repo, 'docs', 'plans'), { recursive: true });
      fs.writeFileSync(path.join(layout.repo, 'docs', 'plans', 'demo.md'), '# Demo');
      assert.deepEqual(await o.listLoopPlans(run.id), ['docs/plans/demo.md']);
      const loop = await o.startLoop(run.id, { mode: 'free', plan: 'docs/plans/demo.md', max_iterations: 2 });
      assert.equal(loop.loop_state, 'running');
      assert.ok(fs.existsSync(path.join(layout.repo, 'docs', 'loops', run.id + '.md')));
      assert.equal((await o.stopLoop(run.id)).loop_state, 'stopped');
      await o.cancelRun(run.id);
      assert.ok(!(await sandboxMachines(hcSandbox)).includes(machine), 'machine forgotten');
      for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(!alive(pid), 'its core stopped, and the agent with it');
      assert.ok(!fs.existsSync(layout.root), 'its folder removed');
    } finally {
      try {
        await execFileAsync('hc', ['server', 'stop', '--json'], { env: { ...process.env, HC_SESSION: machine } });
      } catch {
        // already stopped
      }
      await o.stop();
      process.env.HOME = savedHome;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a rebooted run waits for the person and relaunches its agent with a handoff', async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-host-hc-'));
    const savedHome = process.env.HOME;
    const home = path.join(dataDir, 'home');
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    process.env.HOME = home;
    const db = initDatabase(':memory:');
    const config = loadConfig({
      dbPath: ':memory:',
      dataDir,
      reconcileIntervalMs: 0,
      runnerLauncher: 'pi',
      agentCommand: ['sh', '-c', 'exec sleep 300'],
    });
    const docker = new Proxy(new DockerClient(), {
      get() {
        return async () => {
          throw new Error('Docker is unavailable');
        };
      },
    });
    const o = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      docker,
      config
    );
    const ticket = o.ticketRepo.create({ title: 'host reboot', repo_url: 'https://github.com/o/r.git', host: true });
    const run = o.createRun(ticket.id);
    const layout = hostRunLayout(dataDir, run.id);
    const machine = `bond-${run.id}`.toLowerCase();
    try {
      const started = await o.startRunForTest(run.id, { skipClone: true });
      assert.strictEqual(started.state, 'running', String(started.failure_reason));
      assert.ok(started.hc_terminal);

      // The machine restarted under the run: last activity before this boot, and the shutdown
      // took the run's core session (and its terminal) down.
      const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 10 * 60_000).toISOString();
      o.runRepo.update(run.id, { last_active_at: beforeBoot });
      await o.hcClient.stopSession(machine);
      // A real restart also forgets the terminal's record (the run's core is gone with it).
      await o.hcClient.killTerminal(started.hc_terminal);

      const reconciled = await o.reconcile({ boot: false });
      assert.deepStrictEqual(reconciled.runsMarkedFailed, []);
      assert.deepStrictEqual(reconciled.runsMarkedReboot, [run.id]);
      const after = o.runRepo.get(run.id);
      assert.strictEqual(after?.state, 'waiting');
      assert.match(after?.failure_reason ?? '', /se reinició/);

      // The person sees the closed agent and relaunches it from a handoff, in the clone.
      const closed = await o.getClosedAgents(run.id);
      assert.ok(closed.some((c) => c.name === 'gru'), JSON.stringify(closed));
      const options = await o.relaunchOptions(run.id, 'gru');
      const pick = options.agents.find((a) => a.available);
      if (!pick) {
        t.skip('no agent installed on this computer to relaunch with');
        return;
      }
      // Hermetic: the relaunched agent is a keep-alive, not a real one.
      o.bareAgentCommand = () => [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
      const fresh = await o.relaunchAgent(run.id, 'gru', { agent: pick.agent, reason: 'reinicio', handoff: 'Traspaso de prueba.' });
      assert.strictEqual(fresh.state, 'running');
      assert.ok(fresh.hc_terminal && fresh.hc_terminal !== run.hc_terminal);
      const term = await o.hcClient.getTerminal(fresh.hc_terminal);
      assert.strictEqual(term.state, 'live');
      assert.strictEqual(fs.realpathSync(term.cwd ?? ''), fs.realpathSync(layout.repo));
      const handoffDir = path.join(layout.bond, 'handoff');
      const handoffs = fs.readdirSync(handoffDir);
      assert.strictEqual(handoffs.length, 1);
      assert.match(fs.readFileSync(path.join(handoffDir, handoffs[0]), 'utf8'), /Traspaso de prueba/);

      await o.cancelRun(run.id);
      assert.strictEqual(o.runRepo.get(run.id)?.state, 'failed');
    } finally {
      try {
        await execFileAsync('hc', ['server', 'stop', '--json'], { env: { ...process.env, HC_SESSION: machine } });
      } catch {
        // already stopped
      }
      await o.stop();
      process.env.HOME = savedHome;
      fs.rmSync(dataDir, { recursive: true, force: true });
      db.close();
    }
  });
});

it('supervises a managed clone on its own hc machine and waits before publishing', { skip: process.platform === 'win32', timeout: 35000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervised-clone-'));
  const savedHome = process.env.HOME;
  const home = path.join(dataDir, 'home');
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  process.env.HOME = home;
  const db = initDatabase(':memory:');
  const config = loadConfig({
    dataDir, reconcileIntervalMs: 0, runnerLauncher: 'pi',
    agentCommand: ['sh', '-ec', [
      'sleep 2',
      'case "$BOND_AGENT" in',
      '  */dev-*) echo hello > feature && git add feature && git commit -m feature && bond-app loop submit "$(git rev-parse HEAD)" "tests passed" ;;',
      '  */rev-*) test -s feature && bond-app loop review approve "$(git rev-parse HEAD)" "verified" ;;',
      'esac',
      'exec sleep 60',
    ].join('\n')],
  });
  const o = new Orchestrator(new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), new DockerClient(), config);
  const ticket = o.ticketRepo.create({ title: 'supervised clone', repo_url: 'https://github.com/o/r.git', host: true, loop: { enabled: true } });
  const run = o.createRun(ticket.id);
  const layout = hostRunLayout(dataDir, run.id);
  try {
    await o.startRunForTest(run.id, { skipClone: true });
    const git = (...args: string[]) => execFileAsync('git', ['-C', layout.repo, ...args]);
    await git('init', '-q', '-b', ticket.target_branch);
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.org');
    await git('commit', '-q', '--allow-empty', '-m', 'start');
    await o.startLoop(run.id, { verify: 'test -s feature' });
    for (let i = 0; i < 160 && o.runRepo.get(run.id)?.loop_state === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const result = o.runRepo.get(run.id)!;
    assert.equal(result.loop_state, 'finished', JSON.stringify(result.loop_config));
    assert.equal(result.state, 'waiting');
    assert.equal(result.loop_config?.supervised?.acceptance, 'pending');
    assert.equal(fs.readFileSync(path.join(layout.repo, 'feature'), 'utf8').trim(), 'hello');
    assert.equal(o.deliveryOf(run.id), undefined);
  } finally {
    try { await o.cancelRun(run.id); } finally {
      await o.stop();
      db.close();
      process.env.HOME = savedHome;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
