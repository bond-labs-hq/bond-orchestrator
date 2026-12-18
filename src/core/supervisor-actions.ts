/**
 * Plan 2026-12-15-ejecucion-supervisor P1: ayuda interactiva + autorizaciones.
 *
 * El supervisor propone acciones mecánicas (nudge/relaunch/resume) sobre un run; cada
 * propuesta queda como pendiente hasta que la persona la aprueba o la rechaza (modo
 * estándar), o se ejecuta al momento si el modo YOLO está activado explícitamente.
 * La ejecución reutiliza las primitivas existentes del orquestador (nudgeRun,
 * relaunchAgent/relaunchOptions, scheduleResume) — aquí no se reimplementa ninguna
 * mecánica de runs.
 *
 * Plan 2026-12-18-supervisor-de-la-factoria P3: con YOLO, justo antes de la ejecución
 * automática se comprueba la causa con la clasificación de esperas del orquestador
 * (supervisor-attention.ts): un run en espera de persona, con hora prevista o con causa
 * incierta no se reactiva ni con una petición directa — la propuesta queda pendiente
 * para la persona. La aprobación humana (approve) y los mandos de la cola se conservan.
 *
 * Reglas duras del plan: las operaciones destructivas (cancel/delete/merge/deliver/
 * budget/stop-loop) SIEMPRE requieren confirmación humana. Desde P3 el supervisor sí
 * puede proponerlas, pero SOLO como propuesta 'pending': nunca se ejecutan solas (ni
 * con YOLO, ni en la vigilia — ahí /vigilia/actions sigue respondiendo 400). Al
 * aprobarlas, la aprobación ES la confirmación humana explícita y se ejecuta la
 * primitiva determinista cuando existe (cancel→cancelRun, deliver→deliverRun,
 * stop-loop→stopLoop); una destructiva sin primitiva (delete/merge/budget) responde
 * 400 al proponer y no se encola. El motivo es obligatorio; tope de 5 acciones por run
 * en 24h (contador persistido en supervisor_actions). Todo queda auditado con eventos
 * 'supervisor.action' (SSE existente /api/v1/events).
 */
import type { EventBus } from '../sse/event-bus.ts';
import type { SettingsRepository } from '../db/settings-repo.ts';
import type { SupervisorActionRepository } from '../db/supervisor-action-repo.ts';
import {
  SUPERVISOR_ACTION_LIMIT_PER_RUN_24H,
  SUPERVISOR_DESTRUCTIVE_ACTION_KINDS,
  SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS,
  SUPERVISOR_PROPOSED_ACTION_KINDS,
  SUPERVISOR_MECHANICAL_ACTION_KINDS,
  type SupervisorAction,
} from '../types.ts';
import { ConflictError, NotFoundError, ValidationError } from './orchestrator.ts';
import type { Orchestrator } from './orchestrator.ts';
import { checkMechanicalCause } from './supervisor-attention.ts';

/** Tope de acciones por run en 24h excedido: la API lo responde 429 { error }. */
export class SupervisorActionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupervisorActionLimitError';
  }
}

export interface SupervisorActionManagerOptions {
  repo: SupervisorActionRepository;
  /** El orquestador: sus primitivas (nudgeRun, relaunchAgent, scheduleResume) y sus repos. */
  orchestrator: Orchestrator;
  settingsRepo: SettingsRepository;
  eventBus: EventBus;
}

/**
 * La acción tal cual sale por la API: la fila + `executed_at` (alias del contrato P1)
 * + `destructive` (P3: si el kind es destructivo — la UI lo marca como «requiere tu
 * confirmación» en la cola y en el histórico; se deriva del kind, no se persiste).
 */
export type SupervisorActionPublic = SupervisorAction & { executed_at: string | null; destructive: boolean };

export function toPublicAction(action: SupervisorAction): SupervisorActionPublic {
  return {
    ...action,
    executed_at: action.status === 'executed' || action.status === 'failed' ? action.decided_at : null,
    destructive: (SUPERVISOR_DESTRUCTIVE_ACTION_KINDS as readonly string[]).includes(action.kind),
  };
}

