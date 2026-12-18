/**
 * Plan 2026-12-18-supervisor-de-la-factoria P3: esperas y autonomía.
 *
 * El orquestador clasifica cada espera de un run con su propia evidencia (estado,
 * motivo registrado, reanudación programada, loop y hallazgos de stuck) y esa MISMA
 * clasificación la usan el estado (`GET /api/v1/supervisor/status`, campo aditivo
 * `attention: { kind, reason }`), las instrucciones del Supervisor, el resumen de
 * vigilia y la comprobación en servidor justo antes de ejecutar una acción de la
 * vigilia. Decisión aprobada: «reservar la vigilia para incidencias mecánicas
 * comprobadas» — una espera humana, programada o incierta se informa sin intervenir,
 * incluso ante señales mecánicas simultáneas; la API sigue siendo la autoridad.
 *
 * kinds del contrato con bond-app:
 * - `human`: el run espera a una persona (solicitud de persona de Gru, pausa del
 *   loop, espera tras reinicio de la máquina que requiere intervención, login
 *   pendiente, huecos del hub). Solo la persona la termina.
 * - `scheduled`: reanudación prevista (hora programada); protegida aunque haya
 *   señales mecánicas a la vez.
 * - `mechanical`: incidencia mecánica confirmada con recuperación conocida (agente
 *   cerrado, contexto lleno, presupuesto agotado): la vigilia puede aplicarla bajo
 *   las guardas existentes.
 * - `unknown`: espera ambigua (causa incierta): se informa sin intervenir.
 * - `none`: actividad normal (o el run no está activo).
 *
 * Ausencia de clasificación (respuestas anteriores de la API) implica información
 * insuficiente para automatizar: bond-app debe comportarse como hoy.
 */
import { isLoopWaitReason, hostRebootReason, LOGIN_REQUIRED, AGENT_EXITED_PREFIX } from './orchestrator.ts';
import { STUCK_CONTEXT_MARK, STUCK_BUDGET_MARK } from './stuck.ts';

/** Los kinds del contrato aditivo `attention` (bond-app los refleja en el lateral). */
export const ATTENTION_KINDS = ['human', 'scheduled', 'mechanical', 'unknown', 'none'] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];

/** `attention: { kind, reason }` tal cual viaja en cada run de GET /supervisor/status. */
export interface RunAttention {
  kind: AttentionKind;
  reason: string;
}

/** Un hallazgo de stuck asentado para el run (stuck.ts / stuckByRun del orquestador). */
export interface AttentionStuck {
  kind: 'context' | 'budget';
  reason?: string | null;
}

/** Estados de actividad normal: nada que clasificar como espera. */
const ACTIVE_STATES: ReadonlySet<string> = new Set(['ready', 'queued', 'running', 'verifying', 'analyzing']);
/** Estados en los que una acción del supervisor tiene sentido (los de sus primitivas). */
const ACTIONABLE_STATES: ReadonlySet<string> = new Set(['running', 'waiting', 'blocked']);

export function isAgentExitedReason(reason: string | null | undefined): boolean {
  return String(reason ?? '').startsWith(AGENT_EXITED_PREFIX);
}

export function isContextStuckReason(reason: string | null | undefined): boolean {
  return String(reason ?? '').includes(STUCK_CONTEXT_MARK);
}

export function isBudgetStuckReason(reason: string | null | undefined): boolean {
  return String(reason ?? '').includes(STUCK_BUDGET_MARK);
}

/**
 * La clasificación de un run con la evidencia persistida del orquestador (fila del
 * run + hallazgo de stuck asentado, si lo hay). Determinista y síncrona: la misma
 * política vale para el estado, el brief del despertar y la comprobación previa a
 * ejecutar. Las esperas protegidas se comprueban ANTES que las señales mecánicas:
 * una reanudación prevista o una espera de persona se protegen aunque el terminal
 * esté muerto o haya un hallazgo de stuck a la vez.
 */
