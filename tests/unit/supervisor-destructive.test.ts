/**
 * Plan 2026-12-15-ejecucion-supervisor P3 (+ pulido de hallazgos P1):
 * - las destructivas (cancel/deliver/stop-loop) se aceptan SOLO como propuesta
 *   pendiente: ni con YOLO se ejecutan solas; delete/merge/budget responden 400.
 * - aprobar una destructiva es la confirmación humana: ejecuta la primitiva
 *   (cancelRun/deliverRun/stopLoop), audita con actor 'user' y un segundo approve es 409.
 * - pulido P1 nº2: una propuesta bajo YOLO emite UN solo evento 'supervisor.action'.
 * - pulido P1 nº3: el tope de 5 acciones/24h sobrevive a re-instanciar el orquestador
 *   sobre la misma DB (el contador se cuenta sobre filas persistidas).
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
import { SUPERVISOR_ACTION_LIMIT_PER_RUN_24H, SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS, type RunState } from '../../src/types.ts';

describe('supervisor P3 — destructivas con confirmación y pulido P1', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let eventRepo: EventRepository;
  let hc: FakeHcClient;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-p3-destructive-test-'));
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

  const repoUrlFor = (title: string): string =>
    `https://github.com/acme/${title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'run'}`;

  const makeRun = (title: string, state: RunState = 'running'): string => {
    const ticket = orchestrator.ticketRepo.create({ title, repo_url: repoUrlFor(title), agent: 'pi' });
    const run = orchestrator.runRepo.create(ticket.id);
    orchestrator.runRepo.update(run.id, { state, hc_machine: 'm1', hc_terminal: 't-agent' });
    hc.terminals.push({ machine: 'm1', argv: ['pi'], cwd: '/workspace/repo', address: 't-agent', name: 'gru' });
    return run.id;
  };

  const propose = (body: Record<string, unknown>) => request('/api/v1/supervisor/actions', { method: 'POST', body });
  const approve = (id: string) => request(`/api/v1/supervisor/actions/${id}/approve`, { method: 'POST' });

  const actionEvents = (runId: string) =>
    eventRepo.list({ runId }).filter((e) => e.type === 'supervisor.action');
  const payloadOf = (e: { payload: unknown }): Record<string, unknown> => e.payload as Record<string, unknown>;

  it('el contrato P3 expone las tres destructivas ejecutables al aprobar', () => {
    assert.deepStrictEqual([...SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS], ['cancel', 'deliver', 'stop-loop']);
  });

  it('cancel/deliver/stop-loop se aceptan SOLO como propuesta pending (destructive: true)', async () => {
    for (const kind of SUPERVISOR_DESTRUCTIVE_EXECUTABLE_KINDS) {
      const runId = makeRun(`Destructiva ${kind}`);
      const res = await propose({ kind, run_id: runId, reason: 'hace falta' });
      assert.strictEqual(res.status, 201, `${kind} debe aceptarse como propuesta`);
      assert.strictEqual(res.body.status, 'pending');
      assert.strictEqual(res.body.destructive, true);
      assert.strictEqual(res.body.executed_at, null);
      // queda en la cola como cualquier propuesta
      const pending = await request('/api/v1/supervisor/actions?status=pending');
      assert.ok(pending.body.some((a: any) => a.id === res.body.id && a.destructive === true));
    }
  });

  it('con YOLO activo una destructiva NO se ejecuta sola: sigue pending', async () => {
    await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
    try {
      const runId = makeRun('Destructiva yolo');
      const res = await propose({ kind: 'cancel', run_id: runId, reason: 'aunque haya yolo' });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.status, 'pending', 'YOLO nunca ejecuta destructivas');
      assert.strictEqual(orchestrator.runRepo.get(runId)!.state, 'running', 'el run sigue intacto');
      // un único evento: el pending de la propuesta (auditoría intacta)
      const events = actionEvents(runId);
      assert.strictEqual(events.length, 1);
      assert.strictEqual(payloadOf(events[0]).status, 'pending');
    } finally {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
    }
  });

  it('aprobar una cancel ejecuta cancelRun (auditoría actor user) y el segundo approve es 409', async () => {
    const runId = makeRun('Aprobar cancel');
    const res = await propose({ kind: 'cancel', run_id: runId, reason: 'el run no tiene remedio' });
    const ok = await approve(res.body.id);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.status, 'executed');
    assert.strictEqual(ok.body.destructive, true);
    assert.ok(ok.body.executed_at);
    // la primitiva corrió: el run quedó terminado (failed con su motivo)
    const run = orchestrator.runRepo.get(runId)!;
    assert.strictEqual(run.state, 'failed');
    assert.strictEqual(run.failure_reason, 'cancelled');

    const events = actionEvents(runId);
    const decided = events.find((e) => payloadOf(e).action_id === res.body.id && payloadOf(e).status === 'executed');
    assert.ok(decided, 'la ejecución quedó auditada');
    assert.strictEqual(payloadOf(decided!).actor, 'user');

    assert.strictEqual((await approve(res.body.id)).status, 409, '409 si ya decidida, igual que P1');
  });

  it('aprobar una stop-loop ejecuta stopLoop (loop_state stopped)', async () => {
    const runId = makeRun('Aprobar stop-loop');
    orchestrator.runRepo.update(runId, { loop_state: 'running' });
    const res = await propose({ kind: 'stop-loop', run_id: runId, reason: 'el loop se dispersó' });
    const ok = await approve(res.body.id);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.status, 'executed');
    assert.strictEqual(ok.body.result.loop_state, 'stopped');
    assert.strictEqual(orchestrator.runRepo.get(runId)!.loop_state, 'stopped');
  });

  it('aprobar una deliver ejecuta deliverRun (devuelve el estado del run)', async () => {
    const runId = makeRun('Aprobar deliver');
    const res = await propose({ kind: 'deliver', run_id: runId, reason: 'entregar la rama' });
    const ok = await approve(res.body.id);
    assert.strictEqual(ok.status, 200);
    // En esta sandbox el run no tiene contenedor ni sitio: la entrega termina en estado
    // terminal controlado (blocked/failed), nunca un 500 — la primitiva se ejecutó.
    assert.ok(ok.body.status === 'executed' || ok.body.status === 'failed', 'la primitiva corrió');
    if (ok.body.status === 'executed') {
      assert.ok(['blocked', 'failed', 'pr_ready', 'verifying', 'running'].includes(ok.body.result.state));
    }
  });

  it('rechazar una destructiva funciona como en P1 (rejected, actor user)', async () => {
    const runId = makeRun('Rechazar cancel');
    const res = await propose({ kind: 'cancel', run_id: runId, reason: 'no hace falta' });
    const no = await request(`/api/v1/supervisor/actions/${res.body.id}/reject`, { method: 'POST', body: { reason: 'mejor no' } });
    assert.strictEqual(no.status, 200);
    assert.strictEqual(no.body.status, 'rejected');
    assert.strictEqual(orchestrator.runRepo.get(runId)!.state, 'running', 'rechazar no ejecuta nada');
  });

  // --- pulido P1 nº4: un evento por propuesta bajo YOLO ----------------------------------------

  it('pulido P1 nº4: con YOLO una mecánica emite UN solo evento supervisor.action', async () => {
    await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: true } });
    try {
      const runId = makeRun('Yolo dedupe');
      const res = await propose({ kind: 'nudge', run_id: runId, reason: 'modo yolo', params: { message: 'dale' } });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.status, 'executed');
      const events = actionEvents(runId);
      assert.strictEqual(events.length, 1, 'una propuesta = un evento (antes: pending + executed)');
      assert.strictEqual(payloadOf(events[0]).status, 'executed');
      assert.strictEqual(payloadOf(events[0]).actor, 'supervisor');
    } finally {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body: { yolo: false } });
    }
  });

  it('sin YOLO la mecánica sigue emitiendo su evento pending (una sola vez)', async () => {
    const runId = makeRun('Estándar dedupe');
    const res = await propose({ kind: 'nudge', run_id: runId, reason: 'modo estándar' });
    const events = actionEvents(runId);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(payloadOf(events[0]).status, 'pending');
    assert.strictEqual(payloadOf(events[0]).actor, 'supervisor');
    assert.ok(res.body.id);
  });

  // --- pulido P1 nº3: el tope 5/24h sobrevive a re-instanciar el orquestador --------------------

  it('pulido P1 nº3: el tope 5/24h persiste tras re-instanciar el orquestador sobre la misma DB', async () => {
    const dbPath = path.join(tempDir, 'tope-persistente.sqlite');
    const config = loadConfig({ dbPath, dataDir: tempDir, authToken: orchestrator.config.authToken });
    const buildServer = async (): Promise<{ orch: Orchestrator; srv: Server }> => {
      const db = initDatabase(dbPath);
      const eventBus = new EventBus(new EventRepository(db));
      const orch = new Orchestrator(
        new TicketRepository(db),
        new RunRepository(db),
        new SettingsRepository(db),
        eventBus,
        new DockerClient(),
        config,
        undefined,
        new FakeHcClient()
      );
      const srv = createServer(orch);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      return { orch, srv };
    };

    const first = await buildServer();
    const post = async (orch: Orchestrator, srv: Server, body: Record<string, unknown>) => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      return new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = http.request(
          new URL('/api/v1/supervisor/actions', `http://127.0.0.1:${p}`),
          { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orch.config.authToken}`, Host: `127.0.0.1:${p}` } },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c.toString()));
            res.on('end', () => resolve({ status: res.statusCode || 500, body: JSON.parse(raw || 'null') }));
          }
        );
        req.on('error', reject);
        req.write(JSON.stringify(body));
        req.end();
      });
    };

    const ticket = first.orch.ticketRepo.create({ title: 'Tope persistente', repo_url: repoUrlFor('Tope persistente'), agent: 'pi' });
    const run = first.orch.runRepo.create(ticket.id);
    first.orch.runRepo.update(run.id, { state: 'running' });
    for (let i = 0; i < SUPERVISOR_ACTION_LIMIT_PER_RUN_24H; i++) {
      const ok = await post(first.orch, first.srv, { kind: 'nudge', run_id: run.id, reason: `tope ${i}` });
      assert.strictEqual(ok.status, 201);
    }
    assert.strictEqual((await post(first.orch, first.srv, { kind: 'nudge', run_id: run.id, reason: 'sobra' })).status, 429);
    await new Promise<void>((resolve) => first.srv.close(() => resolve()));

    // Mismo fichero de DB, orquestador nuevo: el contador sigue persistido.
    const second = await buildServer();
    try {
      const over = await post(second.orch, second.srv, { kind: 'nudge', run_id: run.id, reason: 'tras reiniciar' });
      assert.strictEqual(over.status, 429, 'el tope sobrevive a re-instanciar el repo/orquestador');
      assert.match(over.body.error, /tope|Tope/);
    } finally {
      await new Promise<void>((resolve) => second.srv.close(() => resolve()));
    }
  });
});