export class SupervisorActionManager {
  private repo: SupervisorActionRepository;
  private orchestrator: Orchestrator;
  private settingsRepo: SettingsRepository;
  private eventBus: EventBus;
  /** Ejecuciones en vuelo por id (evita ejecutar dos veces la misma propuesta). */
  private executing = new Set<string>();

  constructor(opts: SupervisorActionManagerOptions) {
    this.repo = opts.repo;
    this.orchestrator = opts.orchestrator;
    this.settingsRepo = opts.settingsRepo;
    this.eventBus = opts.eventBus;
  }

  /** Cola de propuestas pendientes, o histórico completo (más recientes primero). */
  list(options: { status?: 'pending' | 'all'; runId?: string } = {}): SupervisorActionPublic[] {
    return this.repo.list(options).map(toPublicAction);
  }

  get(id: string): SupervisorActionPublic | null {
    const action = this.repo.get(id);
    return action ? toPublicAction(action) : null;
  }

  /**
   * POST /api/v1/supervisor/actions: el supervisor propone una acción.
   * Valida kind, motivo obligatorio, run existente y el tope de 24h; crea la propuesta
   * 'pending' (auditada) y, con YOLO activo, ejecuta al momento SOLO las mecánicas —
   * las destructivas nunca se ejecutan solas (P3): quedan pendientes de la aprobación
   * humana en la cola. Una destructiva sin primitiva determinista (delete/merge/budget)
   * responde 400 y no se encola.
   */
  async propose(input: {
    kind: unknown;
    run_id: unknown;
    reason: unknown;
    params?: unknown;
  }): Promise<SupervisorActionPublic> {
    const kind = typeof input.kind === 'string' ? input.kind : '';
    const destructive = (SUPERVISOR_DESTRUCTIVE_ACTION_KINDS as readonly string[]).includes(kind);
    if (destructive && !(SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS as readonly string[]).includes(kind)) {
      // P3: solo se aceptan como propuesta las destructivas whose primitive exists;
      // delete/merge/budget no la tienen → 400 claro y no se encola (si dudas, 400).
      throw new ValidationError(
        `La acción destructiva '${kind}' no tiene primitiva determinista en el orquestador: no se acepta como propuesta (400). Señálalo en tu informe para que lo haga una persona.`
      );
    }
    if (!destructive && !(SUPERVISOR_PROPOSED_ACTION_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(
        `Field 'kind' must be one of ${SUPERVISOR_PROPOSED_ACTION_KINDS.join(', ')} or a destructive kind with primitive (${SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS.join(', ')})`
      );
    }
    const runId = typeof input.run_id === 'string' ? input.run_id.trim() : '';
    if (!runId) throw new ValidationError("Field 'run_id' is required");
    let reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) throw new ValidationError("Field 'reason' is required (por qué se propone la acción)");
    if (reason.length > 2000) throw new ValidationError("Field 'reason' must be up to 2000 characters");
    let params: Record<string, unknown> | null = null;
    if (input.params !== undefined && input.params !== null) {
      if (typeof input.params !== 'object' || Array.isArray(input.params)) {
        throw new ValidationError("Field 'params' must be an object");
      }
      params = input.params as Record<string, unknown>;
    }
    const run = this.orchestrator.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);

    if (kind === 'delegate') {
      const validated = this.orchestrator.validateDelegation(runId, params ?? {}, reason);
      params = validated.params;
      reason = validated.reason;
    }

    // Tope persistido: máximo 5 acciones (cualquier kind) por run en 24h.
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const recent = this.repo.countSince(runId, since);
    if (recent >= SUPERVISOR_ACTION_LIMIT_PER_RUN_24H) {
      throw new SupervisorActionLimitError(
        `Tope alcanzado: ya hay ${recent} acciones del supervisor para el run '${runId}' en las últimas 24h (máximo ${SUPERVISOR_ACTION_LIMIT_PER_RUN_24H})`
      );
    }

