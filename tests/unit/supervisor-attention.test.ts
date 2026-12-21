/**
 * Plan 2026-12-18-supervisor-de-la-factoria P3: esperas y autonomía.
 * La matriz de clasificación de esperas (classifyRunAttention) y la comprobación en
 * servidor previa a ejecutar (checkMechanicalCause): ni el mensaje automático ni una
 * petición directa reactivan un run que espera a la persona, tiene hora prevista o
 * causa incierta; una incidencia mecánica confirmada permite la recuperación
 * correspondiente; la actividad normal se distingue de las esperas.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  classifyRunAttention,
  checkMechanicalCause,
  ATTENTION_KINDS,
  type RunAttention,
} from '../../src/core/supervisor-attention.ts';
import { agentExitedReason, hostRebootReason, LOGIN_REQUIRED } from '../../src/core/orchestrator.ts';
import { stuckReason } from '../../src/core/stuck.ts';

const run = (over: Record<string, unknown> = {}) => ({
  state: 'running' as string,
  failure_reason: null as string | null,
  resume_at: null as string | null,
  resume_agent: null as string | null,
  loop_state: null as string | null,
  ...over,
});

/** El motivo de rechazo de la comprobación (falla el test si la causa fue aceptada). */
const rejectReason = (g: { ok: boolean; reason?: string; cause?: string }): string => {
  assert.strictEqual(g.ok, false, 'la causa debe rechazarse');
  return (g as { ok: false; reason: string }).reason;
};

const stuckContext = { kind: 'context' as const, reason: stuckReason('gru', { kind: 'context', detail: '126K de 131K' }) };
const stuckBudget = { kind: 'budget' as const, reason: stuckReason('gru', { kind: 'budget', detail: 'se restablece a las 3pm' }) };

