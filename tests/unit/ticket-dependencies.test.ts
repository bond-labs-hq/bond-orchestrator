import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import { createServer } from '../../src/server/app.ts';

const ticket = (id: string, depends_on?: string[]) => ({ id, title: id, repo_url: 'https://github.com/o/' + id, depends_on });
const edit = (ticket_id: string, depends_on: string[], expected: string[] = []) => ({ ticket_id, depends_on, expected });

it('migrates existing data, persists a fork and join, and requires explicit acceptance', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bond-dag-'));
  const file = join(dir, 'test.db');
  let db = initDatabase(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  let repo = new TicketRepository(db);
  repo.create(ticket('a'));
  db.exec('DROP TABLE ticket_dependencies; DROP TABLE ticket_deliveries');
  db.close();
  db = initDatabase(file);
  repo = new TicketRepository(db);
  assert.deepEqual(repo.get('a')!.depends_on, []);
  repo.create(ticket('b', ['a']));
  repo.create(ticket('c', ['a']));
  repo.create(ticket('d', ['b', 'c']));
  assert.throws(() => repo.acceptDelivery('a', repo.get('a')!.updated_at));
  repo.updateStatus('a', 'finished');
  assert.deepEqual(repo.pendingDependencies('b'), ['a']);
  assert.throws(() => repo.delete('a'), /pending/);
  assert.throws(() => repo.acceptDelivery('a', 'stale'));
  repo.acceptDelivery('a', repo.get('a')!.updated_at);
  db.close();
  db = initDatabase(file);
  repo = new TicketRepository(db);
  assert.deepEqual(repo.pendingDependencies('b'), []);
  assert.deepEqual(repo.pendingDependencies('c'), []);
  assert.deepEqual(repo.pendingDependencies('d').sort(), ['b', 'c']);
  repo.updateStatus('a', 'ready');
  assert.deepEqual(repo.pendingDependencies('b'), ['a']);
  repo.setDependencies([edit('b', [], ['a'])]);
  assert.deepEqual(repo.pendingDependencies('b'), []);
});

it('rolls back invalid creations, cross-hub bridges, stale edits and cycles atomically', () => {
  const db = initDatabase(':memory:');
  const repo = new TicketRepository(db);
  for (const id of ['a','b']) repo.create({ id, title: id, hub_url: 'https://github.com/o/' + id });
  for (const deps of [['c'], ['missing'], ['a','a'], ['a','b']]) {
    assert.throws(() => repo.create(ticket('c', deps)));
    assert.equal(repo.get('c'), null);
  }
  repo.create(ticket('c', ['a']));
  assert.throws(() => repo.setDependencies([edit('b', ['c'])]), /different hubs/);
  assert.throws(() => repo.setDependencies([edit('c', [])]), /changed/);
  assert.throws(() => repo.setDependencies([edit('a', ['c'])]), /cycle/);
  assert.throws(() => repo.setDependencies([edit('c', ['b'], ['a']), edit('b', ['c'])]), /cycle/);
  assert.deepEqual(repo.get('c')!.depends_on, ['a']);
  assert.throws(() => repo.update('a', { depends_on: [] }));
  assert.throws(() => repo.update('c', { repo_url: 'https://github.com/o/new' }));
  repo.updateStatus('b', 'running');
  assert.throws(() => repo.setDependencies([edit('b', ['a'])]), /ready/);
  db.close();
});

it('protects creation and starting a prepared Dockerless run via the HTTP API', async t => {
  const db = initDatabase(':memory:');
  const repo = new TicketRepository(db);
  const runs = new RunRepository(db);
  const config = loadConfig({ dbPath: ':memory:', dataDir: ':memory:', instanceId: 'dependency-test', analysisCommand: 'off' });
  const orch = new Orchestrator(repo, runs, new SettingsRepository(db), new EventBus(new EventRepository(db)),
    new DockerClient(), config, async () => {});
  repo.create(ticket('a'));
  repo.create({ id: 'b', title: 'Local', host_path: tmpdir() });
  repo.create(ticket('c', ['a']));
  const run = orch.createRun('b');
  const server = createServer(orch);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); db.close(); });
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/v1';
  const request = (path: string, body: unknown, method = 'POST') => fetch(endpoint + path, {
    method, headers: { Authorization: 'Bearer ' + config.authToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await request('/ticket-dependencies', { changes: [edit('b', ['a'])] }, 'PUT')).status, 200);
  assert.equal((await request('/ticket-dependencies', { changes: [edit('a', ['b'])] }, 'PUT')).status, 400);
  assert.equal((await request('/runs', { ticket_id: 'c' })).status, 400);
  assert.equal((await request('/runs/' + run.id + '/start', {})).status, 400);
  assert.equal(runs.get(run.id)!.state, 'ready');
  await assert.rejects(orch.deleteTicket('a', { force: true }), /dependencies/);
  repo.updateStatus('a', 'pr_ready');
  assert.equal((await request('/tickets/a/accept-delivery', { updated_at: repo.get('a')!.updated_at })).status, 200);
  assert.equal(runs.list().length, 1);
  assert.equal((await request('/runs', { ticket_id: 'c' })).status, 201);
});
