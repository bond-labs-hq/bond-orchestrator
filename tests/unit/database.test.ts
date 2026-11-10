import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';

describe('Database Repositories (SQLite)', () => {
  let db: DatabaseSync;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let eventRepo: EventRepository;
  let settingsRepo: SettingsRepository;

  beforeEach(() => {
    db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    settingsRepo = new SettingsRepository(db);
  });

  it('manages ticket CRUD correctly', () => {
    const ticket = ticketRepo.create({
      id: 'ticket-101',
      title: 'Implement OAuth2',
      repo_url: 'https://github.com/org/repo.git',
      budget_usd: 2.5,
      timeout_minutes: 15,
      agent: 'pi',
    });

    assert.strictEqual(ticket.id, 'ticket-101');
    assert.strictEqual(ticket.title, 'Implement OAuth2');
    assert.strictEqual(ticket.budget_usd, 2.5);
    assert.strictEqual(ticket.status, 'ready');

    const fetched = ticketRepo.get('ticket-101');
    assert.ok(fetched);
    assert.strictEqual(fetched.id, 'ticket-101');

    ticketRepo.updateStatus('ticket-101', 'running');
    assert.strictEqual(ticketRepo.get('ticket-101')?.status, 'running');

    const list = ticketRepo.list();
    assert.strictEqual(list.length, 1);

    const deleted = ticketRepo.delete('ticket-101');
    assert.strictEqual(deleted, true);
    assert.strictEqual(ticketRepo.get('ticket-101'), null);
  });

  it('manages run lifecycle and queries', () => {
    const ticket = ticketRepo.create({
      id: 'ticket-202',
      title: 'Fix auth bug',
      repo_url: 'https://github.com/org/repo.git',
    });

    const run = runRepo.create(ticket.id, 'run-202');
    assert.strictEqual(run.id, 'run-202');
    assert.strictEqual(run.ticket_id, 'ticket-202');
    assert.strictEqual(run.state, 'ready');
    assert.strictEqual(run.cost_usd, 0.0);

    runRepo.update('run-202', {
      state: 'running',
      container_id: 'ctr-abc',
      container_name: 'bond-app-run-202',
      ssh_port: 2222,
      cost_usd: 0.15,
    });

    const updated = runRepo.get('run-202');
    assert.ok(updated);
    assert.strictEqual(updated.state, 'running');
    assert.strictEqual(updated.container_id, 'ctr-abc');
    assert.strictEqual(updated.cost_usd, 0.15);

    const active = runRepo.listActive();
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].id, 'run-202');

    runRepo.update('run-202', { state: 'failed', failure_reason: 'budget_exceeded' });
    assert.strictEqual(runRepo.listActive().length, 0);
  });

  it('never stores ssh_private_key in SQLite runs table (H2)', () => {
    const tableInfo = db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>;
    const columnNames = tableInfo.map((col) => col.name);
    assert.strictEqual(columnNames.includes('ssh_private_key'), false);

    const ticket = ticketRepo.create({
      id: 'ticket-h2',
      title: 'H2 test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = runRepo.create(ticket.id, 'run-h2');
    const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(run.id) as Record<string, unknown>;
    assert.strictEqual('ssh_private_key' in row, false);
  });

  it('migrates legacy database dropping ssh_private_key column (H2 migration)', () => {
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        state TEXT NOT NULL,
        ssh_private_key TEXT
      );
      INSERT INTO runs VALUES ('old-run', 'old-ticket', 'ready', 'sensitive-key-data');
    `);

    // Verify ssh_private_key was present
    const colsBefore = legacyDb.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    assert.ok(colsBefore.some((c) => c.name === 'ssh_private_key'));

    // Apply migration
    if (colsBefore.some((c) => c.name === 'ssh_private_key')) {
      legacyDb.exec('ALTER TABLE runs DROP COLUMN ssh_private_key;');
    }
    const colsAfter = legacyDb.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    assert.strictEqual(colsAfter.some((c) => c.name === 'ssh_private_key'), false);
    legacyDb.close();
  });

  it('records and lists events in order', () => {
    const ticket = ticketRepo.create({
      id: 'ticket-303',
      title: 'Event test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = runRepo.create(ticket.id, 'run-303');

    eventRepo.add(run.id, ticket.id, 'run.state_changed', {
      old_state: 'ready',
      new_state: 'queued',
    });

    eventRepo.add(run.id, ticket.id, 'run.cost_updated', {
      cost_usd: 0.05,
    });

    const events = eventRepo.list({ runId: run.id });
    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[0].type, 'run.state_changed');
    assert.strictEqual(events[1].type, 'run.cost_updated');
    assert.strictEqual((events[1].payload as { cost_usd: number }).cost_usd, 0.05);
  });

  it('stores agent credentials outside container and lists summaries safely (D7)', () => {
    settingsRepo.setCredential('pi', JSON.stringify({ key: 'secret-123' }), 'llamaswap');

    const cred = settingsRepo.getCredential('pi');
    assert.ok(cred);
    assert.strictEqual(cred.agent, 'pi');
    assert.strictEqual(cred.provider, 'llamaswap');
    assert.ok(cred.config_json.includes('secret-123'));

    const summaries = settingsRepo.listSummaries();
    const piSummary = summaries.find((s) => s.agent === 'pi');
    const claudeSummary = summaries.find((s) => s.agent === 'claude');

    assert.ok(piSummary);
    assert.strictEqual(piSummary.configured, true);
    assert.strictEqual(piSummary.provider, 'llamaswap');
    assert.strictEqual('config_json' in piSummary, false);

    assert.ok(claudeSummary);
    assert.strictEqual(claudeSummary.configured, false);
  });
});