export function classifyRunAttention(
  run: {
    state: string;
    failure_reason?: string | null;
    resume_at?: string | null;
    resume_agent?: string | null;
    loop_state?: string | null;
  },
  stuck?: AttentionStuck | null
): RunAttention {
  const reason = String(run.failure_reason ?? '').trim();

  // Reanudación prevista: protegida incluso ante señales mecánicas simultáneas.
  if (run.resume_at) {
    const who = run.resume_agent ? ` (${run.resume_agent})` : '';
    return { kind: 'scheduled', reason: `reanudación prevista a las ${run.resume_at}${who}` };
  }
  // Pausa del loop: la persona la reanuda o la detiene.
  if (run.loop_state === 'paused') {
    return { kind: 'human', reason: 'el loop está en pausa: la persona lo reanuda o lo detiene' };
  }
  // Esperas del loop para la persona (solicitud de persona de Gru, loop parado,
  // evaluación negativa): solo la persona las termina.
  if (isLoopWaitReason(reason)) {
    return { kind: 'human', reason: `el loop espera a una persona: ${reason}` };
  }
  // Espera tras reinicio de la máquina: la persona rearranca el agente.
  if (reason && reason === hostRebootReason()) {
    return { kind: 'human', reason: 'espera a que la persona rearreque el agente tras el reinicio de la máquina' };
  }
  // Falta el inicio de sesión del agente (Ajustes): lo pone la persona.
  if (reason && (Object.values(LOGIN_REQUIRED) as string[]).includes(reason)) {
    return { kind: 'human', reason: `falta el inicio de sesión del agente: ${reason}` };
  }
  // El hub le falta algo al ticket: la persona aprueba los arreglos.
  if (reason === 'hub_incomplete') {
    return { kind: 'human', reason: 'el hub del ticket tiene huecos: la persona aprueba los arreglos' };
  }

  // Incidencias mecánicas confirmadas (con recuperación conocida).
  if (isAgentExitedReason(reason)) {
    return { kind: 'mechanical', reason };
  }
  if (stuck?.kind === 'context' || (!stuck && isContextStuckReason(reason))) {
    return { kind: 'mechanical', reason: stuck?.reason || reason };
  }
  if (stuck?.kind === 'budget' || (!stuck && isBudgetStuckReason(reason))) {
    return { kind: 'mechanical', reason: stuck?.reason || reason };
  }

  // Actividad normal.
  if (ACTIVE_STATES.has(run.state)) {
    return { kind: 'none', reason: `actividad normal (estado '${run.state}')` };
  }
  // Espera sin causa mecánica confirmada: ambigua, se informa sin intervenir.
  if (run.state === 'waiting' || run.state === 'blocked') {
    return {
      kind: 'unknown',
      reason: `espera sin causa mecánica confirmada${reason ? ` (${reason})` : ''}: se informa, no se interviene`,
    };
  }
  return { kind: 'none', reason: `el run no está activo (estado '${run.state}')` };
}

/**
 * La comprobación en servidor JUSTO ANTES de ejecutar: una acción solo se ejecuta
 * con una causa mecánica actual compatible.
 *
 * - Esperas protegidas (`human`, `scheduled`) o inciertas (`unknown`): se rechazan
 *   en los dos modos — ni el mensaje automático (vigilia) ni una petición directa
 *   (YOLO) reactivan un run que espera a la persona, tiene hora prevista o causa
 *   incierta. En YOLO la propuesta queda pendiente para la persona; en la vigilia
 *   se rechaza sin consumir cuota ni tocar terminales.
 * - Vigilia (`mode: 'vigil'`): además exige causa mecánica comprobada — runs en
 *   actividad normal solo se actúan con evidencia actual (agente cerrado o hallazgo
 *   de stuck) — y cada kind solo con su recuperación correspondiente: `resume`
 *   requiere presupuesto agotado; `relaunch` requiere agente cerrado o hallazgo de
 *   stuck; `nudge` basta con la causa mecánica.
 * - YOLO (`mode: 'yolo'`): conserva el comportamiento P1 para runs mecánicos o en
 *   actividad normal (la persona ve el run y aprueba en el modo estándar).
 */
export function checkMechanicalCause(gate: {
  mode: 'vigil' | 'yolo';
  run: { id: string; state: string };
  attention: RunAttention;
  kind: string;
  /** Agentes cerrados del run (getClosedAgents); null = no consultados. */
  closedAgents?: Array<{ name: string }> | null;
  /** Hallazgo de stuck asentado para el run. */
  stuck?: AttentionStuck | null;
}): { ok: true; cause: string } | { ok: false; reason: string } {
  const { mode, run, attention: att, kind } = gate;
  if (!ACTIONABLE_STATES.has(run.state)) {
    return { ok: false, reason: `el run no está en un estado accionable (estado '${run.state}'): no se interviene` };
  }
  if (att.kind === 'human' || att.kind === 'scheduled' || att.kind === 'unknown') {
    const label = att.kind === 'human' ? 'espera de persona' : att.kind === 'scheduled' ? 'espera con hora prevista' : 'espera incierta';
    return { ok: false, reason: `el run '${run.id}' está en ${label} (${att.kind}): ${att.reason}` };
  }
  const closed = gate.closedAgents ?? [];
  const stuck = gate.stuck ?? null;
  if (att.kind === 'none') {
    // Actividad normal: en la vigilia solo con evidencia mecánica actual; en YOLO
    // se conserva el comportamiento P1 (la acción la pidió la persona viéndolo).
    if (closed.length > 0) {
      return { ok: true, cause: `el terminal del agente '${closed[0].name}' terminó` };
    }
    if (stuck) {
      return { ok: true, cause: stuck.reason || 'hallazgo de stuck' };
    }
    if (mode === 'vigil') {
      return { ok: false, reason: `el run '${run.id}' muestra actividad normal y sin causa mecánica actual (${att.reason})` };
    }
    return { ok: true, cause: att.reason };
  }
  // att.kind === 'mechanical': incidencia confirmada; en la vigilia, recuperación
  // correspondiente bajo las guardas existentes.
  if (mode === 'vigil') {
    if (kind === 'resume' && !(stuck?.kind === 'budget' || isBudgetStuckReason(att.reason))) {
      return {
        ok: false,
        reason: `resume es la recuperación de un presupuesto agotado: el run '${run.id}' no tiene esa incidencia (${att.reason})`,
      };
    }
    if (kind === 'relaunch' && closed.length === 0 && !stuck) {
      return {
        ok: false,
        reason: `relaunch necesita un agente cerrado o un hallazgo de stuck: el run '${run.id}' no tiene ninguno (${att.reason})`,
      };
    }
  }
  return { ok: true, cause: att.reason };
}