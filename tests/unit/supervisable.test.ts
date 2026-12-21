// Plan 2026-12-15-ejecucion-supervisor, primer incremento: el flag `supervisable` del ticket
// de punta a punta en la capa de datos, replicando el patrón de `bondify`: valor por defecto
// true, validación booleana, persistencia en create/update y migración de bases existentes.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';

const ticketInput = { title: 't', repo_url: 'https://github.com/org/repo.git' };

function makeRepo() {
  const db = initDatabase(':memory:');
  return { db, repo: new TicketRepository(db) };
}

describe('Supervisor P1: el flag supervisable del ticket', () => {
  it('por defecto es true al crear un ticket sin indicarlo', () => {
    const { db, repo } = makeRepo();
    try {
      const porDefecto = repo.create({ ...ticketInput, title: 'por-defecto' });
      assert.strictEqual(porDefecto.supervisable, true, 'sin indicarlo, el ticket nace supervisable');
      assert.strictEqual(repo.get(porDefecto.id)?.supervisable, true, 'el defecto true se persiste');

      const explicito = repo.create({ ...ticketInput, title: 'explicito', supervisable: false });
      assert.strictEqual(explicito.supervisable, false, 'indicarlo en false se respeta');

      const activado = repo.create({ ...ticketInput, title: 'activado', supervisable: true });
      assert.strictEqual(activado.supervisable, true, 'indicarlo en true se respeta');
    } finally {
      db.close();
    }
  });

  it('persiste el flag: crear→leer y actualizar→leer', () => {
    const { db, repo } = makeRepo();
    try {
      const t = repo.create({ ...ticketInput, supervisable: false });
      assert.strictEqual(repo.get(t.id)?.supervisable, false, 'crear→leer conserva el false');

      const activado = repo.update(t.id, { supervisable: true });
      assert.strictEqual(activado?.supervisable, true, 'la respuesta de update refleja el cambio');
      assert.strictEqual(repo.get(t.id)?.supervisable, true, 'actualizar→leer conserva el true');

      // Una actualización que no toca el flag lo conserva.
      const renombrado = repo.update(t.id, { title: 'otro título' });
      assert.strictEqual(renombrado?.supervisable, true, 'update sin supervisable no lo pisa');
      assert.strictEqual(repo.get(t.id)?.supervisable, true);
    } finally {
      db.close();
    }
  });

  it('rechaza supervisable que no sea booleano, al crear y al actualizar', () => {
    const { db, repo } = makeRepo();
    try {
      for (const bad of ['no', 1, 0, null, {}]) {
        assert.throws(
          () => repo.create({ ...ticketInput, title: 'malo', supervisable: bad as unknown as boolean }),
          /supervisable/,
          `${JSON.stringify(bad)} debe rechazarse al crear`,
        );
        const t = repo.create({ ...ticketInput, title: 'bueno' });
        assert.throws(
          () => repo.update(t.id, { supervisable: bad as unknown as boolean }),
          /supervisable/,
          `${JSON.stringify(bad)} debe rechazarse al actualizar`,
        );
        assert.strictEqual(repo.get(t.id)?.supervisable, true, 'el rechazo no deja el ticket a medias');
      }
    } finally {
      db.close();
    }
  });

  it('la migración no rompe DBs existentes: los tickets anteriores quedan supervisables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisable-mig-'));
    const file = path.join(dir, 'orchestrator.db');
    try {
      // La tabla de tickets anterior al flag supervisable (el esquema previo completo, sin él).
      const raw = new DatabaseSync(file);
      raw.exec(`
        CREATE TABLE tickets (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
          repo_url TEXT NOT NULL, base_branch TEXT NOT NULL DEFAULT 'main', target_branch TEXT NOT NULL,
          budget_usd REAL NOT NULL DEFAULT 1.0, timeout_minutes INTEGER NOT NULL DEFAULT 0,
          agent TEXT NOT NULL DEFAULT 'pi', model TEXT, prompt TEXT,
          verify_commands TEXT, issue_url TEXT, story TEXT,
          hub_url TEXT, hub_base TEXT, repos TEXT, repo_agents TEXT,
          team_engine TEXT DEFAULT 'hc', bondify INTEGER NOT NULL DEFAULT 1,
          memory_gib INTEGER, docker INTEGER NOT NULL DEFAULT 0, host INTEGER NOT NULL DEFAULT 0,
          host_browser INTEGER NOT NULL DEFAULT 0, compress_context INTEGER NOT NULL DEFAULT 0,
          azure_login INTEGER NOT NULL DEFAULT 0, azure_subscription TEXT, source_pr_url TEXT,
          host_path TEXT,
          loop_enabled INTEGER NOT NULL DEFAULT 0, loop_max_iterations INTEGER,
          status TEXT NOT NULL DEFAULT 'ready', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO tickets (id, title, repo_url, target_branch, status, created_at, updated_at)
        VALUES ('old-1', 'antiguo', 'https://github.com/org/repo.git', 'feat/old-1', 'ready', 'now', 'now');
      `);
      raw.close();

      const db = initDatabase(file);
      const repo = new TicketRepository(db);
      assert.strictEqual(repo.get('old-1')?.supervisable, true, 'los tickets anteriores a la migración quedan supervisables');

      // Tras migrar, el flag se puede cambiar y los tickets nuevos siguen con su defecto.
      assert.strictEqual(repo.update('old-1', { supervisable: false })?.supervisable, false);
      const nuevo = repo.create({ ...ticketInput, title: 'nuevo' });
      assert.strictEqual(nuevo.supervisable, true, 'los tickets nuevos nacen supervisables');
      assert.strictEqual(repo.get(nuevo.id)?.supervisable, true);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});