    const action = this.repo.create({
      kind,
      run_id: runId,
      ticket_id: run.ticket_id,
      reason,
      params,
      created_by: 'supervisor',
    });
    // Auditoría (hallazgo P1 nº4, deduplicada): UNA propuesta = UN evento
    // 'supervisor.action'. En el modo estándar es el 'pending' de la propuesta; con YOLO
    // la mecánica se ejecuta al momento y el único evento es el final (executed/failed),
    // con el mismo action_id — antes se emitían dos (pending + resultado) para la misma.
    if (!(SUPERVISOR_MECHANICAL_ACTION_KINDS as readonly string[]).includes(kind)
        || !this.settingsRepo.getSupervisorSettings().yolo) {
      this.audit(action, 'supervisor');
      return toPublicAction(action);
    }
    // Con YOLO activado (activación explícita en Ajustes) la acción mecánica se ejecuta
    // al momento; sigue auditada (evento supervisor.action con el resultado).
    // P3 (plan 2026-12-18-supervisor-de-la-factoria): comprobación en servidor justo
    // antes de la ejecución automática — una espera de persona, con hora prevista o
    // incierta NO se reactiva ni con una petición directa: la propuesta queda pendiente
    // para la persona (los mandos humanos se conservan; la aprobación sigue siendo suya).
    const attention = this.orchestrator.getRunAttention(runId);
    const stuckFinding = this.orchestrator.getStuckFindings().find((f) => f.run_id === runId) ?? null;
    const gate = attention
      ? checkMechanicalCause({
          mode: 'yolo',
          run,
          attention,
          kind,
          stuck: stuckFinding ? { kind: stuckFinding.kind, reason: stuckFinding.reason } : null,
        })
      : { ok: false as const, reason: `el run '${runId}' no se puede clasificar` };
    if (!gate.ok) {
      this.audit(action, 'supervisor');
      return toPublicAction(action);
    }
    return await this.executeAndDecide(action, 'supervisor');
  }

  /**
   * POST /api/v1/supervisor/actions/<id>/approve: la persona autoriza. Ejecuta la
   * primitiva correspondiente y devuelve la acción con status 'executed'|'failed' + result.
   * 409 si la acción ya estaba decidida (o no existe: 404). P3: en una destructiva
   * pendiente, ESTA aprobación es la confirmación humana explícita del plan — se ejecuta
   * su primitiva (cancel/deliver/stop-loop) y se audita con actor 'user'.
   */
  async approve(id: string): Promise<SupervisorActionPublic> {
    const action = this.repo.get(id);
    if (!action) throw new NotFoundError(`Supervisor action '${id}' not found`);
    if (action.status !== 'pending') {
      throw new ConflictError(`La acción '${id}' ya fue decidida (status '${action.status}')`);
    }
    return await this.executeAndDecide(action, 'user');
  }

  /**
   * POST /api/v1/supervisor/actions/<id>/reject { reason? }: la persona la rechaza.
   * 409 si ya estaba decidida (404 si no existe).
   */
  reject(id: string, reason?: unknown): SupervisorActionPublic {
    const action = this.repo.get(id);
    if (!action) throw new NotFoundError(`Supervisor action '${id}' not found`);
    if (action.status !== 'pending') {
      throw new ConflictError(`La acción '${id}' ya fue decidida (status '${action.status}')`);
    }
    const text = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 2000) : null;
    if (!this.repo.decide(id, { status: 'rejected', reject_reason: text })) {
      throw new ConflictError(`La acción '${id}' ya fue decidida`);
    }
    const decided = this.repo.get(id)!;
    this.audit(decided, 'user');
    return toPublicAction(decided);
  }

  /**
   * P2 (vigilia): ejecuta una acción ya creada por la vigilia nocturna
   * (created_by 'vigilia', con sus guardas server-side en SupervisorVigiliaManager):
   * las mismas primitivas que approve/YOLO y auditoría con actor 'vigilia'.
   */
  async actDuringVigil(action: SupervisorAction): Promise<SupervisorActionPublic> {
    return await this.executeAndDecide(action, 'vigilia');
  }

  /** Ejecuta la acción pendiente y fija su decisión (executed/failed); emite el evento. */
  private async executeAndDecide(action: SupervisorAction, actor: 'supervisor' | 'user' | 'vigilia'): Promise<SupervisorActionPublic> {
    if (this.executing.has(action.id)) {
      throw new ConflictError(`La acción '${action.id}' ya se está ejecutando`);
    }
    this.executing.add(action.id);
    let outcome: { status: 'executed' | 'failed'; result: Record<string, unknown> };
    try {
      outcome = await this.execute(action);
    } finally {
      this.executing.delete(action.id);
    }
    this.repo.decide(action.id, { status: outcome.status, result: outcome.result });
    const decided = this.repo.get(action.id)!;
    this.audit(decided, actor);
    return toPublicAction(decided);
  }

  /**
   * Ejecución reutilizando primitivas existentes del orquestador — nada de
   * reimplementar mecánicas de runs. Un fallo de la primitiva queda como status
   * 'failed' con { error } en result (la propuesta sigue siendo consultable).
   */
  private async execute(action: SupervisorAction): Promise<{ status: 'executed' | 'failed'; result: Record<string, unknown> }> {
    const params = action.params ?? {};
    const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    try {
      switch (action.kind) {
        case 'delegate': {
          const result = await this.orchestrator.delegateAgent(action.run_id, params);
          return { status: 'executed', result };
        }
        case 'nudge': {
          // El mensaje del nudge: params.message si viene, y si no el motivo obligatorio.
          const message = str(params.message) || action.reason;
          const run = await this.orchestrator.nudgeRun(action.run_id, message);
          return { status: 'executed', result: { state: run.state, terminal: run.hc_terminal ?? null } };
        }
        case 'relaunch': {
          const name = str(params.name);
          if (!name) throw new ValidationError("relaunch needs params.name (el agente del run a relanzar)");
          // Sin agente pedido: el primero disponible según relaunchOptions, o el vigente.
          let agent = str(params.agent);
          if (!agent) {
            const options = await this.orchestrator.relaunchOptions(action.run_id, name);
            agent = options.agents.find((a) => a.available)?.agent ?? options.from;
          }
          const run = await this.orchestrator.relaunchAgent(action.run_id, name, {
            agent,
            ...(str(params.model) ? { model: str(params.model) } : {}),
            reason: `supervisor: ${action.reason}`.slice(0, 200),
          });
          return { status: 'executed', result: { state: run.state, agent } };
        }
        case 'resume': {
          const name = str(params.name);
          if (!name) throw new ValidationError("resume needs params.name (el agente que reanudará)");
          const run = await this.orchestrator.scheduleResume(action.run_id, name, params.at);
          return { status: 'executed', result: { agent: name, resume_at: run.resume_at ?? null } };
        }
        // P3: destructivas con primitiva determinista — solo se llegan aquí con la
        // aprobación humana (executeAndDecide desde approve(); propose() y la vigilia
        // nunca las ejecutan solas).
        case 'cancel': {
          const { run } = await this.orchestrator.cancelRun(action.run_id);
          return { status: 'executed', result: { state: run.state, failure_reason: run.failure_reason ?? null } };
        }
        case 'deliver': {
          const run = await this.orchestrator.deliverRun(action.run_id);
          return { status: 'executed', result: { state: run.state, pr_url: run.pr_url ?? null } };
        }
        case 'stop-loop': {
          const run = await this.orchestrator.stopLoop(action.run_id, `supervisor: ${action.reason}`.slice(0, 200));
          return { status: 'executed', result: { state: run.state, loop_state: run.loop_state ?? null } };
        }
        default:
          // Defensivo: propose() ya rechaza cualquier kind que no sea propuesto.
          throw new ValidationError(`Unsupported supervisor action kind '${action.kind}'`);
      }
    } catch (err) {
      return { status: 'failed', result: { error: String((err as Error).message || err).slice(0, 300) } };
    }
  }

  /**
   * Auditoría del contrato P1: cada propuesta/decisión/ejecución emite el evento
   * 'supervisor.action' (SSE /api/v1/events, histórico en events) con
   * { action_id, kind, run_id, status, actor }.
   */
  private audit(action: SupervisorAction, actor: 'supervisor' | 'user' | 'vigilia'): void {
    this.eventBus.publish(action.run_id, action.ticket_id, 'supervisor.action', {
      action_id: action.id,
      kind: action.kind,
      run_id: action.run_id,
      status: action.status,
      actor,
    });
  }
}