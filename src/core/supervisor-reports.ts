/**
 * Plan 2026-12-15-ejecucion-supervisor P3: informes del supervisor como artefacto.
 *
 * El supervisor (y cualquiera con el token) puede guardar informes-resumen en markdown:
 * POST /api/v1/supervisor/reports persiste el body en <dataDir>/supervisor/reports/
 * (<id>.md, 0600) y indexa los metadatos en la tabla supervisor_reports (la DB). La
 * lista (GET /reports, máx 50, más recientes primero) y el detalle (GET /reports/<id>,
 * con el body leído del fichero) se sirven desde aquí. Cada informe emitido audita un
 * evento 'supervisor.report'.
 *
 * Validaciones del contrato: title obligatorio <=200; body obligatorio <=200KB de
 * markdown; scope opcional (<=200). Fuera de tamaño o vacíos → 400; id inexistente → 404.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../sse/event-bus.ts';
import { SupervisorReportRepository } from '../db/supervisor-report-repo.ts';
import type { SupervisorReport, SupervisorReportDetail } from '../types.ts';
import { NotFoundError, ValidationError } from './orchestrator.ts';

/** Tope del contrato: title <=200, scope <=200, body <=200KB. */
export const SUPERVISOR_REPORT_TITLE_MAX = 200;
export const SUPERVISOR_REPORT_SCOPE_MAX = 200;
export const SUPERVISOR_REPORT_BODY_MAX_BYTES = 200 * 1024;
/** Máximo de informes que devuelve GET /api/v1/supervisor/reports. */
export const SUPERVISOR_REPORT_LIST_MAX = 50;

export interface SupervisorReportManagerOptions {
  repo: SupervisorReportRepository;
  /** Directorio de los .md (<dataDir>/supervisor/reports); se crea bajo demanda. */
  reportsDir: string;
  eventBus: EventBus;
}

export class SupervisorReportManager {
  private repo: SupervisorReportRepository;
  private reportsDir: string;
  private eventBus: EventBus;

  constructor(opts: SupervisorReportManagerOptions) {
    this.repo = opts.repo;
    this.reportsDir = opts.reportsDir;
    this.eventBus = opts.eventBus;
  }

  /**
   * POST /api/v1/supervisor/reports: valida, escribe <reportsDir>/<id>.md (0600) e
   * indexa. Devuelve { id, title, scope, created_at } (la API responde 201) y emite el
   * evento 'supervisor.report'. Title/body vacíos o fuera de tamaño → 400 (ValidationError).
   */
  create(input: { title: unknown; body: unknown; scope?: unknown }): SupervisorReport {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) throw new ValidationError("Field 'title' is required");
    if (title.length > SUPERVISOR_REPORT_TITLE_MAX) {
      throw new ValidationError(`Field 'title' must be up to ${SUPERVISOR_REPORT_TITLE_MAX} characters`);
    }
    const body = typeof input.body === 'string' ? input.body : '';
    if (!body.trim()) throw new ValidationError("Field 'body' is required (markdown)");
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    if (bodyBytes > SUPERVISOR_REPORT_BODY_MAX_BYTES) {
      throw new ValidationError(`Field 'body' must be up to ${SUPERVISOR_REPORT_BODY_MAX_BYTES} bytes (got ${bodyBytes})`);
    }
    let scope: string | null = null;
    if (input.scope !== undefined && input.scope !== null && input.scope !== '') {
      if (typeof input.scope !== 'string') throw new ValidationError("Field 'scope' must be a string");
      scope = input.scope.trim();
      if (!scope) throw new ValidationError("Field 'scope' must be a string");
      if (scope.length > SUPERVISOR_REPORT_SCOPE_MAX) {
        throw new ValidationError(`Field 'scope' must be up to ${SUPERVISOR_REPORT_SCOPE_MAX} characters`);
      }
    }

    fs.mkdirSync(this.reportsDir, { recursive: true, mode: 0o700 });
    // Se indexa primero para conocer el id; si la escritura del .md falla, la entrada se
    // retira (mejor un 500 limpio que un índice que apunta a un fichero que no existe).
    const report = this.repo.create({ title, scope });
    const filePath = path.join(this.reportsDir, SupervisorReportRepository.fileFor(report.id));
    try {
      fs.writeFileSync(filePath, body, { mode: 0o600 });
      fs.chmodSync(filePath, 0o600);
    } catch (err) {
      this.repo.delete(report.id);
      throw err;
    }
    // Los informes son globales (no pertenecen a un run ni a un ticket), así que el evento
    // se emite sin run_id/ticket_id y queda fuera, de forma intencionada, del filtro
    // GET /api/v1/events?run_id=... (no hay run al que adjuntarlo).
    this.eventBus.publish('', '', 'supervisor.report', {
      report_id: report.id,
      title: report.title,
      scope: report.scope,
    });
    return report;
  }

  /** GET /api/v1/supervisor/reports: los más recientes primero (máximo 50). */
  list(): SupervisorReport[] {
    return this.repo.list(SUPERVISOR_REPORT_LIST_MAX);
  }

  /** GET /api/v1/supervisor/reports/<id>: el informe con su body leído del .md. */
  get(id: string): SupervisorReportDetail {
    const report = this.repo.get(id);
    if (!report) throw new NotFoundError(`Supervisor report '${id}' not found`);
    const filePath = path.join(this.reportsDir, SupervisorReportRepository.fileFor(report.id));
    let body: string;
    try {
      body = fs.readFileSync(filePath, 'utf8');
    } catch {
      // El índice existe pero el .md no: no se puede servir el body (404 con motivo claro).
      throw new NotFoundError(`El fichero del informe '${id}' no existe en ${filePath}`);
    }
    return { ...report, body };
  }
}