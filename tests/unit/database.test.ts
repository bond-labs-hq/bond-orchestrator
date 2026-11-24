import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

  it('defaults timeout_minutes to 0 (no timeout) and validates it accepts 0 but not negatives/NaN/Infinity', () => {
    const ticket = ticketRepo.create({
      id: 'ticket-timeout-default',
      title: 'Timeout default and validation',
      repo_url: 'https://github.com/org/repo.git',
    });
    assert.strictEqual(ticket.timeout_minutes, 0);

    const explicit = ticketRepo.create({
      id: 'ticket-timeout-zero',
      title: 'Explicit zero timeout',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 0,
    });
    assert.strictEqual(explicit.timeout_minutes, 0);

    const positive = ticketRepo.create({
      id: 'ticket-timeout-positive',
      title: 'Positive timeout still fine',
      repo_url: 'https://github.com/org/repo.git',
      timeout_minutes: 30,
    });
    assert.strictEqual(positive.timeout_minutes, 30);

    for (const bad of [-1, -20, NaN, Infinity, -Infinity, 'abc']) {
      assert.throws(
        () =>
          ticketRepo.create({
            id: `ticket-timeout-bad-${String(bad)}`,
            title: 'Bad timeout',
            repo_url: 'https://github.com/org/repo.git',
            timeout_minutes: bad as unknown as number,
          }),
        /timeout_minutes/,
        `create must reject timeout_minutes=${String(bad)}`
      );
    }

    // update: accepts 0 and positives, rejects negatives, NaN and Infinity.
    assert.strictEqual(ticketRepo.update(ticket.id, { timeout_minutes: 0 })!.timeout_minutes, 0);
    assert.strictEqual(ticketRepo.update(ticket.id, { timeout_minutes: 45 })!.timeout_minutes, 45);
    assert.strictEqual(ticketRepo.update(ticket.id, { timeout_minutes: 0 })!.timeout_minutes, 0);
    for (const bad of [-5, NaN, Infinity]) {
      assert.throws(
        () => ticketRepo.update(ticket.id, { timeout_minutes: bad }),
        /timeout_minutes/,
        `update must reject timeout_minutes=${String(bad)}`
      );
    }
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
      hc_machine: 'bond-run-202',
      hc_terminal: 'bond-run-202/t1',
      cost_usd: 0.15,
    });

    const updated = runRepo.get('run-202');
    assert.ok(updated);
    assert.strictEqual(updated.state, 'running');
    assert.strictEqual(updated.container_id, 'ctr-abc');
    assert.strictEqual(updated.hc_terminal, 'bond-run-202/t1');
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

  it('migrates legacy file database through initDatabase and wipes old key bytes (H2, M-E)', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-mig-'));
    const dbFile = path.join(tempDir, 'legacy.db');
    const sensitiveKey = 'super-secret-ssh-private-key-to-wipe-999';

    try {
      // 1. Seed file DB with legacy schema containing ssh_private_key
      const legacyDb = new DatabaseSync(dbFile);
      legacyDb.exec('PRAGMA journal_mode = WAL;');
      legacyDb.exec(`
        CREATE TABLE tickets (id TEXT PRIMARY KEY, title TEXT, repo_url TEXT, target_branch TEXT, created_at TEXT, updated_at TEXT);
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          state TEXT NOT NULL,
          ssh_private_key TEXT,
          ssh_port INTEGER,
          private_key_path TEXT,
          cost_usd REAL NOT NULL DEFAULT 0.0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO runs (id, ticket_id, state, ssh_private_key, created_at, updated_at)
        VALUES ('run-old', 'ticket-old', 'ready', '${sensitiveKey}', '2026-01-01', '2026-01-01');
      `);
      legacyDb.close();

      // Verify the raw file contains the sensitive key bytes before migration
      const rawBefore = fs.readFileSync(dbFile);
      assert.ok(
        rawBefore.includes(sensitiveKey),
        'Raw database file must contain sensitive key before migration'
      );

      // 2. Call initDatabase to execute real migration
      const migratedDb = initDatabase(dbFile);

      // Verify schema after migration
      const colsAfter = migratedDb
        .prepare('PRAGMA table_info(runs)')
        .all() as Array<{ name: string }>;
      const colNamesAfter = colsAfter.map((c) => c.name);

      assert.strictEqual(
        colNamesAfter.includes('ssh_private_key'),
        false,
        'ssh_private_key column must be dropped'
      );
      // P3 (D19): the SSH attach columns go, the hc session columns come.
      assert.strictEqual(colNamesAfter.includes('private_key_path'), false, 'private_key_path column must be dropped');
      assert.strictEqual(colNamesAfter.includes('ssh_port'), false, 'ssh_port column must be dropped');
      assert.ok(colNamesAfter.includes('hc_machine'), 'hc_machine column must be added');
      assert.ok(colNamesAfter.includes('hc_terminal'), 'hc_terminal column must be added');
      assert.ok(
        colNamesAfter.includes('cleanup_pending'),
        'cleanup_pending column must be added'
      );

      migratedDb.close();

      // 3. Verify that the raw database file and wal file no longer contain the sensitive key bytes (M-E)
      const rawAfter = fs.readFileSync(dbFile);
      assert.strictEqual(
        rawAfter.includes(sensitiveKey),
        false,
        'Raw database file must not contain sensitive key after migration'
      );

      const walFile = `${dbFile}-wal`;
      if (fs.existsSync(walFile)) {
        const walAfter = fs.readFileSync(walFile);
        assert.strictEqual(
          walAfter.includes(sensitiveKey),
          false,
          'WAL file must not contain sensitive key after migration'
        );
      }
    } finally {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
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
