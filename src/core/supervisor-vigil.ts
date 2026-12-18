/**
 * Plan 2026-12-15-ejecucion-supervisor P2: la vigilia nocturna autónoma.
 *
 * Un timer del orquestador despierta al agente supervisor (su sesión hc existente en el
 * host, reutilizando SupervisorManager) cada `vigilia.interval_minutes` mientras la
 * vigilia y el on/off global estén activos: detecta problemas mecánicos (terminal hc del
 * agente muerto, run parado/reanudable, hallazgos de stuck.ts) SOLO en runs supervisables
 * y activos, le lanza un brief acotado que los enumera, y al terminar persiste y envía al
 * chat del supervisor un digest con lo hecho, las propuestas pendientes y las destructivas
 * SEÑALADAS (nunca ejecutadas — regla dura del plan).
 *
 * Durante un despertar el agente actúa vía POST /api/v1/supervisor/vigilia/actions
 * (vigilAct) con body { kind, run_id, reason, params? }: guardas server-side — solo
 * nudge/relaunch/resume, solo runs cuyo ticket
 * sea supervisable, tope por run (5/24h, el de P1) y tope de noche (max_actions_per_night
 * en la ventana de 12h), y backoff: 3 fallos consecutivos del mismo run en la noche lo
 * saltan el resto de la noche. Los params (name/agent/model/message/at según el kind,
 * opcionales) se pasan a la ejecución igual que en el contrato P1: relaunch y resume
 * los necesitan (params.name) o fallan de forma controlada. Todo queda auditado con actor 'vigilia'. Los topes y el
 * backoff se cuentan sobre filas persistidas (sobreviven reinicios).
 *
 * Plan 2026-12-18-supervisor-de-la-factoria P3 («reservar la vigilia para incidencias
 * mecánicas comprobadas», decisión aprobada el 18 de diciembre de 2026): la espera se
 * clasifica con la evidencia del orquestador (supervisor-attention.ts, la misma que
 * sale en `attention` de GET /supervisor/status y usa el Supervisor). Una espera de
 * persona (solicitud de persona de Gru, pausa del loop, espera tras reinicio que
 * requiere intervención), con hora prevista (reanudación programada) o incierta se
 * INFORME sin intervenir — incluso ante señales mecánicas simultáneas — y aparece en
 * `protected_waits` del digest. JUSTO ANTES de ejecutar, vigilAct vuelve a comprobar
 * la causa (checkMechanicalCause): una acción sin causa mecánica actual compatible se
 * rechaza con 400 sin consumir cuota ni tocar terminales; si el estado cambió tras el
 * aviso, se protege el nuevo estado. Cada kind solo con su recuperación
 * correspondiente: resume ↔ presupuesto agotado, relaunch ↔ agente cerrado o stuck.
 */
import type { EventBus } from '../sse/event-bus.ts';
import type { SettingsRepository } from '../db/settings-repo.ts';
import type { SupervisorActionRepository } from '../db/supervisor-action-repo.ts';
import type { HcClient } from '../runner/hc-client.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { SupervisorManager } from './supervisor.ts';
import { SupervisorConfigError } from './supervisor.ts';
import type { SupervisorActionManager, SupervisorActionPublic } from './supervisor-actions.ts';
import { SupervisorActionLimitError } from './supervisor-actions.ts';
import { isTerminalWaiting } from './agent-waiting.ts';
import { checkMechanicalCause } from './supervisor-attention.ts';
import { ConflictError, NotFoundError, ValidationError } from './orchestrator.ts';
import {
  SUPERVISOR_ACTION_LIMIT_PER_RUN_24H,
  SUPERVISOR_DESTRUCTIVE_ACTION_KINDS,
  SUPERVISOR_MECHANICAL_ACTION_KINDS,
  VIGIL_NIGHT_WINDOW_HOURS,
  type SupervisorAction,
  type SupervisorVigiliaStatus,
  type VigiliaDigest,
  type VigiliaFlag,
  type VigiliaIssue,
  type VigiliaWakeResult,
} from '../types.ts';

