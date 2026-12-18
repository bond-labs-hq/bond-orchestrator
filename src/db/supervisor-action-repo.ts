/**
 * Plan 2026-12-15-ejecucion-supervisor P1: persistencia de las acciones propuestas por
 * el supervisor (nudge/relaunch/resume). Tabla propia (supervisor_actions): la cola de
 * propuestas, su histórico completo y el tope de 24h por run se leen de aquí (el tope es
 * un contador persistido: cuenta las filas de la ventana, no un estado en memoria).
 */
import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type { SupervisorAction, SupervisorActionStatus } from '../types.ts';

function fromRow(row: Record<string, unknown>): SupervisorAction {
  return {
    id: String(row.id),
    kind: String(row.kind),
    run_id: String(row.run_id),
    ticket_id: String(row.ticket_id),
    reason: String(row.reason),
    params: row.params ? (JSON.parse(String(row.params)) as Record<string, unknown>) : null,
    status: String(row.status) as SupervisorActionStatus,
    created_by: String(row.created_by) as 'supervisor' | 'user' | 'vigilia',
    result: row.result ? (JSON.parse(String(row.result)) as Record<string, unknown>) : null,
    reject_reason: row.reject_reason ? String(row.reject_reason) : null,
    created_at: String(row.created_at),
    decided_at: row.decided_at ? String(row.decided_at) : null,
  };
}

export class SupervisorActionRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Crea una propuesta en 'pending'. Lanza si el id ya existe (los ids son randomUUID). */
  create(input: {
    kind: string;
    run_id: string;
    ticket_id: string;
    reason: string;
    params: Record<string, unknown> | null;
    created_by?: 'supervisor' | 'user' | 'vigilia';
  }): SupervisorAction {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .prepare(`
        INSERT INTO supervisor_actions (id, kind, run_id, ticket_id, reason, params, status, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `)
      .run(
        id,
        input.kind,
        input.run_id,
        input.ticket_id,
        input.reason,
        input.params ? JSON.stringify(input.params) : null,
        input.created_by ?? 'supervisor',
        now
      );
    return this.get(id)!;
  }

  /** Una acción por id, o null. */
  get(id: string): SupervisorAction | null {
    const row = this.db.prepare('SELECT * FROM supervisor_actions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? fromRow(row) : null;
  }

  /**
   * Listado (más recientes primero). `status: 'pending'` filtra la cola de propuestas;
   * cualquier otro valor ('all' o ausente) devuelve el histórico completo.
   */
  list(options: { status?: 'pending' | 'all'; runId?: string } = {}): SupervisorAction[] {
    let sql = 'SELECT * FROM supervisor_actions';
    const where: string[] = [];
    const params: (string)[] = [];
    if (options.status === 'pending') where.push("status = 'pending'");
    if (options.runId) {
      where.push('run_id = ?');
      params.push(options.runId);
    }
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    // Empate a milisegundos resuelto por orden de inserción (rowid), no por id (UUID
    // aleatorio): «más recientes primero» tiene que ser determinista.
    sql += ' ORDER BY created_at DESC, rowid DESC';
    const rows = this.db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map(fromRow);
  }

  /**
   * Cuántas acciones (cualquier kind) se propusieron para un run desde `sinceIso`
   * (ventana móvil de 24h): el tope del contrato se cuenta sobre filas persistidas,
   * sobrevive reinicios y cuenta también las ya decididas. `creator` (P2) acota a un
   * actor concreto ('vigilia'): el tope de noche solo cuenta las acciones autónomas.
   */
  countSince(runId: string, sinceIso: string, creator?: 'supervisor' | 'user' | 'vigilia'): number {
    const row = this.db
      .prepare(
        creator
          ? 'SELECT COUNT(*) AS n FROM supervisor_actions WHERE run_id = ? AND created_at >= ? AND created_by = ?'
          : 'SELECT COUNT(*) AS n FROM supervisor_actions WHERE run_id = ? AND created_at >= ?'
      )
      .get(...(creator ? [runId, sinceIso, creator] : [runId, sinceIso])) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * P2: cuántas acciones de un actor (típicamente 'vigilia') se crearon desde `sinceIso`
   * en cualquier run: el tope de noche (max_actions_per_night en la ventana de 12h).
   */
  countAllSince(sinceIso: string, creator: 'supervisor' | 'user' | 'vigilia'): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM supervisor_actions WHERE created_by = ? AND created_at >= ?')
      .get(creator, sinceIso) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * Fija la decisión de una acción pendiente. Solo decide si sigue 'pending'
   * (guarda atómica contra dobles approve/reject): false si ya estaba decidida.
   */
  decide(
    id: string,
    decision: { status: 'executed' | 'failed' | 'rejected'; result?: Record<string, unknown> | null; reject_reason?: string | null }
  ): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`
        UPDATE supervisor_actions
        SET status = ?, result = ?, reject_reason = ?, decided_at = ?
        WHERE id = ? AND status = 'pending'
      `)
      .run(decision.status, decision.result ? JSON.stringify(decision.result) : null, decision.reject_reason ?? null, now, id);
    return res.changes > 0;
  }
}