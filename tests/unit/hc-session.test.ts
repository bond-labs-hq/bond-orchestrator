import { describe, it } from 'node:test';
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
import { DockerClient, type ContainerStartOptions, type DockerContainerSummary } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig, parseAgentCommand, type AppConfig } from '../../src/config.ts';
import {
  HcClient,
  HcError,
  compareVersions,
  machineNameForRun,
  viaCommandFor,
  type HcExec,
} from '../../src/runner/hc-client.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

class FakeDocker extends DockerClient {
  removedContainers: string[] = [];
  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }
  override async createAndStartContainer(options: ContainerStartOptions) {
    return {
      containerId: `ctr-${options.runId}`,
      containerName: `bond-app-${options.runId}`,
      networkName: options.network || `bond-net-${options.runId}`,
    };
  }
  override async waitForHealthy(): Promise<boolean> {
    return true;
  }
  override async listManagedContainers(): Promise<DockerContainerSummary[]> {
    return [];
  }
  override async listManagedNetworks() {
    return [];
  }
  override async stopAndRemoveContainer(containerName: string) {
    this.removedContainers.push(containerName);
    return 1;
  }
  override async removeNetwork() {}
  override async exec() {
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }
  override async injectStdin() {
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  }
}

function setup(
  overrides: Partial<AppConfig> = {},
  hc: HcClient = new FakeHcClient(),
  docker: FakeDocker = new FakeDocker()
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-hc-'));
  const db = initDatabase(':memory:');
  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const eventBus = new EventBus(new EventRepository(db));
  const config = loadConfig({ dataDir: tempDir, dbPath: ':memory:', reconcileIntervalMs: 0, ...overrides });
  const orchestrator = new Orchestrator(ticketRepo, runRepo, settingsRepo, eventBus, docker, config, undefined, hc);
  const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
  return { orchestrator, ticketRepo, runRepo, docker, cleanup };
}

describe('hc client (P3, D19)', () => {
  it('derives a lowercase machine name per run and a docker exec --via command', () => {
    assert.strictEqual(machineNameForRun('run-20261111T101010-abc123'), 'bond-run-20261111t101010-abc123');
    assert.strictEqual(
      viaCommandFor('bond-app-run-1'),
      `docker exec -i -u runner -w /home/runner bond-app-run-1 sh -c '[ -r /home/runner/.config/bond-app/agent-env.sh ] && . /home/runner/.config/bond-app/agent-env.sh; exec sh -c "$1"' bond-app-agent-env`
    );
    // Negative: a container name that could inject shell words is refused.
    for (const bad of ['a b', 'x;rm -rf /', '$(id)', '-u root']) {
      assert.throws(() => viaCommandFor(bad), HcError, bad);
    }
    assert.throws(() => machineNameForRun('bad id!'), HcError);
  });

  it('calls hc with the documented arguments and parses JSON', async () => {
    const calls: string[][] = [];
    const exec: HcExec = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'run') return { stdout: '{"address":"bond-r1/t1","state":"live"}', stderr: '' };
      if (args[0] === 'machine' && args[1] === 'ls') return { stdout: '{"machines":[{"name":"bond-r1"}]}', stderr: '' };
      return { stdout: '{}', stderr: '' };
    };
    const hc = new HcClient('hc', exec);
    await hc.addMachine('bond-r1', 'bond-app-r1');
    assert.deepStrictEqual(calls[0], [
      'machine', 'add', '--via', `docker exec -i -u runner -w /home/runner bond-app-r1 sh -c '[ -r /home/runner/.config/bond-app/agent-env.sh ] && . /home/runner/.config/bond-app/agent-env.sh; exec sh -c "$1"' bond-app-agent-env`,
      '--name', 'bond-r1', '--install', '--json',
    ]);
    const address = await hc.startTerminal('bond-r1', ['pi', 'fix the bug'], '/workspace/repo');
    assert.strictEqual(address, 'bond-r1/t1');
    assert.deepStrictEqual(calls[1], [
      'run', '--on', 'bond-r1', '--bg', '--json', '--no-parent', '--no-notify',
      '--keep', '--label', 'herdr.space=s1', '--label', 'herdr.tab=t1',
      '--name', 'gru', '--cwd', '/workspace/repo', '--', 'pi', 'fix the bug',
    ]);
    assert.deepStrictEqual(await hc.listMachines(), ['bond-r1']);
  });

  it('treats an unknown machine on rm as already gone, and surfaces other hc errors', async () => {
    const failing = (kind: string): HcExec => async () => {
      const err = new Error('exit 4') as Error & { stderr: string };
      err.stderr = JSON.stringify({ error: { kind, message: `${kind} happened`, hint: '' } });
      throw err;
    };
    await new HcClient('hc', failing('machine_unknown')).removeMachine('bond-x');
    await assert.rejects(
      () => new HcClient('hc', failing('unreachable')).removeMachine('bond-x'),
      (e: unknown) => e instanceof HcError && e.kind === 'unreachable'
    );
    const missing: HcExec = async () => {
      const err = new Error('spawn hc ENOENT') as Error & { code: string };
      err.code = 'ENOENT';
      throw err;
    };
    await assert.rejects(
      () => new HcClient('hc', missing).addMachine('bond-x', 'bond-app-x'),
      (e: unknown) => e instanceof HcError && e.kind === 'not_installed'
    );
  });

  it('compares dotted versions', () => {
    assert.strictEqual(compareVersions('0.1.17', '0.1.17'), 0);
    assert.strictEqual(compareVersions('0.1.20', '0.1.17'), 1);
    assert.strictEqual(compareVersions('v0.1.9', '0.1.12'), -1);
    assert.strictEqual(compareVersions('0.2', '0.1.99'), 1);
  });

  it('parses BOND_APP_AGENT_COMMAND as a non-empty JSON array of strings', () => {
    assert.strictEqual(parseAgentCommand(undefined), null);
    assert.deepStrictEqual(parseAgentCommand('["bash","-l"]'), ['bash', '-l']);
    for (const bad of ['bash', '[]', '[1]', '{"a":1}', '[""]']) {
      assert.throws(() => parseAgentCommand(bad), Error, bad);
    }
  });
});