describe('P3 — classifyRunAttention: la matriz de esperas', () => {
  it('los kinds del contrato son human, scheduled, mechanical, unknown y none', () => {
    assert.deepStrictEqual([...ATTENTION_KINDS], ['human', 'scheduled', 'mechanical', 'unknown', 'none']);
  });

  it('actividad normal: running/verifying/analyzing/queued/ready → none', () => {
    for (const state of ['running', 'verifying', 'analyzing', 'queued', 'ready']) {
      const att = classifyRunAttention(run({ state }));
      assert.strictEqual(att.kind, 'none', `${state} debe ser actividad normal`);
      assert.match(att.reason, /actividad normal/);
    }
  });

  it('reanudación prevista → scheduled, protegida aunque haya señales mecánicas simultáneas', () => {
    const at = '2026-12-18T20:00:00.000Z';
    const plain = classifyRunAttention(run({ state: 'waiting', resume_at: at, resume_agent: 'gru' }));
    assert.strictEqual(plain.kind, 'scheduled');
    assert.match(plain.reason, /reanudación prevista/);
    assert.match(plain.reason, /gru/);
    // Terminal muerto / hallazgo de stuck a la vez: sigue protegida.
    const withStuck = classifyRunAttention(run({ state: 'waiting', resume_at: at }), stuckContext);
    assert.strictEqual(withStuck.kind, 'scheduled');
    const withExited = classifyRunAttention(run({ state: 'waiting', resume_at: at, failure_reason: agentExitedReason(0) }));
    assert.strictEqual(withExited.kind, 'scheduled');
  });

  it('solicitudes de persona de Gru y paradas del loop → human', () => {
    const gru = classifyRunAttention(run({ state: 'waiting', failure_reason: 'gru necesita a una persona: revisa el plan' }));
    assert.strictEqual(gru.kind, 'human');
    assert.match(gru.reason, /el loop espera a una persona/);
    const parado = classifyRunAttention(run({ state: 'waiting', failure_reason: 'Loop parado: 3 rondas sin progreso. gru necesita a una persona.' }));
    assert.strictEqual(parado.kind, 'human');
    const negativa = classifyRunAttention(run({ state: 'waiting', failure_reason: 'Loop terminado con evaluación negativa: revisa el registro del loop.' }));
    assert.strictEqual(negativa.kind, 'human');
    // Loop pausado (la persona lo reanuda o lo detiene), aunque el run siga en marcha.
    const pausado = classifyRunAttention(run({ state: 'running', loop_state: 'paused' }));
    assert.strictEqual(pausado.kind, 'human');
    assert.match(pausado.reason, /pausa/);
  });

  it('espera tras reinicio de la máquina que requiere intervención → human', () => {
    const att = classifyRunAttention(run({ state: 'waiting', failure_reason: hostRebootReason() }));
    assert.strictEqual(att.kind, 'human');
    assert.match(att.reason, /reinicio/);
  });

  it('login pendiente y huecos del hub → human', () => {
    const login = classifyRunAttention(run({ state: 'blocked', failure_reason: LOGIN_REQUIRED.agy }));
    assert.strictEqual(login.kind, 'human');
    assert.match(login.reason, /inicio de sesión/);
    const hub = classifyRunAttention(run({ state: 'blocked', failure_reason: 'hub_incomplete' }));
    assert.strictEqual(hub.kind, 'human');
    assert.match(hub.reason, /huecos/);
  });

  it('incidencia mecánica confirmada → mechanical (agente cerrado, contexto y presupuesto)', () => {
    const exited = classifyRunAttention(run({ state: 'waiting', failure_reason: agentExitedReason(2) }));
    assert.strictEqual(exited.kind, 'mechanical');
    assert.match(exited.reason, /El agente se cerró/);
    // El motivo puede llegar antes de que el reconcile mueva el estado: sigue siendo mecánica.
    const exitedRunning = classifyRunAttention(run({ state: 'running', failure_reason: agentExitedReason(0) }));
    assert.strictEqual(exitedRunning.kind, 'mechanical');
    const context = classifyRunAttention(run({ state: 'waiting', failure_reason: stuckContext.reason }));
    assert.strictEqual(context.kind, 'mechanical');
    const budget = classifyRunAttention(run({ state: 'waiting', failure_reason: stuckBudget.reason }));
    assert.strictEqual(budget.kind, 'mechanical');
    // Con el hallazgo asentado (más preciso que el motivo) da igual el texto.
    assert.strictEqual(classifyRunAttention(run({ state: 'waiting' }), stuckContext).kind, 'mechanical');
    assert.strictEqual(classifyRunAttention(run({ state: 'waiting' }), stuckBudget).kind, 'mechanical');
    // Stuck asentado en un run todavía 'running': mecánica también.
    assert.strictEqual(classifyRunAttention(run({ state: 'running' }), stuckBudget).kind, 'mechanical');
  });

  it('espera ambigua (causa incierta) → unknown: se informa sin intervenir', () => {
    const sinMotivo = classifyRunAttention(run({ state: 'waiting' }));
    assert.strictEqual(sinMotivo.kind, 'unknown');
    assert.match(sinMotivo.reason, /se informa, no se interviene/);
    const esperando = classifyRunAttention(run({ state: 'waiting', failure_reason: 'Esperando respuesta: gru' }));
    assert.strictEqual(esperando.kind, 'unknown');
    const verify = classifyRunAttention(run({ state: 'blocked', failure_reason: 'verification_failed' }));
    assert.strictEqual(verify.kind, 'unknown');
    const delivery = classifyRunAttention(run({ state: 'blocked', failure_reason: 'delivery_failed: capture failed' }));
    assert.strictEqual(delivery.kind, 'unknown');
  });

  it('runs no activos (finished/pr_ready/failed) → none', () => {
    for (const state of ['finished', 'pr_ready', 'failed']) {
      const att = classifyRunAttention(run({ state }));
      assert.strictEqual(att.kind, 'none');
      assert.match(att.reason, /no está activo/);
    }
  });

  it('el reason es texto siempre presente', () => {
    for (const att of [
      classifyRunAttention(run()),
      classifyRunAttention(run({ state: 'waiting' })),
      classifyRunAttention(run({ state: 'waiting', resume_at: 'x' })),
    ]) {
      assert.ok(typeof att.reason === 'string' && att.reason.length > 0);
    }
  });
});

