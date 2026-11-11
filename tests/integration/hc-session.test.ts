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
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

const execFileAsync = promisify(execFile);

// Every hc call of this file goes to a throwaway session, never the user's core.
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

/**
 * P3 criteria 3 and 4 (D19), with real Docker and a real hc: the run's container is an hc
 * machine reached by docker exec, the agent terminal there accepts typing as `runner`, and
 * after the run nothing is left (machine, container, network). No SSH anywhere.
 */
describe('Integration: run session through hc, without SSH (P3 criteria 3 and 4)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  let tempDir: string;
  const instanceId = `test-hc-${Date.now()}`;
  let runId: string | null = null;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hc-test-'));
    const db = initDatabase(':memory:');
    dockerClient = new DockerClient();
    const config = loadConfig({ agentCommand: ['bash'], dbPath: ':memory:', dataDir: tempDir, instanceId });
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      dockerClient,
      config
    );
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
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // P5 (criterion 7): herdr is back (bond team in each run), pinned like hc; still no sshd
  // and no published ports.
  it('the runner image carries pinned hc and herdr, no sshd and no exposed ports', async () => {
    const image = orchestrator.config.runnerImage;
    const { stdout } = await execFileAsync('docker', [
      'run', '--rm', '--entrypoint', 'sh', image, '-c',
      'hc --version; herdr --version; command -v sshd >/dev/null && echo HAS_sshd; true',
    ]);
    assert.match(stdout, /hc 0\.1\.17/);
    assert.match(stdout, /herdr 0\.9\.3/);
    assert.ok(!stdout.includes('HAS_sshd'), 'no sshd in the image');
    const ports = await execFileAsync('docker', ['image', 'inspect', image, '--format', '{{json .Config.ExposedPorts}}']);
    assert.strictEqual(ports.stdout.trim(), 'null', 'no exposed ports');
    const dockerfile = fs.readFileSync(new URL('../../runner/Dockerfile', import.meta.url), 'utf8');
    assert.match(dockerfile, /ARG HC_SHA256=[0-9a-f]{64}/);
    assert.match(dockerfile, /ARG HERDR_SHA256=[0-9a-f]{64}/);
    assert.match(dockerfile, /sha256sum -c -/);
  });

  it('registers the container as an hc machine, opens a writable agent terminal as runner, and removes everything on cancel', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'hc session',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    const started = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(started.state, 'running');
    const machine = `bond-${run.id}`.toLowerCase();
    assert.strictEqual(started.hc_machine, machine);
    assert.strictEqual(started.hc_terminal, `${machine}/t1`);
    assert.ok((await sandboxMachines(hcSandbox)).includes(machine), 'machine listed by hc machine ls');

    // Hardened like P1 and nothing published on the host.
    const insp = (await dockerClient.inspectContainer(started.container_name!))!;
    const hostConfig = insp.HostConfig as {
      CapDrop?: string[]; SecurityOpt?: string[]; PortBindings?: Record<string, unknown>; Init?: boolean;
    };
    assert.deepStrictEqual(hostConfig.CapDrop, ['ALL']);
    assert.ok(hostConfig.SecurityOpt?.includes('no-new-privileges'));
    assert.strictEqual(Object.keys(hostConfig.PortBindings ?? {}).length, 0, 'no published ports');
    assert.strictEqual(hostConfig.Init, true);
    const ports = (insp.NetworkSettings as { Ports?: Record<string, unknown[] | null> }).Ports ?? {};
    assert.strictEqual(Object.values(ports).filter((b) => Array.isArray(b) && b.length > 0).length, 0);

    // Criterion 3 (hc level): the terminal accepts typing and runs as runner in the container.
    const terminal = started.hc_terminal!;
    const marker = `bond-p3-${Date.now()}`;
    const sent = await hcSandbox.hc(['send', terminal, `echo ${marker}-$(whoami)-$(hostname)`]);
    assert.strictEqual(sent.code, 0, `hc send failed: ${sent.stderr}`);
    const containerHost = String((insp.Config as { Hostname?: string }).Hostname);
    let screen = '';
    for (let i = 0; i < 40 && !screen.includes(`${marker}-runner-${containerHost}`); i++) {
      await new Promise((r) => setTimeout(r, 250));
      screen = (await hcSandbox.hc(['read', terminal, '--lines', '20'])).stdout;
    }
    assert.ok(screen.includes(`${marker}-runner-${containerHost}`), `typed command ran as runner in the container: ${screen}`);

    // Criterion 4 (negative): after the run, no machine, no container, no network.
    const { durationMs } = await orchestrator.cancelRun(run.id);
    assert.ok(durationMs < 15000, `cancel took ${durationMs} ms`);
    runId = null;
    assert.strictEqual((await sandboxMachines(hcSandbox)).includes(machine), false, 'machine gone from hc machine ls');
    assert.strictEqual(await dockerClient.inspectContainer(started.container_name!), null, 'container removed');
    const nets = await dockerClient.listManagedNetworks(instanceId);
    assert.strictEqual(nets.length, 0, 'run network removed');
    const after = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(after.state, 'failed');
    assert.strictEqual(after.hc_machine, undefined);
  });

  it('fails the start and cleans up when the agent command exits at once (review M1, negative)', async () => {
    const db = initDatabase(':memory:');
    const failing = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      dockerClient,
      loadConfig({ agentCommand: ['false'], dbPath: ':memory:', dataDir: tempDir, instanceId })
    );
    try {
      const ticket = failing.ticketRepo.create({ title: 'exits', repo_url: 'https://github.com/org/repo.git' });
      const run = failing.createRun(ticket.id);
      await assert.rejects(() => failing.startRunForTest(run.id, { skipClone: true }), /exited right after starting/);
      const after = failing.runRepo.get(run.id)!;
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.failure_reason, 'container_error');
      const machine = `bond-${run.id}`.toLowerCase();
      assert.strictEqual((await sandboxMachines(hcSandbox)).includes(machine), false);
      assert.strictEqual(await dockerClient.inspectContainer(`bond-app-${run.id}`), null);
    } finally {
      await failing.stop();
    }
  });
});