describe('Orchestrator hc session (P3 criteria 3 and 4, unit level)', () => {
  it('registers the run container as an hc machine, starts the agent terminal, and forgets the machine on cancel', async () => {
    const hc = new FakeHcClient();
    // P5 (D-G): the default launcher wraps the agent in `bond tui`; this test covers the
    // machine/terminal wiring, so it pins the bare launcher (the bond default is covered
    // in launcher-bond.test.ts).
    const { orchestrator, ticketRepo, runRepo, docker, cleanup } = setup({ runnerLauncher: 'pi' }, hc);
    try {
      const ticket = ticketRepo.create({
        title: 'hc', repo_url: 'https://github.com/org/repo.git', agent: 'pi', prompt: 'arregla el test',
      });
      const run = orchestrator.createRun(ticket.id);
      const started = await orchestrator.startRunForTest(run.id, { skipClone: true });

      const machine = `bond-${run.id}`.toLowerCase();
      assert.strictEqual(started.state, 'running');
      assert.strictEqual(started.hc_machine, machine);
      assert.strictEqual(started.hc_terminal, `${machine}/t1`);
      assert.ok(hc.machines.has(machine));
      assert.deepStrictEqual(hc.terminals[0].argv, ['pi', 'arregla el test'], 'the ticket agent with its prompt');
      assert.strictEqual(hc.terminals[0].cwd, '/workspace');

      await orchestrator.cancelRun(run.id);
      assert.strictEqual(hc.machines.has(machine), false, 'machine forgotten on cancel (negative)');
      assert.ok(docker.removedContainers.includes(`bond-app-${run.id}`));
      const after = runRepo.get(run.id)!;
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.hc_machine, undefined);
      assert.strictEqual(after.hc_terminal, undefined);
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('uses BOND_APP_AGENT_COMMAND (config.agentCommand) instead of the ticket agent', async () => {
    const hc = new FakeHcClient();
    const { orchestrator, ticketRepo, cleanup } = setup({ agentCommand: ['bash'] }, hc);
    try {
      // pi: an agent without its own login (agy, claude, codex and copilot block without one).
      const ticket = ticketRepo.create({ title: 'stub', repo_url: 'https://github.com/org/repo.git', agent: 'pi' });
      const run = orchestrator.createRun(ticket.id);
      await orchestrator.startRunForTest(run.id, { skipClone: true });
      assert.deepStrictEqual(hc.terminals[0].argv, ['bash']);
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('fails the start and removes container and machine when the hc terminal cannot start', async () => {
    class BrokenTerminalHc extends FakeHcClient {
      override async startTerminal(): Promise<string> {
        throw new HcError('spawn failed', 'spawn_failed');
      }
    }
    const hc = new BrokenTerminalHc();
    const { orchestrator, ticketRepo, runRepo, docker, cleanup } = setup({}, hc);
    try {
      const ticket = ticketRepo.create({ title: 'broken', repo_url: 'https://github.com/org/repo.git' });
      const run = orchestrator.createRun(ticket.id);
      await assert.rejects(() => orchestrator.startRunForTest(run.id, { skipClone: true }), /spawn failed/);
      const after = runRepo.get(run.id)!;
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.failure_reason, 'container_error');
      const failed = orchestrator.eventBus.eventRepo.list({ runId: run.id }).map((e) => e.payload as unknown as { event?: string; payload: { error: string } }).find((p) => p.event === 'run.start_failed');
      assert.ok(failed, 'the start error is kept as an event');
      assert.match(failed.payload.error, /spawn failed/);
      assert.strictEqual(hc.machines.size, 0, 'no hc machine left behind');
      assert.ok(docker.removedContainers.includes(`bond-app-${run.id}`));
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('keeps the run cleanup_pending when hc cannot forget the machine, and still removes the container', async () => {
    class StuckRmHc extends FakeHcClient {
      override async removeMachine(): Promise<void> {
        throw new HcError('core unreachable', 'unreachable');
      }
    }
    const hc = new StuckRmHc();
    const { orchestrator, ticketRepo, runRepo, docker, cleanup } = setup({}, hc);
    try {
      const ticket = ticketRepo.create({ title: 'stuck', repo_url: 'https://github.com/org/repo.git' });
      const run = orchestrator.createRun(ticket.id);
      await orchestrator.startRunForTest(run.id, { skipClone: true });
      const { run: cancelled } = await orchestrator.cancelRun(run.id);
      assert.strictEqual(cancelled.state, 'failed');
      assert.strictEqual(runRepo.get(run.id)!.cleanup_pending, true, 'retried by the periodic sweep');
      assert.ok(docker.removedContainers.includes(`bond-app-${run.id}`), 'container removed anyway');
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('fails the start when the agent exits right away (review M1)', async () => {
    class ExitingAgentHc extends FakeHcClient {
      override async assertTerminalAlive(address: string): Promise<void> {
        throw new HcError(`The agent exited right after starting (exit code 127) in ${address}`, 'agent_exited');
      }
    }
    const hc = new ExitingAgentHc();
    const { orchestrator, ticketRepo, runRepo, cleanup } = setup({}, hc);
    try {
      const ticket = ticketRepo.create({ title: 'exits', repo_url: 'https://github.com/org/repo.git' });
      const run = orchestrator.createRun(ticket.id);
      await assert.rejects(() => orchestrator.startRunForTest(run.id, { skipClone: true }), /exited right after starting/);
      assert.strictEqual(runRepo.get(run.id)!.state, 'failed');
      assert.strictEqual(runRepo.get(run.id)!.failure_reason, 'agent_exited', 'not the generic container_error');
      assert.strictEqual(hc.machines.size, 0);
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('reconcile forgets bond-* machines of finished runs, keeps active and unknown ones (review M2)', async () => {
    const hc = new FakeHcClient();
    const { orchestrator, ticketRepo, runRepo, cleanup } = setup({}, hc);
    try {
      const t1 = ticketRepo.create({ title: 'done', repo_url: 'https://github.com/org/repo.git' });
      const done = runRepo.create(t1.id, 'run-done');
      runRepo.update(done.id, { state: 'failed' });
      const t2 = ticketRepo.create({ title: 'active', repo_url: 'https://github.com/org/repo.git' });
      const active = runRepo.create(t2.id, 'run-active');
      hc.machines.add('bond-run-done');
      hc.machines.add('bond-run-active');
      hc.machines.add('bond-run-other-instance');
      hc.machines.add('spike-hc');
      void active;
      await orchestrator.reconcile({ boot: false });
      assert.deepStrictEqual([...hc.machines].sort(), ['bond-run-active', 'bond-run-other-instance', 'spike-hc']);
      hc.machines.add('bond-run-done');
      await orchestrator.reconcile({ boot: true });
      assert.strictEqual(hc.machines.has('bond-run-done'), false);
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('reconcile preserves hc machines for runs in waiting and finished states', async () => {
    const hc = new FakeHcClient();
    const { orchestrator, ticketRepo, runRepo, cleanup } = setup({}, hc);
    try {
      const t1 = ticketRepo.create({ title: 'waiting', repo_url: 'https://github.com/org/repo.git' });
      const waiting = runRepo.create(t1.id, 'run-waiting');
      runRepo.update(waiting.id, { state: 'waiting' });

      const t2 = ticketRepo.create({ title: 'finished', repo_url: 'https://github.com/org/repo.git' });
      const finished = runRepo.create(t2.id, 'run-finished');
      runRepo.update(finished.id, { state: 'finished' });

      hc.machines.add('bond-run-waiting');
      hc.machines.add('bond-run-finished');

      await orchestrator.reconcile({ boot: false });
      assert.strictEqual(hc.machines.has('bond-run-waiting'), true, 'waiting machine must be preserved');
      assert.strictEqual(hc.machines.has('bond-run-finished'), true, 'finished machine must be preserved');
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });

  it('sweepOrphanMachines leaves machines pointing to another instance container untouched', async () => {
    class MultiInstanceDocker extends FakeDocker {
      override async listManagedContainers() {
        return [
          {
            id: 'c-other',
            name: 'bond-app-run-other',
            status: 'Up',
            runId: 'run-other',
            instanceId: 'different-instance-id',
          },
        ];
      }
    }
    const hc = new FakeHcClient();
    const docker = new MultiInstanceDocker();
    const { orchestrator, cleanup } = setup({}, hc, docker);
    try {
      await hc.addMachine('bond-run-other', 'bond-app-run-other');
      await orchestrator.reconcile({ boot: false });
      assert.strictEqual(hc.machines.has('bond-run-other'), true, 'foreign instance machine must be kept');
    } finally {
      await orchestrator.stop();
      cleanup();
    }
  });
});
