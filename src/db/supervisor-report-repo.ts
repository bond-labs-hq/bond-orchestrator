/**
 * Plan 2026-12-15-ejecucion-supervisor P3: el índice de los informes del supervisor.
 * Tabla propia (supervisor_reports): id, title, scope, fichero .md y created_at. El
 * cuerpo (markdown) vive en <dataDir>/supervisor/reports/<file>; esta tabla es el
 * índice que alimentan la lista (GET /api/v1/supervisor/reports) y el detalle.
 */
import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type { SupervisorReport } from '../types.ts';

function fromRow(row: Record<string, unknown>): SupervisorReport {
  return {
    id: String(row.id),
    title: String(row.title),
    scope: row.scope ? String(row.scope) : null,
    created_at: String(row.created_at),
  };
}

export class SupervisorReportRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** El nombre del fichero .md de un informe (solo el uuid: sin nombre de usuario en la ruta). */
  static fileFor(id: string): string {
    return `${id}.md`;
  }

  /** Indexa un informe nuevo (el manager ya habrá escrito su fichero .md). */
  create(input: { title: string; scope: string | null }): SupervisorReport {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .prepare('INSERT INTO supervisor_reports (id, title, scope, file, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, input.title, input.scope, SupervisorReportRepository.fileFor(id), now);
    return this.get(id)!;
  }

  /** Un informe por id (sin body), o null. */
  get(id: string): SupervisorReport | null {
    const row = this.db.prepare('SELECT * FROM supervisor_reports WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? fromRow(row) : null;
  }

  /** Borra una entrada del índice (el manager la usa si falla la escritura del .md). */
  delete(id: string): void {
    this.db.prepare('DELETE FROM supervisor_reports WHERE id = ?').run(id);
  }

  /** El fichero .md de un informe (para el manager, que lee el body del disco). */
  getFile(id: string): string | null {
    const row = this.db.prepare('SELECT file FROM supervisor_reports WHERE id = ?').get(id) as
      | { file?: string }
      | undefined;
    return row?.file ? String(row.file) : null;
  }

  /** Los más recientes primero, como máximo `limit` (el contrato P3: máx 50). */
  list(limit = 50): SupervisorReport[] {
    const rows = this.db
      // Empate a milisegundos resuelto por orden de inserción (rowid): determinista.
      .prepare('SELECT * FROM supervisor_reports ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(fromRow);
  }
}