const NIGHT_WINDOW_MS = VIGIL_NIGHT_WINDOW_HOURS * 3600 * 1000;
/** Flag interno del timer del ciclo automático (se comprueba cada minuto). */
const VIGIL_TICK_MS = 60 * 1000;
/** Cuánto espera un despertar a que el agente termine de atender el brief. */
const DEFAULT_WAIT_IDLE_POLL_MS = 15_000;
const DEFAULT_WAIT_IDLE_MAX_MS = 10 * 60 * 1000;
/** Máximo de flags destructivos retenidos (los viejos salen por la ventana de 12h). */
const MAX_FLAGS_KEPT = 100;

export interface SupervisorVigiliaManagerOptions {
  settingsRepo: SettingsRepository;
  actionsRepo: SupervisorActionRepository;
  actionManager: SupervisorActionManager;
  /** La sesión persistente del supervisor: el despertar la arranca/reanuda y le escribe. */
  supervisor: SupervisorManager;
  hcClient: HcClient;
  orchestrator: Orchestrator;
  eventBus: EventBus;
  /** Acotables en pruebas (por defecto 15s de sondeo, 10 min de espera máxima). */
  waitIdlePollMs?: number;
  waitIdleMaxMs?: number;
}

export class SupervisorVigiliaManager {
  private settingsRepo: SettingsRepository;
  private actionsRepo: SupervisorActionRepository;
  private actionManager: SupervisorActionManager;
  private supervisor: SupervisorManager;
  private hcClient: HcClient;
  private orchestrator: Orchestrator;
  private eventBus: EventBus;
  private waitIdlePollMs: number;
  private waitIdleMaxMs: number;
  /** Hay un despertar en curso (manual o automático): GET /vigilia lo reporta. */
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: SupervisorVigiliaManagerOptions) {
    this.settingsRepo = opts.settingsRepo;
    this.actionsRepo = opts.actionsRepo;
    this.actionManager = opts.actionManager;
    this.supervisor = opts.supervisor;
    this.hcClient = opts.hcClient;
    this.orchestrator = opts.orchestrator;
    this.eventBus = opts.eventBus;
    this.waitIdlePollMs = opts.waitIdlePollMs ?? DEFAULT_WAIT_IDLE_POLL_MS;
    this.waitIdleMaxMs = opts.waitIdleMaxMs ?? DEFAULT_WAIT_IDLE_MAX_MS;
  }

  private nightStartIso(): string {
    return new Date(Date.now() - NIGHT_WINDOW_MS).toISOString();
  }

  // --- estado y ajustes ----------------------------------------------------------------------

  /** Los ajustes de vigilia vigentes (defaults si algo guardado es ilegible). */
  private vigilia() {
    return this.settingsRepo.getSupervisorSettings().vigilia;
  }

  /** GET /api/v1/supervisor/vigilia: el estado de la vigilia con el último digest. */
  status(): SupervisorVigiliaStatus {
    return {
      enabled: this.vigilia().enabled,
      running: this.running,
      last_run_at: this.settingsRepo.getSetting('supervisor_vigil_last_run_at') || null,
      next_run_at: this.nextRunAt(),
      actions_in_night: this.actionsRepo.countAllSince(this.nightStartIso(), 'vigilia'),
      skipped_runs: this.skippedRuns(this.nightStartIso()),
      digest: this.storedDigest(),
    };
  }

  /**
   * El próximo despertar: base = último despertar, o la línea de arranque del ciclo
   * (persistida al armar el timer), o ahora si nunca se armó. null si la vigilia o el
   * on/off global están apagados (no hay ciclo que calcular).
   */
  private nextRunAt(): string | null {
    const vig = this.vigilia();
    if (!vig.enabled || !this.settingsRepo.getSupervisorSettings().enabled) return null;
    const last = this.settingsRepo.getSetting('supervisor_vigil_last_run_at');
    const armed = this.settingsRepo.getSetting('supervisor_vigil_armed_at');
    const base = last || armed || new Date().toISOString();
    return new Date(Date.parse(base) + vig.interval_minutes * 60_000).toISOString();
  }

  private storedDigest(): VigiliaDigest | null {
    const raw = this.settingsRepo.getSetting('supervisor_vigil_digest');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as VigiliaDigest;
    } catch {
      return null;
    }
  }

  // --- ciclo automático (timer del orquestador) ----------------------------------------------

  /**
   * Re-sincroniza el timer con los ajustes: armalo si la vigilia y el on/off global
   * están activos; lo limpia si alguno se apaga («limpio al apagar el supervisor»).
   * El orquestador lo llama en start(), en stop() y tras cada PUT de ajustes.
   */
  resyncTimer(): void {
    const shouldRun = this.vigilia().enabled && this.settingsRepo.getSupervisorSettings().enabled;
    if (shouldRun) {
      // Línea de arranque del ciclo (persistida: el próximo despertar sobrevive reinicios).
      if (!this.settingsRepo.getSetting('supervisor_vigil_armed_at')) {
        this.settingsRepo.setSetting('supervisor_vigil_armed_at', new Date().toISOString());
      }
      if (!this.timer) this.timer = setInterval(() => {
        if (this.running) return;
        const next = this.nextRunAt();
        if (next && Date.now() >= Date.parse(next)) {
          // El ciclo automático se traga los errores del despertar a propósito (p. ej. un
          // PUT que acaba de apagar el supervisor entre el tick y el wake): el tick
          // siguiente lo reintenta, y los errores quedan visibles en el digest y en
          // GET /vigilia del último despertar. Un despertar manual (POST /now) sí los
          // responde por HTTP.
          void this.wake('auto').catch(() => {});
        }
      }, VIGIL_TICK_MS);
    }
    if (!shouldRun && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!shouldRun) {
      // Al desactivar la vigilia (o el on/off global) se resetean las marcas del ciclo:
      // si armed_at/last_run_at quedaran en el pasado, re-activar dispararía un despertar
      // inmediato (next_run_at quedaría vencido). Al re-armar, la línea de arranque es
      // «ahora» de nuevo. El último digest se conserva (solo se pierden las marcas).
      this.settingsRepo.setSetting('supervisor_vigil_armed_at', '');
      this.settingsRepo.setSetting('supervisor_vigil_last_run_at', '');
    }
  }

  /** Limpiar el timer (el orquestador lo llama al apagarse). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // --- backoff y tope de noche ---------------------------------------------------------------

  /**
   * Runs saltados el resto de la noche: los que acumulan 3 fallos consecutivos de
   * acciones autónomas dentro de la ventana de 12h (los intercalados con un éxito o
   * una decisión humana rompen la racha). Se cuenta sobre filas persistidas.
   */
  skippedRuns(nightStartIso: string): Array<{ run_id: string; reason: string }> {
    const byRun = new Map<string, SupervisorAction[]>();
    for (const a of this.actionsRepo.list({})) {
      if (a.created_by !== 'vigilia' || a.created_at < nightStartIso) continue;
      const list = byRun.get(a.run_id) ?? [];
      list.push(a);
      byRun.set(a.run_id, list);
    }
    const skipped: Array<{ run_id: string; reason: string }> = [];
    for (const [runId, actions] of byRun) {
      // list() trae las más recientes primero: la racha es el prefijo de fallos.
      let failures = 0;
      for (const a of actions) {
        if (a.status !== 'failed') break;
        failures++;
      }
      if (failures >= 3) skipped.push({ run_id: runId, reason: 'backoff: 3 fallos consecutivos en la noche' });
    }
    return skipped;
  }

  private isRunSkippedTonight(runId: string, nightStartIso: string): boolean {
    return this.skippedRuns(nightStartIso).some((s) => s.run_id === runId);
  }

  // --- detector de problemas mecánicos ---------------------------------------------------------

  /**
   * Los problemas mecánicos COMPROBADOS de los runs SUPERVISABLES y activos (no
   * finished): terminal hc del agente muerto (getClosedAgents), run parado con causa
   * mecánica confirmada (waiting cuya atención se clasifica 'mechanical') y hallazgos
   * de stuck (getStuckFindings). Solo consume primitivas existentes.
   *
   * P3 (plan 2026-12-18-supervisor-de-la-factoria): las esperas protegidas (atención
   * 'human', 'scheduled' o 'unknown') NO se listan como problemas — se informan en
   * listProtectedWaits() y el brief las marca «no tocar». Una espera ambigua o de la
   * persona no se presenta como run parado aunque haya señales mecánicas a la vez.
   */
  async detectIssues(): Promise<VigiliaIssue[]> {
    const issues: VigiliaIssue[] = [];
    const activeRuns = this.orchestrator.runRepo.listActive().filter((r) => r.state !== 'finished');
    const stuck = this.orchestrator.getStuckFindings();
    for (const run of activeRuns) {
      const ticket = this.orchestrator.ticketRepo.get(run.ticket_id);
      // La acción autónoma solo toca los tickets supervisables (flag supervisable, default true).
      if (!ticket || ticket.supervisable === false) continue;
      const attention = this.orchestrator.getRunAttention(run.id);
      // P3: espera de persona, con hora prevista o incierta: se informa, no se interviene.
      if (attention && attention.kind !== 'mechanical' && attention.kind !== 'none') continue;
      try {
        if (run.state === 'waiting') {
          // P3: 'run_parado' solo cuando la espera tiene causa mecánica confirmada
          // (antes cualquier waiting salía como parado, incluidas las esperas de la persona).
          issues.push({
            run_id: run.id,
            kind: 'run_parado',
            detail: attention?.reason ?? 'el run está en espera (parado/reanudable)',
          });
        }
        for (const closed of await this.orchestrator.getClosedAgents(run.id)) {
          issues.push({
            run_id: run.id,
            kind: 'terminal_muerto',
            detail: `el agente '${closed.name}' terminó (exit ${closed.exit_code ?? '?'}); se puede relanzar con handoff`,
          });
        }
      } catch {
        // Un run whose terminals can't be listed doesn't break the wake-up.
      }
      for (const f of stuck.filter((s) => s.run_id === run.id)) {
        issues.push({ run_id: run.id, kind: `stuck_${f.kind}`, detail: f.reason });
      }
    }
    return issues;
  }

  /**
   * P3: los runs SUPERVISABLES y activos en espera protegida (atención 'human',
   * 'scheduled' o 'unknown'): la vigilia los informa (digest y brief) y NO interviene.
   * Síncrono: la clasificación usa solo la evidencia persistida del orquestador.
   */
  listProtectedWaits(): Array<{ run_id: string; kind: string; reason: string }> {
    const out: Array<{ run_id: string; kind: string; reason: string }> = [];
    for (const run of this.orchestrator.runRepo.listActive().filter((r) => r.state !== 'finished')) {
      const ticket = this.orchestrator.ticketRepo.get(run.ticket_id);
      if (!ticket || ticket.supervisable === false) continue;
      const attention = this.orchestrator.getRunAttention(run.id);
      if (!attention) continue;
      if (attention.kind === 'human' || attention.kind === 'scheduled' || attention.kind === 'unknown') {
        out.push({ run_id: run.id, kind: attention.kind, reason: attention.reason });
      }
    }
    return out;
  }

  // --- despertar --------------------------------------------------------------------------------

  /**
   * Un despertar: detecta problemas, lanza al agente supervisor (sesión hc existente,
   * reanudada vía SupervisorManager.start) con un brief acotado que los enumera, espera
   * a que termine de atenderlo (con tope de tiempo) y persiste + envía al chat el digest.
   * 409 (ConflictError) si ya hay un despertar en curso; 400 (SupervisorConfigError) si
   * el supervisor está apagado globalmente (kill switch).
   */
  async wake(trigger: 'auto' | 'manual'): Promise<VigiliaWakeResult> {
    if (this.running) {
      throw new ConflictError('Ya hay un despertar de vigilia en curso');
    }
    if (!this.settingsRepo.getSupervisorSettings().enabled) {
      throw new SupervisorConfigError('El supervisor está desactivado: la vigilia exige el on/off global activo (Ajustes → Supervisor)');
    }
    this.running = true;
    const startedAt = new Date().toISOString();
    const notes: string[] = [];
    let terminal: string | null = null;
    try {
      const nightStart = this.nightStartIso();
      const skipped = this.skippedRuns(nightStart);
      const issues = await this.detectIssues();
      // P3: esperas protegidas detectadas en este despertar (se informan, no se tocan).
      const protectedWaits = this.listProtectedWaits();
      if (issues.length > 0) {
        try {
          const session = await this.supervisor.start();
          if (session.status === 'running' && session.terminal) {
            terminal = session.terminal;
            await this.hcClient.sendText(terminal, this.buildBrief(issues, skipped, protectedWaits));
            const settled = await this.waitForAgent(terminal);
            if (!settled) notes.push('el agente supervisor no terminó de atender el brief antes del tope de espera');
          } else {
            notes.push(`no se pudo lanzar la sesión del supervisor (${session.error ?? session.status}): solo se registra el digest`);
          }
        } catch (err) {
          notes.push(`fallo al lanzar al agente supervisor: ${String((err as Error).message || err).slice(0, 200)}`);
        }
      } else {
        notes.push('sin problemas mecánicos detectados en los runs supervisables');
      }
      const digest = this.buildDigest(trigger, issues, skipped, notes, protectedWaits);
      this.settingsRepo.setSetting('supervisor_vigil_digest', JSON.stringify(digest));
      this.settingsRepo.setSetting('supervisor_vigil_last_run_at', startedAt);
      this.eventBus.publish('', '', 'supervisor.vigilia', {
        trigger,
        issues: issues.length,
        protected: protectedWaits.length,
        executed: digest.executed.length,
        failed: digest.failed.length,
        flagged: digest.flagged_destructive.length,
      });
      if (terminal) {
        // El digest va al chat del supervisor (hc sendText); un fallo de hc no lo pierde.
        // Sin terminal no hay digest al chat (a propósito): si no se detectó nada
        // (issues==0) no se arranca sesión solo para decir «no pasó nada», y si el
        // lanzamiento falló tampoco hay dónde enviarlo. En ambos casos el digest queda
        // persistido y se consulta en GET /api/v1/supervisor/vigilia.
        await this.hcClient.sendText(terminal, this.formatDigest(digest)).catch(() => {});
      }
      return { started_at: startedAt, finished_at: new Date().toISOString(), trigger, issues, digest };
    } finally {
      this.running = false;
    }
  }

  /** Espera a que el terminal del supervisor quede «a la espera» (isTerminalWaiting), con tope. */
  private async waitForAgent(address: string): Promise<boolean> {
    const deadline = Date.now() + this.waitIdleMaxMs;
    for (;;) {
      try {
        const term = await this.hcClient.getTerminal(address);
        if (isTerminalWaiting({ status: term.status, turn: term.turn })) return true;
      } catch {
        // El terminal puede consultarse justo al relanzarse: se reintenta hasta el tope.
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, this.waitIdlePollMs));
    }
  }

  /** El brief acotado del despertar: qué se detectó y qué se le pide al agente. */
  private buildBrief(
    issues: VigiliaIssue[],
    skipped: Array<{ run_id: string; reason: string }>,
    protectedWaits: Array<{ run_id: string; kind: string; reason: string }> = []
  ): string {
    const lines = [
      '[Bond — vigilia nocturna] Despertar autónomo del supervisor. Problemas mecánicos detectados:',
      '',
      ...issues.map((i) => `- [${i.kind}] run ${i.run_id}: ${i.detail}`),
    ];
    if (protectedWaits.length > 0) {
      // P3: esperas protegidas (de la persona, con hora prevista o inciertas): se
      // informan para que el Supervisor las cuente, pero NO se toques ni las propongas.
      lines.push('', 'Runs en espera protegida (NO los toques; los informa la persona):');
      for (const p of protectedWaits) lines.push(`- run ${p.run_id} [${p.kind}]: ${p.reason}`);
    }
    if (skipped.length > 0) {
      lines.push('', 'Runs saltados esta noche (backoff, no los toques):');
      for (const s of skipped) lines.push(`- run ${s.run_id}: ${s.reason}`);
    }
    lines.push(
      '',
      'Actúa SOLO sobre los runs enumerados y SOLO con acciones mecánicas vía',
      'POST /api/v1/supervisor/vigilia/actions { kind: nudge|relaunch|resume, run_id, reason, params? }.',
      'params según el kind: nudge { "message"? }; relaunch { "name" (obligatorio), "agent"?, "model"? };',
      'resume { "name" (obligatorio), "at"? } (ISO, ventana de 7 días). Sin params.name,',
      'relaunch y resume fallan.',
      'NUNCA operaciones destructivas: en autónomo se señalan en el digest y nunca se ejecutan.',
      'Respeta los topes (429 = para, señálalo y deja de insistir). Cuando termines, no hace falta avisar.',
      '',
      'Lee AGENTS.md de este directorio para la superficie completa.'
    );
    return lines.join('\n');
  }

  /** El digest: lo hecho en la noche, propuestas pendientes y destructivas señaladas. */
  private buildDigest(
    trigger: 'auto' | 'manual',
    issues: VigiliaIssue[],
    skipped: Array<{ run_id: string; reason: string }>,
    notes: string[],
    protectedWaits: Array<{ run_id: string; kind: string; reason: string }> = []
  ): VigiliaDigest {
    const nightStart = this.nightStartIso();
    const nightActions = this.actionsRepo.list({}).filter((a) => a.created_by === 'vigilia' && a.created_at >= nightStart);
    const slim = (a: SupervisorAction) => ({ id: a.id, kind: a.kind, run_id: a.run_id, reason: a.reason });
    return {
      protected_waits: protectedWaits,
      generated_at: new Date().toISOString(),
      trigger,
      issues,
      executed: nightActions.filter((a) => a.status === 'executed').map(slim),
      failed: nightActions
        .filter((a) => a.status === 'failed')
        .map((a) => ({ ...slim(a), error: typeof a.result?.error === 'string' ? a.result.error : null })),
      pending_proposals: this.actionsRepo.list({ status: 'pending' }).map(slim),
      flagged_destructive: this.recentFlags(nightStart),
      skipped_runs: skipped,
      notes,
    };
  }

  // --- destructivas señaladas (nunca ejecutadas) -------------------------------------------------

  private storedFlags(): VigiliaFlag[] {
    const raw = this.settingsRepo.getSetting('supervisor_vigil_flags');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as VigiliaFlag[]) : [];
    } catch {
      return [];
    }
  }

  /** Los flags destructivos pedidos dentro de la ventana de noche (señalados, no ejecutados). */
  private recentFlags(nightStartIso: string): VigiliaFlag[] {
    return this.storedFlags().filter((f) => f.at >= nightStartIso);
  }

  private recordFlag(flag: VigiliaFlag): void {
    const kept = [...this.storedFlags(), flag].slice(-MAX_FLAGS_KEPT);
    this.settingsRepo.setSetting('supervisor_vigil_flags', JSON.stringify(kept));
  }

  // --- acciones durante el despertar (guardas server-side) ---------------------------------------

  /**
   * POST /api/v1/supervisor/vigilia/actions: el agente supervisor actúa DURANTE un
   * despertar. Guardas server-side (no delegadas al skill):
   * - solo nudge/relaunch/resume; una destructiva se SEÑALA en el digest (nunca se
   *   ejecuta) y responde 400;
   * - solo runs cuyo ticket tenga supervisable=true (el resto, 400 con motivo);
   * - tope por run (5/24h, el de P1) y tope de noche (max_actions_per_night, ventana
   *   12h): excedido, 429;
   * - backoff: 3 fallos consecutivos del mismo run en la noche lo saltan el resto de
   *   la noche (429 y aparece en skipped_runs de GET /vigilia).
   * La acción se ejecuta al momento con las primitivas del orquestador y se audita con
   * actor 'vigilia'. Los params (name/agent/model/message/at según el kind, opcionales)
   * viajan igual que en el contrato P1 de POST /api/v1/supervisor/actions: relaunch y
   * resume los necesitan (params.name) y sin ellos la ejecución falla.
   */
  async vigilAct(input: { kind: unknown; run_id: unknown; reason: unknown; params?: unknown }): Promise<SupervisorActionPublic> {
    const kind = typeof input.kind === 'string' ? input.kind : '';
    const runId = typeof input.run_id === 'string' ? input.run_id.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    let params: Record<string, unknown> | null = null;
    if (input.params !== undefined && input.params !== null) {
      if (typeof input.params !== 'object' || Array.isArray(input.params)) {
        throw new ValidationError("Field 'params' must be an object");
      }
      params = input.params as Record<string, unknown>;
    }
    if ((SUPERVISOR_DESTRUCTIVE_ACTION_KINDS as readonly string[]).includes(kind)) {
      // Regla dura del plan: en autónomo las destructivas NUNCA se ejecutan, ni con YOLO.
      // Se señalan en el digest de la mañana (peticion registrada) y responde 400.
      this.recordFlag({ run_id: runId || null, kind, reason: reason || '(sin motivo)', at: new Date().toISOString() });
      throw new ValidationError(
        `La acción '${kind}' es destructiva: en la vigilia autónoma nunca se ejecuta (ni con YOLO); queda señalada en el digest para la mañana`
      );
    }
    if (!(SUPERVISOR_MECHANICAL_ACTION_KINDS as readonly string[]).includes(kind)) {
      throw new ValidationError(
        `Field 'kind' must be one of ${SUPERVISOR_MECHANICAL_ACTION_KINDS.join(', ')} (destructivas no permitidas en la vigilia)`
      );
    }
    if (!runId) throw new ValidationError("Field 'run_id' is required");
    if (!reason) throw new ValidationError("Field 'reason' is required (por qué actúa la vigilia)");
    if (reason.length > 2000) throw new ValidationError("Field 'reason' must be up to 2000 characters");
    const run = this.orchestrator.runRepo.get(runId);
    if (!run) throw new NotFoundError(`Run '${runId}' not found`);
    const ticket = this.orchestrator.ticketRepo.get(run.ticket_id);
    if (!ticket || ticket.supervisable === false) {
      throw new ValidationError(
        `El ticket del run '${runId}' no es supervisable: la acción autónoma de la vigilia solo toca runs supervisables`
      );
    }
    // P3 (plan 2026-12-18-supervisor-de-la-factoria): comprobación en servidor JUSTO
    // ANTES de ejecutar — la causa mecánica se recalcula con el estado actual del run,
    // así que si el estado cambió tras el aviso se protege el nuevo estado. Una espera
    // de la persona, con hora prevista o incierta se rechaza SIN consumir cuota (no se
    // crea fila) y sin tocar terminales; cada kind solo con su recuperación
    // correspondiente.
    const attention = this.orchestrator.getRunAttention(runId);
    const stuckFinding = this.orchestrator.getStuckFindings().find((f) => f.run_id === runId) ?? null;
    const closedAgents = await this.orchestrator.getClosedAgents(runId).catch(() => null);
    const gate = attention
      ? checkMechanicalCause({
          mode: 'vigil',
          run,
          attention,
          kind,
          closedAgents,
          stuck: stuckFinding ? { kind: stuckFinding.kind, reason: stuckFinding.reason } : null,
        })
      : { ok: false as const, reason: `el run '${runId}' no se puede clasificar` };
    if (!gate.ok) {
      throw new ValidationError(`${gate.reason}: la vigilia no interviene (queda informado en el digest para la persona)`);
    }
    const nightStart = this.nightStartIso();
    if (this.isRunSkippedTonight(runId, nightStart)) {
      throw new SupervisorActionLimitError(
        `El run '${runId}' acumuló 3 fallos consecutivos de la vigilia esta noche: se salta el resto de la noche (aparece en skipped_runs)`
      );
    }
    // Tope de P1: 5 acciones (cualquier kind) por run en 24h.
    const recent = this.actionsRepo.countSince(runId, new Date(Date.now() - 24 * 3600 * 1000).toISOString());
    if (recent >= SUPERVISOR_ACTION_LIMIT_PER_RUN_24H) {
      throw new SupervisorActionLimitError(
        `Tope alcanzado: ya hay ${recent} acciones del supervisor para el run '${runId}' en las últimas 24h (máximo ${SUPERVISOR_ACTION_LIMIT_PER_RUN_24H})`
      );
    }
    // Tope de noche: max_actions_per_night acciones autónomas en la ventana de 12h.
    const maxPerNight = this.vigilia().max_actions_per_night;
    const inNight = this.actionsRepo.countAllSince(nightStart, 'vigilia');
    if (inNight >= maxPerNight) {
      throw new SupervisorActionLimitError(
        `Tope de noche alcanzado: la vigilia ya ejecutó ${inNight} acciones en las últimas ${VIGIL_NIGHT_WINDOW_HOURS}h (máximo ${maxPerNight})`
      );
    }
    const action: SupervisorAction = this.actionsRepo.create({
      kind,
      run_id: runId,
      ticket_id: run.ticket_id,
      reason,
      params,
      created_by: 'vigilia',
    });
    return await this.actionManager.actDuringVigil(action);
  }

  /** El digest del último despertar como texto para el chat del supervisor. */
  formatDigest(digest: VigiliaDigest): string {
    const lines = [
      '[Bond — digest de vigilia] ' + digest.generated_at,
      '',
      `Detectado (${digest.issues.length}):`,
      ...(digest.issues.length ? digest.issues.map((i) => `- [${i.kind}] run ${i.run_id}: ${i.detail}`) : ['- (nada)']),
      '',
      `Acciones ejecutadas (${digest.executed.length}):`,
      ...(digest.executed.length ? digest.executed.map((a) => `- ${a.kind} sobre ${a.run_id}: ${a.reason}`) : ['- (ninguna)']),
      '',
      `Acciones fallidas (${digest.failed.length}):`,
      ...(digest.failed.length ? digest.failed.map((a) => `- ${a.kind} sobre ${a.run_id}: ${a.error ?? 'error sin detalle'}`) : ['- (ninguna)']),
      '',
      `Propuestas pendientes de aprobación (${digest.pending_proposals.length}):`,
      ...(digest.pending_proposals.length
        ? digest.pending_proposals.map((a) => `- ${a.kind} sobre ${a.run_id}: ${a.reason}`)
        : ['- (ninguna)']),
      '',
      `Destructivas SEÑALADAS (nunca ejecutadas) (${digest.flagged_destructive.length}):`,
      ...(digest.flagged_destructive.length
        ? digest.flagged_destructive.map((f) => `- ${f.kind}${f.run_id ? ` sobre ${f.run_id}` : ''}: ${f.reason}`)
        : ['- (ninguna)']),
    ];
    if (digest.skipped_runs.length > 0) {
      lines.push('', 'Runs saltados (backoff):', ...digest.skipped_runs.map((s) => `- run ${s.run_id}: ${s.reason}`));
    }
    // P3: esperas protegidas informadas (la vigilia no intervino en ellas).
    if (digest.protected_waits && digest.protected_waits.length > 0) {
      lines.push(
        '',
        `Esperas protegidas informadas, no intervenidas (${digest.protected_waits.length}):`,
        ...digest.protected_waits.map((p) => `- run ${p.run_id} [${p.kind}]: ${p.reason}`)
      );
    }
    if (digest.notes.length > 0) {
      lines.push('', 'Notas:', ...digest.notes.map((n) => `- ${n}`));
    }
    return lines.join('\n');
  }
}