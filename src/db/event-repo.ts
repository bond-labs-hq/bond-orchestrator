import type { DatabaseSync } from 'node:sqlite';
import type { OrchestratorEvent } from '../types.ts';

export class EventRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** The shared database handle, for the sibling repositories created next to it (P1 supervisor actions). */
  get database(): DatabaseSync {
    return this.db;
  }

  add(
    runId: string,
    ticketId: string,
    type: OrchestratorEvent['type'],
    payload: Record<string, unknown>
  ): OrchestratorEvent {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(payload);

    const stmt = this.db.prepare(`
      INSERT INTO events (run_id, ticket_id, type, payload, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    const res = stmt.run(runId, ticketId, type, payloadJson, now);
    const id = Number(res.lastInsertRowid);

    return {
      id,
      run_id: runId,
      ticket_id: ticketId,
      type,
      payload,
      created_at: now,
    };
  }

  list(filter?: { runId?: string; ticketId?: string; limit?: number }): OrchestratorEvent[] {
    let sql = 'SELECT * FROM events WHERE 1=1';
    const params: (string | number)[] = [];

    if (filter?.runId) {
      sql += ' AND run_id = ?';
      params.push(filter.runId);
    }
    if (filter?.ticketId) {
      sql += ' AND ticket_id = ?';
      params.push(filter.ticketId);
    }

    sql += ' ORDER BY id ASC';
    if (filter?.limit) {
      sql += ' LIMIT ?';
      params.push(filter.limit);
    }

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      run_id: String(r.run_id),
      ticket_id: String(r.ticket_id),
      type: r.type as OrchestratorEvent['type'],
      payload: JSON.parse(String(r.payload)),
      created_at: String(r.created_at),
    }));
  }

  deleteByTicketId(ticketId: string): void {
    const stmt = this.db.prepare('DELETE FROM events WHERE ticket_id = ?');
    stmt.run(ticketId);
  }
}
