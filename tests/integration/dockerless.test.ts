import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { initDatabase } from '../../src/db/database.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import type { Run, Ticket } from '../../src/types.ts';
import { createServer } from '../../src/server/app.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

const sandbox = useHcSandbox();
after(() => sandbox.cleanup());

it('creates, launches, reconciles and cancels a Dockerless ticket through the API', async () => {
  const workspace = path.join(sandbox.root, 'local workspace');
  fs.mkdirSync(workspace);
  const db = initDatabase(':memory:');
  const dockerCalls: string[] = [];
  let dockerAvailable = false;
  const docker = new Proxy(new DockerClient(), {
    get(_target, property) {
      return async () => {
        if (dockerAvailable && ['listManagedContainers', 'listManagedNetworks', 'listManagedVolumes'].includes(String(property))) {
          return [];
        }
        dockerCalls.push(String(property));
        throw new Error('Docker is unavailable');
      };
    },
  });
  const config = loadConfig({
    dataDir: sandbox.root,
    agentCommand: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
  });
  const orchestrator = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), docker, config,
  );
  const server = createServer(orchestrator);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const request = (route: string, method: string, body?: object) => fetch(
      `http://127.0.0.1:${address.port}/api/v1${route}`, {
        method,
        headers: { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );

    const invalid = await request('/tickets', 'POST', { title: 'Local', host_path: 'relative/path' });
    assert.equal(invalid.status, 400, await invalid.text());

    const created = await request('/tickets', 'POST', { title: 'Local', host_path: workspace, story: 'Test' });
    assert.equal(created.status, 201);
    const ticket = await created.json() as Ticket;
    assert.equal(ticket.host_path, workspace);

    const initialMachines = await sandboxMachines(sandbox);
    const runCreated = await request('/runs', 'POST', { ticket_id: ticket.id });
    assert.equal(runCreated.status, 201);
    const initialRun = await runCreated.json() as Run;
    const started = await request(`/runs/${initialRun.id}/start`, 'POST', {});
    const run = await started.json() as Run;
    assert.equal(started.status, 200, JSON.stringify(run));
    assert.equal(run.state, 'running');
    assert.equal(run.hc_machine, undefined);
    assert.equal(run.container_name, undefined);
    assert.ok(run.hc_terminal);
    assert.deepEqual(await sandboxMachines(sandbox), initialMachines);
    const [terminal] = await orchestrator.getRunTerminals(run.id);
    assert.equal(terminal.address, run.hc_terminal);
    assert.equal(terminal.cwd, workspace);
    assert.deepEqual(dockerCalls, []);

    const reconciled = await orchestrator.reconcile();
    assert.deepEqual(reconciled.runsMarkedFailed, []);
    assert.deepEqual(dockerCalls.splice(0), ['listManagedContainers']);
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'running');

    dockerAvailable = true;
    await orchestrator.reconcile({ boot: false });
    await orchestrator.reconcile({ boot: false });
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'running');

    const cancelled = await request(`/runs/${run.id}/cancel`, 'POST', {});
    assert.equal(cancelled.status, 200, await cancelled.text());
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'failed');
    assert.equal(orchestrator.runRepo.get(run.id)?.hc_terminal, undefined);
    assert.notEqual((await sandbox.hc(['get', run.hc_terminal, '--json'])).code, 0);
    assert.equal(fs.statSync(workspace).isDirectory(), true);
    assert.deepEqual(dockerCalls, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

it('a Dockerless run survives a machine reboot as waiting and relaunches its agent with a handoff', async (t) => {
  const workspace = path.join(sandbox.root, 'reboot workspace');
  fs.mkdirSync(workspace);
  const db = initDatabase(':memory:');
  const docker = new Proxy(new DockerClient(), {
    get(_target, property) {
      return async () => {
        throw new Error('Docker is unavailable');
      };
    },
  });
  const config = loadConfig({
    dataDir: sandbox.root,
    agentCommand: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
  });
  const orchestrator = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), docker, config,
  );
  const server = createServer(orchestrator);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const request = (route: string, method: string, body?: object) => fetch(
      `http://127.0.0.1:${address.port}/api/v1${route}`, {
        method,
        headers: { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );

    const created = await request('/tickets', 'POST', { title: 'Reboot', host_path: workspace, story: 'Test' });
    assert.equal(created.status, 201);
    const ticket = await created.json() as Ticket;
    const runCreated = await request('/runs', 'POST', { ticket_id: ticket.id });
    assert.equal(runCreated.status, 201);
    const started = await request(`/runs/${(await runCreated.json() as Run).id}/start`, 'POST', {});
    assert.equal(started.status, 200);
    const run = await started.json() as Run;
    assert.equal(run.state, 'running');
    assert.ok(run.hc_terminal);

    // The machine restarted under the run: its last activity is before this boot and the
    // shutdown took its terminal down (the record stays, finished — like `hc ls --all` shows).
    const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 10 * 60_000).toISOString();
    orchestrator.runRepo.update(run.id, { last_active_at: beforeBoot });
    const killed = await sandbox.hc(['kill', run.hc_terminal, '--json']);
    assert.equal(killed.code, 0, killed.stderr);

    const reconciled = await orchestrator.reconcile({ boot: false });
    assert.deepEqual(reconciled.runsMarkedFailed, []);
    assert.deepEqual(reconciled.runsMarkedReboot, [run.id]);
    const after = orchestrator.runRepo.get(run.id);
    assert.equal(after?.state, 'waiting');
    assert.match(after?.failure_reason ?? '', /se reinició/);
    assert.equal(ticketRepoStatus(orchestrator, ticket.id), 'waiting');

    // The person relaunches the agent: the run's terminal, with a handoff, in the same folder.
    const name = `bond-${run.id.toLowerCase()}`;
    const closed = await orchestrator.getClosedAgents(run.id);
    assert.ok(closed.some((c) => c.name === name), JSON.stringify(closed));
    const options = await request(`/runs/${run.id}/agents/${encodeURIComponent(name)}/relaunch`, 'GET');
    const optionsText = await options.text();
    assert.equal(options.status, 200, optionsText);
    const preview = JSON.parse(optionsText) as { from: string; cwd: string; agents: Array<{ agent: string; available: boolean; reason?: string }> };
    assert.equal(preview.cwd, workspace);
    const pick = preview.agents.find((a) => a.available);
    if (!pick) {
      t.skip('no agent installed on this computer to relaunch with');
      return;
    }
    const relaunched = await request(`/runs/${run.id}/agents/${encodeURIComponent(name)}/relaunch`, 'POST', {
      agent: pick.agent,
      handoff: 'Traspaso de prueba: continúa desde aquí.',
    });
    const relaunchedText = await relaunched.text();
    assert.equal(relaunched.status, 200, relaunchedText);
    const fresh = JSON.parse(relaunchedText) as Run;
    assert.equal(fresh.state, 'running');
    assert.ok(fresh.hc_terminal && fresh.hc_terminal !== run.hc_terminal);
    const term = await orchestrator.hcClient.getTerminal(fresh.hc_terminal);
    assert.equal(term.state, 'live');
    assert.equal(term.cwd, workspace);
    assert.equal(term.labels?.['bond.run'], run.id);
    const handoffDir = path.join(sandbox.root, 'runs', run.id, '.bond-app', 'handoff');
    const handoffs = fs.readdirSync(handoffDir);
    assert.equal(handoffs.length, 1);
    assert.match(fs.readFileSync(path.join(handoffDir, handoffs[0]), 'utf8'), /Traspaso de prueba/);

    const cancelled = await request(`/runs/${run.id}/cancel`, 'POST', {});
    assert.equal(cancelled.status, 200, await cancelled.text());
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'failed');
    assert.equal(fs.statSync(workspace).isDirectory(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

function ticketRepoStatus(orchestrator: Orchestrator, ticketId: string): string | undefined {
  return orchestrator.ticketRepo.get(ticketId)?.status;
}