describe('P3 — checkMechanicalCause: comprobación en servidor justo antes de ejecutar', () => {
  const base = {
    mode: 'vigil' as const,
    run: { id: 'run-1', state: 'waiting' },
    attention: { kind: 'mechanical', reason: agentExitedReason(0) } as RunAttention,
    kind: 'nudge',
  };

  it('vigilia: rechaza esperas protegidas e inciertas, con su motivo', () => {
    for (const [kind, label] of [['human', 'persona'], ['scheduled', 'hora prevista'], ['unknown', 'incierta']] as const) {
      const gate = checkMechanicalCause({ ...base, attention: { kind, reason: `motivo ${kind}` } });
      assert.strictEqual(gate.ok, false, `${kind} debe rechazarse`);
      assert.match(rejectReason(gate), new RegExp(label));
    }
  });

  it('vigilia: actividad normal sin evidencia → rechaza; con agente cerrado o stuck → permite', () => {
    const none = { ...base, kind: 'nudge', attention: { kind: 'none', reason: 'actividad normal (estado \'running\')' } as RunAttention };
    const sinEvidencia = checkMechanicalCause({ ...none, run: { id: 'run-1', state: 'running' }, closedAgents: [] });
    assert.strictEqual(sinEvidencia.ok, false);
    assert.match(rejectReason(sinEvidencia), /actividad normal/);
    const conCerrado = checkMechanicalCause({ ...none, run: { id: 'run-1', state: 'running' }, closedAgents: [{ name: 'gru' }] });
    assert.strictEqual(conCerrado.ok, true);
    const conStuck = checkMechanicalCause({ ...none, run: { id: 'run-1', state: 'running' }, closedAgents: [], stuck: stuckContext });
    assert.strictEqual(conStuck.ok, true);
  });

  it('YOLO conserva el comportamiento P1 en actividad normal (no exige evidencia)', () => {
    const gate = checkMechanicalCause({
      mode: 'yolo',
      kind: 'nudge',
      run: { id: 'run-1', state: 'running' },
      attention: { kind: 'none', reason: 'actividad normal (estado \'running\')' },
      closedAgents: [],
    });
    assert.strictEqual(gate.ok, true);
  });

  it('YOLO tampoco reactiva esperas protegidas o inciertas', () => {
    for (const kind of ['human', 'scheduled', 'unknown'] as const) {
      const gate = checkMechanicalCause({ ...base, mode: 'yolo', attention: { kind, reason: `motivo ${kind}` } });
      assert.strictEqual(gate.ok, false, `${kind} no se reactiva ni con YOLO`);
    }
  });

  it('cada kind solo con su recuperación correspondiente (vigilia)', () => {
    // resume es la recuperación de un presupuesto agotado.
    const exited = checkMechanicalCause({ ...base, kind: 'resume' });
    assert.strictEqual(exited.ok, false);
    assert.match(rejectReason(exited), /presupuesto agotado/);
    const budget = checkMechanicalCause({
      ...base,
      kind: 'resume',
      attention: { kind: 'mechanical', reason: stuckBudget.reason! },
      stuck: stuckBudget,
    });
    assert.strictEqual(budget.ok, true);
    // El presupuesto por motivo (sin hallazgo asentado) también vale.
    const budgetPorMotivo = checkMechanicalCause({
      ...base,
      kind: 'resume',
      attention: { kind: 'mechanical', reason: stuckBudget.reason! },
    });
    assert.strictEqual(budgetPorMotivo.ok, true);
    // relaunch necesita agente cerrado o hallazgo de stuck.
    const relaunchSin = checkMechanicalCause({ ...base, kind: 'relaunch', closedAgents: [] });
    assert.strictEqual(relaunchSin.ok, false);
    assert.match(rejectReason(relaunchSin), /agente cerrado|stuck/);
    const relaunchCon = checkMechanicalCause({ ...base, kind: 'relaunch', closedAgents: [{ name: 'gru' }] });
    assert.strictEqual(relaunchCon.ok, true);
    const relaunchStuck = checkMechanicalCause({ ...base, kind: 'relaunch', closedAgents: [], stuck: stuckContext });
    assert.strictEqual(relaunchStuck.ok, true);
    // En YOLO no se exige la correspondencia (lo decide la persona viéndolo).
    const yoloResume = checkMechanicalCause({
      ...base,
      mode: 'yolo',
      kind: 'resume',
      attention: { kind: 'mechanical', reason: agentExitedReason(0) },
      closedAgents: [],
    });
    assert.strictEqual(yoloResume.ok, true);
  });

  it('runs no accionables (finished/pr_ready/failed/queued) → rechaza en los dos modos', () => {
    for (const state of ['finished', 'pr_ready', 'failed']) {
      for (const mode of ['vigil', 'yolo'] as const) {
        const gate = checkMechanicalCause({ ...base, mode, run: { id: 'run-1', state } });
        assert.strictEqual(gate.ok, false, `${state} (${mode}) debe rechazarse`);
        assert.match(rejectReason(gate), /accionable/);
      }
    }
  });
});