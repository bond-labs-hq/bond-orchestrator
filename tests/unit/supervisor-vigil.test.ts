/**
 * Plan 2026-12-15-ejecucion-supervisor P2: la vigilia nocturna autónoma.
 * Ajustes (objeto 'vigilia' con rangos), los 3 endpoints /api/v1/supervisor/vigilia*,
 * guardas server-side de las acciones del despertar (supervisables, destructivas 400
 * y señaladas, tope de noche 429, backoff tras 3 fallos), el despertar manual (409 en
 * curso) y el digest (persistido, enviado al chat y con las destructivas señaladas).
 * Además: los params viajan a la ejecución (relaunch/resume exitosos vía /vigilia/actions)
 * y al desactivar la vigilia se resetean armed_at/last_run_at (re-activar no despierta
 * de inmediato).
 *
 * Plan 2026-12-18-supervisor-de-la-factoria P3: las esperas protegidas (de la persona,
 * con hora prevista o inciertas) se informan (protected_waits del digest y el brief con
 * «NO los toques») y la vigilia no interviene: vigilAct las rechaza con 400 sin consumir
 * cuota; si el estado cambia tras el aviso se protege el nuevo estado; cada kind solo con
 * su recuperación correspondiente (resume ↔ presupuesto, relaunch ↔ agente cerrado/stuck).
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
import { DockerClient, type ContainerStartOptions } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { ConflictError, ValidationError, agentExitedReason } from '../../src/core/orchestrator.ts';
import { SupervisorActionLimitError } from '../../src/core/supervisor-actions.ts';
import { SUPERVISOR_DESTRUCTIVE_ACTION_KINDS } from '../../src/types.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('supervisor P2 — vigilia nocturna autónoma', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let eventRepo: EventRepository;
  let hc: FakeHcClient;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-p2-test-'));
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
    // El timer del ciclo automático (si quedó armado por un PUT) no debe colgar el proceso.
    orchestrator.supervisorVigil.stop();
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

  const putSettings = (body: Record<string, unknown>) =>
    request('/api/v1/supervisor/settings', { method: 'PUT', body });

  /** Un ticket simple con un run 'running' y su terminal hc vivo (nudge-able). */
  const makeRunningRun = (title: string, supervisable = true): { runId: string; terminal: string } => {
    const ticket = orchestrator.ticketRepo.create({
      title,
      repo_url: `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() || 'run'}`,
      agent: 'pi',
      supervisable,
    });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, { state: 'running', hc_machine: 'm1', hc_terminal: 't-agent' });
    hc.terminals.push({ machine: 'm1', argv: ['pi'], cwd: '/workspace/repo', address: 't-agent', name: 'gru' });
    return { runId: run.id, terminal: 't-agent' };
  };

  const vigilAct = (body: Record<string, unknown>) =>
    request('/api/v1/supervisor/vigilia/actions', { method: 'POST', body });

  /** Un ticket con un run 'waiting' (resume-able, como en P1). */
  const makeWaitingRun = (title: string): string => {
    const ticket = orchestrator.ticketRepo.create({
      title,
      repo_url: `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() || 'run'}`,
      agent: 'pi',
    });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, { state: 'waiting' });
    return run.id;
  };

  /** P3: run 'waiting' con causa mecánica confirmada (agente cerrado) y terminal vivo. */
  const makeMechanicalRun = (title: string): { runId: string; terminal: string } => {
    const ticket = orchestrator.ticketRepo.create({
      title,
      repo_url: `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase() || 'run'}`,
      agent: 'pi',
    });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, {
      state: 'waiting',
      failure_reason: agentExitedReason(0),
      hc_machine: 'm1',
      hc_terminal: 't-agent',
    });
    hc.terminals.push({ machine: 'm1', argv: ['pi'], cwd: '/workspace/repo', address: 't-agent', name: 'gru' });
    return { runId: run.id, terminal: 't-agent' };
  };

  // --- ajustes: el objeto 'vigilia' y sus rangos ------------------------------------------------

  describe('GET/PUT /api/v1/supervisor/settings — vigilia', () => {
    it('GET trae los defaults del contrato P2 (vigilia apagada, 60 min, tope 10)', async () => {
      const res = await request('/api/v1/supervisor/settings');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.vigilia, { enabled: false, interval_minutes: 60, max_actions_per_night: 10 });
    });

    it('PUT guarda el objeto vigilia parcial y lo devuelve', async () => {
      const res = await putSettings({ vigilia: { enabled: true, interval_minutes: 30, max_actions_per_night: 3 } });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.vigilia, { enabled: true, interval_minutes: 30, max_actions_per_night: 3 });
      const got = await request('/api/v1/supervisor/settings');
      assert.deepStrictEqual(got.body.vigilia, { enabled: true, interval_minutes: 30, max_actions_per_night: 3 });
    });

    it('intervalo fuera de rango (15–720) y tope fuera de rango (1–50): 400', async () => {
      for (const body of [
        { vigilia: { interval_minutes: 14 } },
        { vigilia: { interval_minutes: 721 } },
        { vigilia: { interval_minutes: 30.5 } },
        { vigilia: { max_actions_per_night: 0 } },
        { vigilia: { max_actions_per_night: 51 } },
        { vigilia: { enabled: 'yes' } },
        { vigilia: 'no' },
      ]) {
        const res = await putSettings(body);
        assert.strictEqual(res.status, 400, `${JSON.stringify(body)} debe responder 400`);
        assert.ok(res.body.error);
      }
    });

    it('un PUT inválido no guarda nada a medias', async () => {
      const before = (await request('/api/v1/supervisor/settings')).body.vigilia;
      const res = await putSettings({ vigilia: { interval_minutes: 45, max_actions_per_night: 99 } });
      assert.strictEqual(res.status, 400);
      const after = (await request('/api/v1/supervisor/settings')).body.vigilia;
      assert.deepStrictEqual(after, before, 'el PUT inválido no dejó ajustes a medias');
    });

    it('los extremos válidos (15/720 y 1/50) se aceptan', async () => {
      assert.strictEqual((await putSettings({ vigilia: { interval_minutes: 15, max_actions_per_night: 1 } })).status, 200);
      assert.strictEqual((await putSettings({ vigilia: { interval_minutes: 720, max_actions_per_night: 50 } })).status, 200);
    });
  });

  // --- GET /vigilia ----------------------------------------------------------------------------

  describe('GET /api/v1/supervisor/vigilia', () => {
    it('el estado del contrato: enabled, running, last/next, acciones, saltados y digest', async () => {
      await putSettings({ enabled: true, agent: 'pi', vigilia: { enabled: false } });
      const res = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.enabled, false);
      assert.strictEqual(res.body.running, false);
      assert.strictEqual(res.body.last_run_at, null);
      // Sin vigilia activa no hay ciclo que calcular.
      assert.strictEqual(res.body.next_run_at, null);
      assert.strictEqual(res.body.actions_in_night, 0);
      assert.deepStrictEqual(res.body.skipped_runs, []);
      assert.strictEqual(res.body.digest, null);

      // Con la vigilia activa hay próximo despertar (última corrida o línea de arranque + intervalo).
      await putSettings({ vigilia: { enabled: true, interval_minutes: 60 } });
      const on = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(on.body.enabled, true);
      assert.ok(on.body.next_run_at, 'con vigilia y supervisor activos hay next_run_at');
      assert.ok(Number.isFinite(Date.parse(on.body.next_run_at)));
    });

    it('el on/off global apagado deja sin ciclo (next_run_at null)', async () => {
      await putSettings({ enabled: false });
      const res = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(res.body.enabled, true); // la vigilia sigue marcada
      assert.strictEqual(res.body.next_run_at, null); // pero sin supervisor no hay ciclo
      await putSettings({ enabled: true });
    });
  });

  // --- acciones del despertar: guardas server-side ------------------------------------------------

  describe('POST /api/v1/supervisor/vigilia/actions', () => {
    it('ejecuta un nudge sobre un run supervisable con causa mecánica y lo audita con actor «vigilia»', async () => {
      // P3: la vigilia solo actúa con causa mecánica comprobada (agente cerrado).
      const { runId, terminal } = makeMechanicalRun('Vigilia nudge');
      const sentBefore = hc.sent.length;
      const res = await vigilAct({ kind: 'nudge', run_id: runId, reason: 'despertar: el agente no responde' });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.kind, 'nudge');
      assert.strictEqual(res.body.status, 'executed');
      assert.strictEqual(res.body.created_by, 'vigilia');
      assert.ok(hc.sent.slice(sentBefore).some((s) => s.address === terminal));

      const events = eventRepo.list({ runId }).filter((e) => e.type === 'supervisor.action');
      const executed = events.find((e) => (e.payload as any).action_id === res.body.id);
      assert.ok(executed, 'la acción quedó auditada');
      assert.strictEqual((executed!.payload as any).actor, 'vigilia');

      // Cuenta como acción de la noche.
      const vig = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(vig.body.actions_in_night, 1);
    });

    it('un run no supervisable responde 400 con motivo y no persiste acción', async () => {
      const { runId } = makeRunningRun('Vigilia no supervisable', false);
      const res = await vigilAct({ kind: 'nudge', run_id: runId, reason: 'no debería' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /supervisable/);
      const pending = await request('/api/v1/supervisor/actions?status=all');
      assert.ok(!pending.body.some((a: any) => a.run_id === runId), 'ninguna acción quedó persistida');
    });

    it('las destructivas responden 400 (ni con YOLO) y quedan señaladas, no ejecutadas', async () => {
      await putSettings({ yolo: true }); // regla dura: ni con YOLO
      const { runId } = makeRunningRun('Vigilia destructiva');
      const res = await vigilAct({ kind: 'cancel', run_id: runId, reason: 'parece colgado del todo' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /destructiva/);
      const all = await request('/api/v1/supervisor/actions?status=all');
      assert.ok(!all.body.some((a: any) => a.run_id === runId), 'ninguna destructiva quedó persistida');
      // Queda señalada para el digest de la mañana.
      const vig = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(vig.body.running, false);
      await putSettings({ yolo: false });
    });

    it('todas las kinds destructivas del contrato responden 400', async () => {
      const { runId } = makeRunningRun('Vigilia destructivas varias');
      for (const kind of SUPERVISOR_DESTRUCTIVE_ACTION_KINDS) {
        const res = await vigilAct({ kind, run_id: runId, reason: 'x' });
        assert.strictEqual(res.status, 400, `${kind} debe responder 400`);
      }
    });

    it('kind desconocido, reason vacío, params no-objeto y run inexistente: 400/404', async () => {
      const { runId } = makeRunningRun('Vigilia validaciones');
      assert.strictEqual((await vigilAct({ kind: 'delegate', run_id: runId, reason: 'review' })).status, 400);
      assert.strictEqual((await vigilAct({ kind: 'hack', run_id: runId, reason: 'x' })).status, 400);
      assert.strictEqual((await vigilAct({ kind: 'nudge', run_id: runId, reason: '  ' })).status, 400);
      assert.strictEqual((await vigilAct({ kind: 'nudge', run_id: runId, reason: 'x', params: [1] })).status, 400);
      assert.strictEqual((await vigilAct({ kind: 'nudge', run_id: 'run-inexistente', reason: 'x' })).status, 404);
    });

    it('resume con params.name sale exitoso vía /vigilia/actions (los params viajan a la primitiva)', async () => {
      const runId = makeWaitingRun('Vigilia resume');
      // P3: resume es la recuperación de un presupuesto agotado (causa mecánica).
      orchestrator.runRepo.update(runId, {
        failure_reason: 'gru: presupuesto agotado (se restablece a las 3pm). Relánzalo con resumen con otro agente.',
      });
      const at = new Date(Date.now() + 3600_000).toISOString();
      const res = await vigilAct({ kind: 'resume', run_id: runId, reason: 'presupuesto agotado, vuelve en una hora', params: { name: 'gru', at } });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.kind, 'resume');
      assert.strictEqual(res.body.status, 'executed');
      assert.strictEqual(res.body.created_by, 'vigilia');
      assert.strictEqual(res.body.result.agent, 'gru');
      const run = orchestrator.runRepo.get(runId)!;
      assert.strictEqual(run.resume_agent, 'gru');
      assert.ok(run.resume_at, 'scheduleResume quedó programado');
      // Cleanup: el run queda 'running' sin causa ni reanudación y los tests posteriores
      // del despertar asumen que no hay problemas mecánicos detectables.
      orchestrator.runRepo.update(runId, { state: 'running', failure_reason: null, resume_at: null, resume_agent: null });
    });
  });

  // --- tope de noche y backoff (orquestador propio: ventana limpia) --------------------------------

  describe('topes y backoff (manager propio, ventana de noche limpia)', () => {
    let orch2: Orchestrator;
    let hc2: FakeHcClient;
    let eventRepo2: EventRepository;

    before(() => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      eventRepo2 = new EventRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });
      hc2 = new FakeHcClient();
      orch2 = new Orchestrator(ticketRepo, runRepo, settingsRepo, new EventBus(eventRepo2), new DockerClient(), config, undefined, hc2);
      settingsRepo.saveSupervisorSettings({ enabled: true, agent: 'pi', vigilia: { enabled: true, max_actions_per_night: 2 } });
    });
    after(() => {
      orch2.supervisorVigil.stop();
    });

    // P3: la vigilia solo actúa con causa mecánica comprobada: el run nace 'waiting'
    // con un motivo mecánico (por defecto, agente cerrado; o el que se pase).
    const runWithTerminal = (title: string, failureReason?: string): string => {
      const ticket = orch2.ticketRepo.create({
        title,
        repo_url: `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}`,
        agent: 'pi',
      });
      const run = orch2.runRepo.create(ticket.id);
      orch2.runRepo.update(run.id, {
        state: 'waiting',
        failure_reason: failureReason ?? agentExitedReason(0),
        hc_machine: 'm2',
        hc_terminal: 't-x',
      });
      hc2.terminals.push({ machine: 'm2', argv: ['pi'], cwd: '/workspace/repo', address: 't-x', name: 'gru' });
      return run.id;
    };

    it('tope de noche: con max_actions_per_night=2 la tercera acción responde 429', async () => {
      // Un run mecánico por acción: el nudge reactiva el run (waiting→running) y la
      // comprobación P3 exige causa mecánica actual en cada acción.
      const act = (runId: string, reason: string) => orch2.supervisorVigil.vigilAct({ kind: 'nudge', run_id: runId, reason });
      assert.strictEqual((await act(runWithTerminal('Tope de noche 1'), 'primera')).status, 'executed');
      assert.strictEqual((await act(runWithTerminal('Tope de noche 2'), 'segunda')).status, 'executed');
      await assert.rejects(() => act(runWithTerminal('Tope de noche 3'), 'tercera'), (err: unknown) => {
        assert.ok(err instanceof SupervisorActionLimitError);
        assert.match(err.message, /Tope de noche/);
        return true;
      });
    });

    it('backoff: 3 fallos consecutivos del mismo run lo saltan el resto de la noche', async () => {
      // El tope de noche del test anterior (2) ya se consumió: subirlo deja sitio a esta ronda.
      orch2.settingsRepo.saveSupervisorSettings({ vigilia: { max_actions_per_night: 20 } });
      // Run con presupuesto agotado: resume es su recuperación correspondiente (P3).
      const runId = runWithTerminal(
        'Backoff de noche',
        'gru: presupuesto agotado. Relánzalo con resumen con otro agente.'
      );
      // 'resume' sin params.name falla de forma controlada (status failed), como en P1.
      const fail = () => orch2.supervisorVigil.vigilAct({ kind: 'resume', run_id: runId, reason: 'olvidé el nombre' });
      for (let i = 0; i < 3; i++) {
        const res = await fail();
        assert.strictEqual(res.status, 'failed', `fallo ${i} registrado`);
      }
      // El run aparece en skipped_runs con su motivo.
      const skipped = orch2.supervisorVigil.status().skipped_runs;
      assert.ok(skipped.some((s) => s.run_id === runId && /backoff/i.test(s.reason)));
      // Y se salta el resto de la noche: la siguiente acción responde 429 (no se ejecuta).
      await assert.rejects(
        () => orch2.supervisorVigil.vigilAct({ kind: 'resume', run_id: runId, reason: 'no debería', params: { name: 'gru' } }),
        (err: unknown) => {
          assert.ok(err instanceof SupervisorActionLimitError);
          assert.match(err.message, /salta el resto de la noche/);
          return true;
        }
      );
    });

    it('el backoff y las acciones de la noche se cuentan sobre filas persistidas', () => {
      // Todo vive en supervisor_actions (contador persistido, sobrevive reinicios).
      const status = orch2.supervisorVigil.status();
      assert.ok(status.skipped_runs.length >= 1);
      assert.ok(status.actions_in_night >= 1);
    });
  });

  // --- despertar manual ----------------------------------------------------------------------------

  describe('POST /api/v1/supervisor/vigilia/now (despertar manual)', () => {
    it('sin supervisor activado: 400 con error claro', async () => {
      await putSettings({ enabled: false });
      const res = await request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /desactivado/);
      await putSettings({ enabled: true });
    });

    it('sin problemas detectados: despertar inmediato con digest persistido', async () => {
      await putSettings({ enabled: true, agent: 'pi', vigilia: { enabled: false } });
      const res = await request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.trigger, 'manual');
      assert.ok(res.body.started_at && res.body.finished_at);
      assert.ok(res.body.digest.generated_at);
      assert.ok(res.body.digest.notes.some((n: string) => /sin problemas/.test(n)));

      const vig = await request('/api/v1/supervisor/vigilia');
      assert.ok(vig.body.last_run_at, 'el último despertar queda persistido');
      assert.ok(vig.body.digest, 'el digest queda persistido y expuesto en GET /vigilia');
      assert.deepStrictEqual(vig.body.digest.trigger, 'manual');
    });

    it('con un run supervisable parado con causa mecánica: lanza al agente con el brief y entrega el digest al chat', async () => {
      const ticket = orchestrator.ticketRepo.create({
        title: 'Vigilia run parado',
        repo_url: 'https://github.com/acme/vigilia-parado',
        agent: 'pi',
      });
      const run = orchestrator.runRepo.create(ticket.id);
      // P3: 'run_parado' solo con causa mecánica confirmada (antes cualquier waiting salía).
      orchestrator.runRepo.update(run.id, { state: 'waiting', failure_reason: agentExitedReason(0) });

      // La sesión del supervisor (idempotente) y su terminal «a la espera» (fake hc).
      const session = await request('/api/v1/supervisor/session/start', { method: 'POST' });
      assert.strictEqual(session.status, 200);
      const terminal = session.body.terminal as string;
      hc.terminalStates.set(terminal, { status: 'done', turn: 1 });

      const sentBefore = hc.sent.length;
      const res = await request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.issues.length, 1);
      assert.strictEqual(res.body.issues[0].run_id, run.id);
      assert.strictEqual(res.body.issues[0].kind, 'run_parado');

      const sent = hc.sent.slice(sentBefore);
      const brief = sent.find((s) => s.address === terminal && s.text.includes('[Bond — vigilia nocturna]'));
      assert.ok(brief, 'el brief acotado llegó al terminal del supervisor');
      assert.ok(brief!.text.includes(run.id), 'el brief enumera lo detectado');
      const digestSent = sent.find((s) => s.address === terminal && s.text.includes('[Bond — digest de vigilia]'));
      assert.ok(digestSent, 'el digest se envió al chat del supervisor');
    });

    it('el digest incluye las destructivas señaladas (nunca ejecutadas)', async () => {
      const { runId } = makeRunningRun('Vigilia señaladas');
      const flagged = await vigilAct({ kind: 'merge', run_id: runId, reason: 'parece listo para mergear' });
      assert.strictEqual(flagged.status, 400);

      const res = await request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
      assert.strictEqual(res.status, 200);
      const digest = res.body.digest;
      assert.ok(digest.flagged_destructive.some((f: any) => f.kind === 'merge' && f.run_id === runId));
      assert.ok(!digest.executed.some((a: any) => a.run_id === runId), 'la destructiva no se ejecutó');
    });

    it('un despertar en curso responde 409 (manual y automático)', async () => {
      // Un despertar en vuelo: detectIssues se retrasa un poco para solapar las peticiones.
      const mgr = orchestrator.supervisorVigil;
      const original = mgr.detectIssues.bind(mgr);
      mgr.detectIssues = async () => {
        await sleep(150);
        return original();
      };
      try {
        const first = request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
        await sleep(30); // el primer despertar ya está en curso
        const clash = await request('/api/v1/supervisor/vigilia/now', { method: 'POST' });
        assert.strictEqual(clash.status, 409);
        assert.match(clash.body.error, /en curso/);
        const ok = await first;
        assert.strictEqual(ok.status, 200);
        // A nivel de manager, la misma guarda lanza ConflictError.
        const a = mgr.wake('manual');
        await assert.rejects(() => mgr.wake('manual'), (err: unknown) => err instanceof ConflictError);
        await a;
      } finally {
        mgr.detectIssues = original;
      }
    });

    it('los eventos supervisor.vigilia quedan auditados (SSE/histórico)', async () => {
      const wakes = eventRepo.list().filter((e) => e.type === 'supervisor.vigilia');
      assert.ok(wakes.length >= 1, 'cada despertar emite su evento');
      assert.ok(wakes.every((e) => typeof (e.payload as any).trigger === 'string'));
    });
  });

  // --- P3: esperas protegidas (plan 2026-12-18-supervisor-de-la-factoria) --------------------------

  describe('P3 — esperas protegidas: se informan, no se interviene', () => {
    let orch4: Orchestrator;
    let hc4: FakeHcClient;

    before(() => {
      const db = initDatabase(':memory:');
      hc4 = new FakeHcClient();
      orch4 = new Orchestrator(
        new TicketRepository(db),
        new RunRepository(db),
        new SettingsRepository(db),
        new EventBus(new EventRepository(db)),
        new DockerClient(),
        loadConfig({ dbPath: ':memory:', dataDir: tempDir }),
        undefined,
        hc4
      );
      orch4.settingsRepo.saveSupervisorSettings({ enabled: true, agent: 'pi', vigilia: { enabled: false } });
      // El terminal del supervisor «a la espera»: el despertar no se queda esperando.
      hc4.terminalStates.set('t1', { status: 'done', turn: 1 });
    });
    after(() => {
      orch4.supervisorVigil.stop();
    });

    let seq = 0;
    /** Un run en el orquestador propio de este bloque, con el estado pedido. */
    const makeRun = (title: string, updates: Record<string, unknown>): string => {
      const id = `p3-${title.replace(/[^A-Za-z0-9]+/g, '-')}-${seq++}`;
      const ticket = orch4.ticketRepo.create({ id, title, repo_url: `https://github.com/acme/${id}`, agent: 'pi' });
      const run = orch4.runRepo.create(ticket.id);
      orch4.runRepo.update(run.id, updates);
      return run.id;
    };
    type ActBody = { kind: string; run_id: string; reason: string; params?: unknown };
    const act = (body: ActBody) => orch4.supervisorVigil.vigilAct(body);
    const rejectsProtected = (runId: string, body: Omit<ActBody, 'run_id'>, pattern: RegExp) =>
      assert.rejects(() => act({ ...body, run_id: runId }), (err: unknown) => {
        assert.ok(err instanceof ValidationError, `debe ser ValidationError (fue ${String(err)})`);
        assert.match(err.message, pattern);
        return true;
      });

    it('el despertar informa las esperas protegidas (protected_waits) y no las lista como problemas', async () => {
      const humanId = makeRun('p3-human', { state: 'waiting', failure_reason: 'gru necesita a una persona: revisa el plan' });
      const scheduledId = makeRun('p3-scheduled', {
        state: 'waiting',
        resume_at: new Date(Date.now() + 3600_000).toISOString(),
        resume_agent: 'gru',
        // Con señal mecánica simultánea (presupuesto agotado) sigue protegida.
        failure_reason: 'gru: presupuesto agotado. Relánzalo con resumen con otro agente.',
      });
      const unknownId = makeRun('p3-unknown', { state: 'waiting' });
      const mechanicalId = makeRun('p3-mechanical', { state: 'waiting', failure_reason: agentExitedReason(0) });

      const wake = await orch4.supervisorVigil.wake('manual');
      // Solo el run con causa mecánica confirmada sale como problema.
      assert.ok(!wake.issues.some((i) => [humanId, scheduledId, unknownId].includes(i.run_id)), 'las esperas protegidas no son problemas');
      assert.ok(wake.issues.some((i) => i.run_id === mechanicalId && i.kind === 'run_parado'));
      // Y se informan en el digest con su clasificación.
      const prot = wake.digest.protected_waits ?? [];
      assert.ok(prot.some((p) => p.run_id === humanId && p.kind === 'human'));
      assert.ok(prot.some((p) => p.run_id === scheduledId && p.kind === 'scheduled'));
      assert.ok(prot.some((p) => p.run_id === unknownId && p.kind === 'unknown'));
      assert.ok(!prot.some((p) => p.run_id === mechanicalId));
      // El listado del manager coincide.
      const listed = orch4.supervisorVigil.listProtectedWaits();
      assert.ok(listed.some((p) => p.run_id === humanId && p.kind === 'human'));
      assert.ok(listed.some((p) => p.run_id === scheduledId && p.kind === 'scheduled'));
      assert.ok(listed.some((p) => p.run_id === unknownId && p.kind === 'unknown'));
    });

    it('ni el mensaje automático reactiva esperas protegidas: 400, sin cuota ni terminales', async () => {
      const humanId = makeRun('p3-rechazo-human', { state: 'waiting', failure_reason: 'Loop parado: stall. gru necesita a una persona.' });
      const scheduledId = makeRun('p3-rechazo-scheduled', { state: 'waiting', resume_at: new Date(Date.now() + 3600_000).toISOString() });
      const unknownId = makeRun('p3-rechazo-unknown', { state: 'waiting' });
      const sentBefore = hc4.sent.length;
      for (const runId of [humanId, scheduledId, unknownId]) {
        await rejectsProtected(runId, { kind: 'nudge', reason: 'x' }, /no interviene/);
        await rejectsProtected(runId, { kind: 'relaunch', reason: 'x', params: { name: 'gru' } }, /no interviene/);
        await rejectsProtected(runId, { kind: 'resume', reason: 'x', params: { name: 'gru' } }, /no interviene/);
      }
      // Sin cuota consumida (ni una fila) y sin tocar terminales.
      assert.strictEqual(orch4.supervisorVigil.status().actions_in_night, 0);
      assert.deepStrictEqual(orch4.supervisorActions.list({ status: 'all' }), []);
      assert.strictEqual(hc4.sent.length, sentBefore);
    });

    it('si el estado cambia tras el aviso se protege el nuevo estado (comprobación justo antes de ejecutar)', async () => {
      const runId = makeRun('p3-carrera', { state: 'waiting', failure_reason: agentExitedReason(0), hc_machine: 'm9', hc_terminal: 't-c' });
      hc4.terminals.push({ machine: 'm9', argv: ['pi'], cwd: '/workspace/repo', address: 't-c', name: 'gru' });
      const ok = await act({ kind: 'nudge', run_id: runId, reason: 'el agente cerró' });
      assert.strictEqual(ok.status, 'executed');
      // El estado cambió tras el aviso: ahora el run espera a una persona.
      orch4.runRepo.update(runId, { state: 'waiting', failure_reason: 'gru necesita a una persona: decide el enfoque' });
      await rejectsProtected(runId, { kind: 'nudge', reason: 'otra vez' }, /espera de persona/);
      // Solo cuenta la primera acción: la rechazada no consume cuota.
      assert.strictEqual(orch4.supervisorVigil.status().actions_in_night, 1);
    });

    it('cada kind solo con su recuperación correspondiente (vigilia)', async () => {
      const exitedId = makeRun('p3-kinds-exited', { state: 'waiting', failure_reason: agentExitedReason(0) });
      // resume sobre una causa que no es presupuesto: se rechaza.
      await rejectsProtected(
        exitedId,
        { kind: 'resume', reason: 'x', params: { name: 'gru', at: new Date(Date.now() + 3600_000).toISOString() } },
        /presupuesto agotado/
      );
      // relaunch sin agente cerrado ni hallazgo de stuck: se rechaza.
      await rejectsProtected(exitedId, { kind: 'relaunch', reason: 'x', params: { name: 'gru' } }, /agente cerrado|stuck/);
      // Run en actividad normal sin evidencia mecánica actual: se rechaza.
      const normalId = makeRun('p3-kinds-normal', { state: 'running' });
      await rejectsProtected(normalId, { kind: 'nudge', reason: 'x' }, /actividad normal/);
      // Presupuesto agotado → resume es su recuperación: pasa la comprobación y ejecuta.
      const budgetId = makeRun('p3-kinds-budget', {
        state: 'waiting',
        failure_reason: 'gru: presupuesto agotado. Relánzalo con resumen con otro agente.',
      });
      const res = await act({ kind: 'resume', run_id: budgetId, reason: 'programar reanudación', params: { name: 'gru', at: new Date(Date.now() + 3600_000).toISOString() } });
      assert.strictEqual(res.status, 'executed');
    });
  });

  // --- timer del ciclo automático -------------------------------------------------------------------

  describe('timer del ciclo automático', () => {
    it('PUT con vigilia y supervisor activos arma el ciclo (línea de arranque persistida)', async () => {
      orchestrator.settingsRepo.setSetting('supervisor_vigil_armed_at', '');
      await putSettings({ enabled: true, agent: 'pi', vigilia: { enabled: true, interval_minutes: 15 } });
      assert.ok(orchestrator.settingsRepo.getSetting('supervisor_vigil_armed_at'), 'el timer quedó armado');
    });

    it('apagar el supervisor (o la vigilia) limpia el timer y no hay next_run_at', async () => {
      await putSettings({ vigilia: { enabled: false } });
      const off = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(off.body.next_run_at, null);
      // Al desactivar se resetean las marcas del ciclo (armed_at/last_run_at): sin eso,
      // re-activar podría disparar un despertar inmediato con next_run_at vencido.
      assert.strictEqual(orchestrator.settingsRepo.getSetting('supervisor_vigil_armed_at'), '');
      assert.strictEqual(orchestrator.settingsRepo.getSetting('supervisor_vigil_last_run_at'), '');
      // Re-activar arranca el ciclo de cero: el próximo despertar es futuro, no inmediato.
      await putSettings({ vigilia: { enabled: true } });
      const re = await request('/api/v1/supervisor/vigilia');
      assert.ok(re.body.next_run_at);
      assert.ok(Date.parse(re.body.next_run_at) > Date.now() + 60_000, 're-activar no despierta de inmediato');
      assert.strictEqual(re.body.last_run_at, null);
      await putSettings({ enabled: false });
      const killed = await request('/api/v1/supervisor/vigilia');
      assert.strictEqual(killed.body.next_run_at, null);
      await putSettings({ enabled: true });
      // stop() es idempotente: limpiar dos veces no rompe.
      orchestrator.supervisorVigil.stop();
      orchestrator.supervisorVigil.stop();
    });
  });

  // --- relaunch exitoso vía /vigilia/actions (misma mecánica que P1: doble de docker + fake hc) ----

  describe('vigilia: relaunch exitoso vía /vigilia/actions', () => {
    /** Doble de docker (como en relaunch.test): la imagen del run trae pi y claude. */
    class VigilDocker extends DockerClient {
      override async createNetwork() {
        return 'bond-net-vig';
      }
      override async createAndStartContainer(o: ContainerStartOptions) {
        return { containerId: `ctr-${o.runId}`, containerName: `bond-app-${o.runId}`, networkName: 'n' };
      }
      override async waitForHealthy() {
        return true;
      }
      override async listManagedContainers() {
        return [];
      }
      override async listManagedNetworks() {
        return [];
      }
      override async stopAndRemoveContainer() {
        return 1;
      }
      override async removeNetwork() {}
      override async exec(_c: string, command: string[]) {
        if (command[0] === 'cat' && command[1] === '/opt/runner-agents') {
          return { stdout: '# runner\nagent=pi version=1 config_sha256=none credentials=no\nagent=claude version=2 config_sha256=none credentials=no\n', stderr: '', exitCode: 0 };
        }
        if (command[3] === 'bond-handoff') return { stdout: '@@summary\nmitad hecho\n@@branch\nfeat/x\n', stderr: '', exitCode: 0 };
        if (command.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: 1 }; // la rama destino no existe aún (N4)
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      override async injectStdin(_c: string, _command: string[], _input: string) {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
    }

    let orch3: Orchestrator;
    let hc3: FakeHcClient;

    before(() => {
      const db = initDatabase(':memory:');
      const settingsRepo = new SettingsRepository(db);
      settingsRepo.setGitHubCredential('gho_' + 'q'.repeat(36), 'octo'); // startRun la exige (como en relaunch.test)
      settingsRepo.setCredential('pi', JSON.stringify({ providers: { lan: { models: [{ id: 'm', contextWindow: 131072 }] } } }));
      settingsRepo.setCredential('claude', 'claude-oauth-token-value');
      hc3 = new FakeHcClient();
      orch3 = new Orchestrator(
        new TicketRepository(db),
        new RunRepository(db),
        settingsRepo,
        new EventBus(new EventRepository(db)),
        new VigilDocker(),
        loadConfig({ dbPath: ':memory:', dataDir: tempDir, reconcileIntervalMs: 0, runnerLauncher: 'pi' }),
        undefined,
        hc3
      );
    });
    after(() => {
      orch3.supervisorVigil.stop();
    });

    it('relaunch con params.name (y agent) se ejecuta al momento y queda auditado con actor vigilia', async () => {
      const ticket = orch3.ticketRepo.create({
        id: 'tk-vig-relaunch',
        title: 'Vigilia relaunch',
        repo_url: 'https://github.com/o/r.git',
        prompt: 'fix it',
        agent: 'pi',
        model: 'lan/m',
      });
      const run = orch3.createRun(ticket.id);
      await orch3.startRun(run.id);
      const runId = run.id;
      // El hc real nombra al agente del run «gru»; el fake lo nombra «agent».
      const main = hc3.terminals.find((t) => t.address === orch3.runRepo.get(runId)!.hc_terminal)!;
      main.name = 'gru';
      // P3: la vigilia solo actúa con causa mecánica comprobada: el agente terminó.
      hc3.terminalStates.set(main.address, { state: 'exited', exit_code: 0 });

      const res = await orch3.supervisorVigil.vigilAct({
        kind: 'relaunch',
        run_id: runId,
        reason: 'el agente terminó (exit 0): relanzar con handoff',
        params: { name: 'gru', agent: 'claude' },
      });
      assert.strictEqual(res.status, 'executed');
      assert.strictEqual(res.kind, 'relaunch');
      assert.strictEqual(res.created_by, 'vigilia');
      assert.strictEqual(res.result?.agent, 'claude');

      // La mecánica es la de P1: terminal nuevo con el mismo nombre y el run con el agente nuevo.
      const fresh = orch3.runRepo.get(runId)!;
      assert.strictEqual(fresh.agent_override, 'claude');
      assert.strictEqual(hc3.terminals.at(-1)!.name, 'gru');
      assert.ok(hc3.killed.includes(main.address), 'el terminal viejo se terminó desde fuera');
    });

    it('relaunch sin params.name falla de forma controlada (no 500, no se traga el error)', async () => {
      const ticket = orch3.ticketRepo.create({
        id: 'tk-vig-relaunch-2',
        title: 'Vigilia relaunch sin nombre',
        repo_url: 'https://github.com/o/r2.git',
        prompt: 'fix it',
        agent: 'pi',
      });
      const run = orch3.createRun(ticket.id);
      await orch3.startRun(run.id);
      // P3: con causa mecánica comprobada (agente cerrado) la acción llega a la primitiva.
      const main2 = hc3.terminals.find((t) => t.address === orch3.runRepo.get(run.id)!.hc_terminal)!;
      main2.name = 'gru'; // el hc real nombra al agente del run «gru»
      hc3.terminalStates.set(main2.address, { state: 'exited', exit_code: 0 });
      const res = await orch3.supervisorVigil.vigilAct({ kind: 'relaunch', run_id: run.id, reason: 'se colgó' });
      assert.strictEqual(res.status, 'failed');
      assert.match(String(res.result?.error), /name/);
    });
  });
});