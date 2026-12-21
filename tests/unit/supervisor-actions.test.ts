/**
 * Plan 2026-12-15-ejecucion-supervisor P1: ayuda interactiva + autorizaciones.
 * Propuestas de acción (nudge/relaunch/resume), cola y approve/reject con 409,
 * tope de 24h con 429, YOLO (activación auditada + ejecución directa), destructivas
 * con 400 y auditoría vía eventos 'supervisor.action'.
 *
 * Plan 2026-12-18-supervisor-de-la-factoria P3: con YOLO, justo antes de la ejecución
 * automática se comprueba la causa (supervisor-attention.ts): un run en espera de
 * persona, con hora prevista o con causa incierta no se reactiva — la propuesta
 * queda pendiente para la persona (la aprobación humana se conserva).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { SUPERVISOR_ACTION_LIMIT_PER_RUN_24H } from '../../src/types.ts';

describe('supervisor P1 — acciones, autorizaciones y YOLO', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let eventRepo: EventRepository;
  let hc: FakeHcClient;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-p1-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });

    hc = new FakeHcClient();
    orchestrator = new Orchestrator(ticketRepo, runRepo, settingsRepo, eventBus, new DockerClient(), config, undefined, hc);
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignorar
    }
  });

  const request = async (
    urlPath: string,
    options: { method?: string; body?: unknown } = {}
  ): Promise<{ status: number; body: any }> => {
    return new Promise((resolve, reject) => {
      const req = http.request(
        new URL(urlPath, baseUrl),
        {
          method: options.method || 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${orchestrator.config.authToken}`,
            Host: `127.0.0.1:${port}`,
          },
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c.toString()));
          res.on('end', () => {
            let body: any = null;
            try {
              body = JSON.parse(raw);
            } catch {
              body = raw;
            }
            resolve({ status: res.statusCode || 500, body });
          });
        }
      );
      req.on('error', reject);
      if (options.body !== undefined) req.write(JSON.stringify(options.body));
      req.end();
    });
  };

  /** El repo del ticket de prueba: un slug ASCII (los acentos no valen en repo_url). */
  const repoUrlFor = (title: string): string =>
    `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'run'}`;

  /** Un ticket simple con un run 'running' y su terminal hc vivo (nudge-able). */
  const makeRunningRun = (title: string): { runId: string; terminal: string } => {
    const ticket = orchestrator.ticketRepo.create({
      title,
      repo_url: repoUrlFor(title),
      agent: 'pi',
    });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, { state: 'running', hc_machine: 'm1', hc_terminal: 't-agent' });
    hc.terminals.push({ machine: 'm1', argv: ['pi'], cwd: '/workspace/repo', address: 't-agent', name: 'gru' });
    return { runId: run.id, terminal: 't-agent' };
  };

  /** Un ticket con un run 'waiting' (resume-able). */
  const makeWaitingRun = (title: string): string => {
    const ticket = orchestrator.ticketRepo.create({
      title,
      repo_url: repoUrlFor(title),
      agent: 'pi',
    });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, { state: 'waiting' });
    return run.id;
  };

  const propose = (body: Record<string, unknown>) => request('/api/v1/supervisor/actions', { method: 'POST', body });

  const supervisorActionEvents = (runId: string) =>
    eventRepo.list({ runId }).filter((e) => e.type === 'supervisor.action');

  /** El payload del evento como objeto (el tipo de OrchestratorEvent es una unión). */
  const payloadOf = (e: { payload: unknown }): Record<string, unknown> => e.payload as Record<string, unknown>;

  // --- settings: yolo ----------------------------------------------------------------------

  describe('GET/PUT /api/v1/supervisor/settings (yolo)', () => {
    it('PUT yolo:true queda persistido y se audita como evento; re-PUT no vuelve a auditar', async () => {
      const res = await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.yolo, true);
      const again = await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
      assert.strictEqual(again.status, 200);
      const events = eventRepo.list().filter((e) => e.type === 'supervisor.yolo');
      assert.strictEqual(events.length, 1, 'una activación = un evento');
      assert.deepStrictEqual(events[0].payload, { yolo: true, actor: 'user' });
      const off = await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
      assert.strictEqual(off.body.yolo, false);
    });

    it('PUT con yolo no booleano responde 400', async () => {
      const res = await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: 'yes' } });
      assert.strictEqual(res.status, 400);
      assert.ok(res.body.error);
    });
  });

  // --- propuestas ---------------------------------------------------------------------------

  describe('POST /api/v1/supervisor/actions', () => {
    it('propone una acción pendiente con el contrato completo y la audita', async () => {
      const { runId } = makeRunningRun('Propuesta pendiente');
      const res = await propose({ kind: 'nudge', run_id: runId, reason: 'lleva 20 min sin responder' });
      assert.strictEqual(res.status, 201);
      assert.ok(res.body.id);
      assert.strictEqual(res.body.kind, 'nudge');
      assert.strictEqual(res.body.run_id, runId);
      assert.strictEqual(res.body.reason, 'lleva 20 min sin responder');
      assert.strictEqual(res.body.status, 'pending');
      assert.ok(res.body.created_at);
      assert.strictEqual(res.body.executed_at, null);

      const events = supervisorActionEvents(runId);
      assert.strictEqual(events.length, 1);
      assert.deepStrictEqual(payloadOf(events[0]), {
        action_id: res.body.id,
        kind: 'nudge',
        run_id: runId,
        status: 'pending',
        actor: 'supervisor',
      });
    });

    it('rechaza con 400 las destructivas sin primitiva (delete/merge/budget): no se encolan', async () => {
      const { runId } = makeRunningRun('Destructivas sin primitiva');
      for (const kind of ['delete', 'merge', 'budget']) {
        const res = await propose({ kind, run_id: runId, reason: 'x' });
        assert.strictEqual(res.status, 400, `${kind} debe responder 400`);
        assert.match(res.body.error, /destructiva|primitiva/);
      }
      const pending = await request('/api/v1/supervisor/actions?status=pending');
      assert.ok(!pending.body.some((a: any) => a.run_id === runId), 'ninguna quedó persistida');
    });

    it('kind desconocido, reason vacío y params no-objeto: 400; run inexistente: 404', async () => {
      const { runId } = makeRunningRun('Validaciones');
      assert.strictEqual((await propose({ kind: 'hack', run_id: runId, reason: 'x' })).status, 400);
      assert.strictEqual((await propose({ kind: 'nudge', run_id: runId, reason: '  ' })).status, 400);
      assert.strictEqual((await propose({ kind: 'nudge', run_id: runId, reason: 'x', params: [1] })).status, 400);
      assert.strictEqual((await propose({ kind: 'nudge', run_id: 'run-inexistente', reason: 'x' })).status, 404);
    });

    it('tope: 5 acciones por run en 24h; la sexta responde 429 { error }', async () => {
      const { runId } = makeRunningRun('Tope 24h');
      for (let i = 0; i < SUPERVISOR_ACTION_LIMIT_PER_RUN_24H; i++) {
        const ok = await propose({ kind: 'nudge', run_id: runId, reason: `tope ${i}` });
        assert.strictEqual(ok.status, 201, `acción ${i} debe caber`);
      }
      const over = await propose({ kind: 'nudge', run_id: runId, reason: 'se pasa' });
      assert.strictEqual(over.status, 429);
      assert.ok(over.body.error);
      // El contador es persistido: otro run no se ve afectado.
      const other = makeRunningRun('Otro run');
      assert.strictEqual((await propose({ kind: 'nudge', run_id: other.runId, reason: 'x' })).status, 201);
    });
  });

  // --- listado ------------------------------------------------------------------------------

  describe('GET /api/v1/supervisor/actions', () => {
    it('?status=pending trae solo pendientes; all (o vacío) el histórico, más recientes primero', async () => {
      const { runId } = makeRunningRun('Listado');
      const a = await propose({ kind: 'nudge', run_id: runId, reason: 'primera' });
      const b = await propose({ kind: 'resume', run_id: runId, reason: 'segunda', params: { name: 'gru', at: new Date(Date.now() + 3600_000).toISOString() } });
      await request(`/api/v1/supervisor/actions/${b.body.id}/reject`, { method: 'POST', body: {} });

      const pending = await request('/api/v1/supervisor/actions?status=pending');
      assert.strictEqual(pending.status, 200);
      assert.ok(pending.body.every((x: any) => x.status === 'pending'));
      assert.ok(pending.body.some((x: any) => x.id === a.body.id));
      assert.ok(!pending.body.some((x: any) => x.id === b.body.id), 'la rechazada no está pendiente');

      const all = await request('/api/v1/supervisor/actions?status=all');
      assert.ok(all.body.some((x: any) => x.id === a.body.id));
      assert.ok(all.body.some((x: any) => x.id === b.body.id), 'el histórico incluye la rechazada');
      // más recientes primero
      const ids = all.body.map((x: any) => x.id);
      assert.ok(ids.indexOf(b.body.id) < ids.indexOf(a.body.id));

      assert.strictEqual((await request('/api/v1/supervisor/actions?status=tal-vez')).status, 400);
    });
  });

  // --- approve -------------------------------------------------------------------------------

  describe('POST /api/v1/supervisor/actions/<id>/approve', () => {
    it('ejecuta con la primitiva (nudgeRun), devuelve executed + result y audita con actor user', async () => {
      const { runId, terminal } = makeRunningRun('Aprobar nudge');
      const res = await propose({ kind: 'nudge', run_id: runId, reason: 'responde al nudge', params: { message: 'retoma la verificación' } });
      const sentBefore = hc.sent.length;

      const ok = await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.status, 'executed');
      assert.ok(ok.body.executed_at);
      assert.strictEqual(ok.body.result.state, 'running');
      // el mensaje del nudge llegó al terminal del agente
      const sent = hc.sent.slice(sentBefore);
      assert.ok(sent.some((s) => s.address === terminal && s.text === 'retoma la verificación'));

      const events = supervisorActionEvents(runId);
      const decided = events.find((e) => payloadOf(e).action_id === res.body.id && payloadOf(e).status === 'executed');
      assert.ok(decided, 'la ejecución quedó auditada');
      assert.strictEqual(payloadOf(decided!).actor, 'user');

      // ya decidida → 409 (approve o reject)
      assert.strictEqual((await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' })).status, 409);
      assert.strictEqual((await request(`/api/v1/supervisor/actions/${res.body.id}/reject`, { method: 'POST', body: {} })).status, 409);
      // acción inexistente → 404
      assert.strictEqual((await request('/api/v1/supervisor/actions/no-existe/approve', { method: 'POST' })).status, 404);
    });

    it('resume: programa la reanudación (scheduleResume) y la ejecuta', async () => {
      const runId = makeWaitingRun('Aprobar resume');
      const at = new Date(Date.now() + 3600_000).toISOString();
      const res = await propose({ kind: 'resume', run_id: runId, reason: 'presupuesto vuelve pronto', params: { name: 'gru', at } });
      const ok = await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.status, 'executed');
      assert.strictEqual(ok.body.result.agent, 'gru');
      const run = orchestrator.runRepo.get(runId)!;
      assert.strictEqual(run.resume_agent, 'gru');
      assert.ok(run.resume_at);
    });

    it('un fallo de la primitiva queda como failed con result.error (la acción sigue consultable)', async () => {
      const runId = makeWaitingRun('Resume inválido');
      // sin params.name la ejecución falla de forma controlada (no 500)
      const res = await propose({ kind: 'resume', run_id: runId, reason: 'olvidé el nombre' });
      const ok = await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.status, 'failed');
      assert.match(ok.body.result.error, /name/);
      assert.strictEqual(ok.body.executed_at, ok.body.decided_at);
    });
  });

  // --- reject --------------------------------------------------------------------------------

  describe('POST /api/v1/supervisor/actions/<id>/reject', () => {
    it('rechaza con motivo opcional, audita y bloquea una segunda decisión con 409', async () => {
      const { runId } = makeRunningRun('Rechazar');
      const res = await propose({ kind: 'nudge', run_id: runId, reason: 'no hace falta' });
      const no = await request(`/api/v1/supervisor/actions/${res.body.id}/reject`, { method: 'POST', body: { reason: 'ya lo vi' } });
      assert.strictEqual(no.status, 200);
      assert.strictEqual(no.body.status, 'rejected');
      assert.strictEqual(no.body.reject_reason, 'ya lo vi');
      assert.strictEqual(no.body.executed_at, null);

      const events = supervisorActionEvents(runId);
      const decided = events.find((e) => payloadOf(e).action_id === res.body.id && payloadOf(e).status === 'rejected');
      assert.ok(decided && payloadOf(decided).actor === 'user');

      assert.strictEqual((await request(`/api/v1/supervisor/actions/${res.body.id}/reject`, { method: 'POST', body: {} })).status, 409);
      assert.strictEqual((await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' })).status, 409);
    });
  });

  // --- YOLO -----------------------------------------------------------------------------------

  describe('YOLO: ejecución directa auditada', () => {
    it('con yolo activo, la propuesta se ejecuta al momento (201 executed)', async () => {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
      const { runId, terminal } = makeRunningRun('Yolo nudge');
      const sentBefore = hc.sent.length;

      const res = await propose({ kind: 'nudge', run_id: runId, reason: 'modo yolo' });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.status, 'executed');
      assert.strictEqual(res.body.kind, 'nudge');
      assert.strictEqual(res.body.run_id, runId);
      assert.ok(res.body.created_at);
      assert.ok(res.body.executed_at);
      assert.strictEqual(res.body.result.state, 'running');
      assert.ok(hc.sent.slice(sentBefore).some((s) => s.address === terminal));

      // auditada igual que en el modo estándar, con actor supervisor (la ejecutó él)
      const events = supervisorActionEvents(runId);
      assert.ok(events.some((e) => payloadOf(e).action_id === res.body.id && payloadOf(e).status === 'executed' && payloadOf(e).actor === 'supervisor'));

      // el histórico la incluye ya decidida; la cola queda vacía para ese run
      const pending = await request('/api/v1/supervisor/actions?status=pending');
      assert.ok(!pending.body.some((x: any) => x.run_id === runId));
      const all = await request('/api/v1/supervisor/actions?status=all');
      assert.ok(all.body.some((x: any) => x.id === res.body.id && x.status === 'executed'));

      // y un approve posterior no vuelve a ejecutar (409: ya decidida)
      assert.strictEqual((await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' })).status, 409);

      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
    });

    it('con yolo activo un fallo de la primitiva responde 201 failed (no se traga el error)', async () => {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
      try {
        const runId = makeWaitingRun('Yolo resume mal');
        // P3: la ejecución automática exige una causa mecánica actual (agente cerrado).
        orchestrator.runRepo.update(runId, { failure_reason: 'El agente se cerró (código 0): escríbele para relanzarlo o márcalo terminado' });
        const res = await propose({ kind: 'resume', run_id: runId, reason: 'sin nombre' });
        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.status, 'failed');
        assert.ok(res.body.result.error);
      } finally {
        await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
      }
    });

    it('P3: con yolo, un run en espera protegida no se reactiva: la propuesta queda pendiente', async () => {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
      try {
        // Espera de persona (solicitud de Gru): ni una petición directa la reactiva.
        const runId = makeWaitingRun('Yolo espera protegida');
        orchestrator.runRepo.update(runId, { failure_reason: 'gru necesita a una persona: revisa el plan' });
        const sentBefore = hc.sent.length;
        const res = await propose({ kind: 'nudge', run_id: runId, reason: 'modo yolo sobre espera protegida' });
        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.status, 'pending', 'queda pendiente para la persona, no ejecutada');
        assert.strictEqual(res.body.executed_at, null);
        assert.strictEqual(hc.sent.length, sentBefore, 'no se escribió nada al terminal');
        const events = supervisorActionEvents(runId);
        assert.ok(events.some((e) => payloadOf(e).action_id === res.body.id && payloadOf(e).status === 'pending'));
        // La persona sigue pudiendo decidir (los mandos humanos se conservan): rechazar.
        const no = await request(`/api/v1/supervisor/actions/${res.body.id}/reject`, { method: 'POST', body: { reason: 'lo decido yo' } });
        assert.strictEqual(no.body.status, 'rejected');
      } finally {
        await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
      }
    });
  });

  // --- relaunch (validación de params; la mecánica es del orquestador) -------------------------

  describe('relaunch', () => {
    it('exige params.name: sin él la ejecución falla con error claro (no 500)', async () => {
      const { runId } = makeRunningRun('Relaunch sin nombre');
      const res = await propose({ kind: 'relaunch', run_id: runId, reason: 'el agente murió' });
      assert.strictEqual(res.status, 201);
      const ok = await request(`/api/v1/supervisor/actions/${res.body.id}/approve`, { method: 'POST' });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.status, 'failed');
      assert.match(ok.body.result.error, /name/);
    });
  });
});