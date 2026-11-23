import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { createServer } from '../../src/server/app.ts';
import type { HcClient } from '../../src/runner/hc-client.ts';

describe('P4: GET /runs/:id/terminals proxy and orchestrator.getRunTerminals', () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  function setup() {
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventRepo = new EventRepository(db);
    const eventBus = new EventBus(eventRepo);
    const docker = new DockerClient();
    const hcClient = new FakeHcClient();
    const config = loadConfig({
      dbPath: ':memory:',
      dataDir: ':memory:',
      instanceId: 'test-p4-terminals',
      analysisCommand: 'off',
    });
    const orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      docker,
      config,
      async () => {},
      hcClient as unknown as HcClient
    );
    return { ticketRepo, runRepo, hcClient, orchestrator, config };
  }

  it('returns 404 for unknown run id', async () => {
    const { orchestrator } = setup();
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/unknown-123/terminals`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 404);
    const body = (await res.json()) as { error: string };
    assert.strictEqual(body.error, "Run 'unknown-123' not found");
  });

  it('returns empty list for run with no container/machine', async () => {
    const { ticketRepo, orchestrator } = setup();
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const ticket = ticketRepo.create({ title: 'Unstarted Run', repo_url: 'https://github.com/org/repo.git' });
    const run = orchestrator.createRun(ticket.id);

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/${run.id}/terminals`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as any[];
    assert.deepStrictEqual(body, []);
  });

  it('lists live terminals with agent, state, status, turn, and where (filtering inactive/dead terminals)', async () => {
    const { ticketRepo, runRepo, hcClient, orchestrator } = setup();
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const ticket = ticketRepo.create({ title: 'Delegate Ticket', agent: 'pi', repo_url: 'https://github.com/org/repo.git' });
    const run = orchestrator.createRun(ticket.id);
    const machine = `bond-${run.id}`.toLowerCase();
    runRepo.update(run.id, {
      state: 'running',
      container_name: `bond-app-${run.id}`,
      hc_machine: machine,
      hc_terminal: `${machine}/t1`,
    });
    await hcClient.addMachine(machine, `bond-app-${run.id}`);

    // Set up terminals in fake hc:
    // 1. Leader terminal (t1, live)
    // 2. Delegate terminal (t2, agy, live)
    // 3. Finished delegate terminal (t3, exited with exit_code 0)
    // 4. Dead terminal (t4, state 'dead')
    hcClient.terminals = [
      {
        machine,
        address: `${machine}/t1`,
        argv: ['pi'],
        name: 'agent',
        cwd: '/workspace/repo',
        state: 'live',
        status: 'working',
        turn: 1,
        agent: 'pi',
      },
      {
        machine,
        address: `${machine}/t2`,
        argv: ['agy'],
        name: 'agy',
        cwd: '/workspace/repo',
        state: 'live',
        status: 'working',
        turn: 3,
        agent: 'agy',
      },
      {
        machine,
        address: `${machine}/t3`,
        argv: ['agy'],
        name: 'old-delegate',
        cwd: '/workspace/repo',
        state: 'exited',
        exit_code: 0,
        turn: 5,
        agent: 'agy',
      },
      {
        machine,
        address: `${machine}/t4`,
        argv: ['bash'],
        name: 'dead-shell',
        cwd: '/workspace/repo',
        state: 'dead',
        turn: 0,
      },
    ];

    // Request via /api/v1/runs/:id/terminals
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/${run.id}/terminals`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 200);
    const list = (await res.json()) as any[];
    assert.strictEqual(list.length, 2, 'Must include only live terminals (t1, t2), filtering t3 and t4');

    const [t1, t2] = list;
    assert.strictEqual(t1.address, `${machine}/t1`);
    assert.strictEqual(t1.agent, 'pi');
    assert.strictEqual(t1.state, 'live');
    assert.strictEqual(t1.where, '/workspace/repo');
    assert.strictEqual(t1.cwd, '/workspace/repo');
    assert.strictEqual(t1.turn, 1);

    assert.strictEqual(t2.address, `${machine}/t2`);
    assert.strictEqual(t2.agent, 'agy');
    assert.strictEqual(t2.state, 'live');
    assert.strictEqual(t2.where, '/workspace/repo');
    assert.strictEqual(t2.turn, 3);

    // Also verify route without /api/v1 prefix: GET /runs/:id/terminals
    const resNoPrefix = await fetch(`http://127.0.0.1:${addr.port}/runs/${run.id}/terminals`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(resNoPrefix.status, 200);
    const listNoPrefix = (await resNoPrefix.json()) as any[];
    assert.strictEqual(listNoPrefix.length, 2);
  });

  it('handles down or unreachable machine gracefully returning empty list with warning without breaking', async () => {
    const { ticketRepo, runRepo, hcClient, orchestrator } = setup();
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };

    const ticket = ticketRepo.create({ title: 'Machine Down Ticket', repo_url: 'https://github.com/org/repo.git' });
    const run = orchestrator.createRun(ticket.id);
    const machine = `bond-${run.id}`.toLowerCase();
    runRepo.update(run.id, {
      state: 'running',
      container_name: `bond-app-${run.id}`,
      hc_machine: machine,
    });

    // Make listTerminals simulate a crashed machine or hc daemon error
    hcClient.listTerminals = async () => {
      throw new Error('Connection refused: hc machine is down');
    };

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/runs/${run.id}/terminals`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}` },
    });
    assert.strictEqual(res.status, 200, 'Must return 200 without throwing 500');
    const body = (await res.json()) as any[];
    assert.deepStrictEqual(body, [], 'Must return empty list on down machine');
  });
});
