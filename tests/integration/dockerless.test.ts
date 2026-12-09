import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
