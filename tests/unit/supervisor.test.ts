/**
 * Plan 2026-12-15-ejecucion-supervisor P0: la supervisión de solo lectura del supervisor.
 * Ajustes (settingsRepo + API), sesión hc persistente en el host (SupervisorManager con
 * FakeHcClient, nunca el hc real) y el status agregado del informe-resumen.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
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
import { supervisorAgentArgv, SUPERVISOR_TERMINAL_NAME, SupervisorManager } from '../../src/core/supervisor.ts';
import { SUPERVISOR_FIRST_MESSAGE } from '../../src/core/supervisor-skill.ts';

describe('supervisor P0 — ajustes, sesión y status (solo lectura)', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let hc: FakeHcClient;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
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

  // --- settingsRepo: el patrón de getLoopDefaults/saveLoopDefaults -----------------------

  describe('settingsRepo.getSupervisorSettings/saveSupervisorSettings', () => {
    let repo: SettingsRepository;
    beforeEach(() => {
      repo = new SettingsRepository(initDatabase(':memory:'));
    });

    it('por defecto: apagado, sin agente ni modelo, yolo desactivado', () => {
      assert.deepStrictEqual(repo.getSupervisorSettings(), { enabled: false, agent: null, model: null, yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });

    it('guarda un body parcial y devuelve los ajustes guardados', () => {
      const saved = repo.saveSupervisorSettings({ agent: 'pi', model: 'anthropic/claude-x' });
      assert.deepStrictEqual(saved, { enabled: false, agent: 'pi', model: 'anthropic/claude-x', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
      const on = repo.saveSupervisorSettings({ enabled: true });
      assert.deepStrictEqual(on, { enabled: true, agent: 'pi', model: 'anthropic/claude-x', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
      // P1: yolo se activa y desactiva por PUT explícito.
      const yolo = repo.saveSupervisorSettings({ yolo: true });
      assert.strictEqual(yolo.yolo, true);
      assert.strictEqual(repo.saveSupervisorSettings({ yolo: false }).yolo, false);
    });

    it('agent null limpia el agente; model null limpia el modelo', () => {
      repo.saveSupervisorSettings({ agent: 'claude', model: 'm' });
      assert.deepStrictEqual(repo.saveSupervisorSettings({ agent: null }), { enabled: false, agent: null, model: 'm', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
      assert.deepStrictEqual(repo.saveSupervisorSettings({ model: null }), { enabled: false, agent: null, model: null, yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });

    it('rechaza un agente inválido, un enabled no booleano, un model vacío y un yolo no booleano', () => {
      assert.throws(() => repo.saveSupervisorSettings({ agent: 'desconocido' }), /agent/);
      assert.throws(() => repo.saveSupervisorSettings({ enabled: 'yes' }), /enabled/);
      assert.throws(() => repo.saveSupervisorSettings({ model: '  ' }), /model/);
      assert.throws(() => repo.saveSupervisorSettings({ yolo: 'yes' }), /yolo/);
      // nada se guardó a medias
      assert.deepStrictEqual(repo.getSupervisorSettings(), { enabled: false, agent: null, model: null, yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });
  });

  // --- supervisorAgentArgv: el argv por agente -------------------------------------------

  it('el argv del supervisor respeta el modelo solo en pi (patrón agentCommandFor)', () => {
    assert.deepStrictEqual(supervisorAgentArgv('pi', null), ['pi']);
    assert.deepStrictEqual(supervisorAgentArgv('pi', 'p/m'), ['pi', '--model', 'p/m']);
    assert.deepStrictEqual(supervisorAgentArgv('claude', 'm'), ['claude']);
    assert.deepStrictEqual(supervisorAgentArgv('codex', 'm'), ['codex']);
    // agy y copilot esperan el primer mensaje tras -i (un -i pelado los hace salir)
    assert.deepStrictEqual(supervisorAgentArgv('agy', null), ['agy', '-i', SUPERVISOR_FIRST_MESSAGE]);
    assert.deepStrictEqual(supervisorAgentArgv('copilot', null), ['copilot', '-i', SUPERVISOR_FIRST_MESSAGE]);
  });

  // --- API de ajustes ---------------------------------------------------------------------

  describe('GET/PUT /api/v1/supervisor/settings', () => {
    it('GET devuelve los defaults del contrato (P1: con yolo false)', async () => {
      const res = await request('/api/v1/supervisor/settings');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { enabled: false, agent: null, model: null, yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });

    it('PUT guarda un body parcial y devuelve los ajustes guardados', async () => {
      const res = await request('/api/v1/supervisor/settings', {
        method: 'PUT',
        body: { enabled: true, agent: 'claude', model: 'opus' },
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body, { enabled: true, agent: 'claude', model: 'opus', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
      const got = await request('/api/v1/supervisor/settings');
      assert.deepStrictEqual(got.body, { enabled: true, agent: 'claude', model: 'opus', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });

    it('PUT con un agente inválido responde 400 { error } y no cambia nada', async () => {
      const res = await request('/api/v1/supervisor/settings', { method: 'PUT', body: { agent: 'gpt5' } });
      assert.strictEqual(res.status, 400);
      assert.ok(res.body.error);
      const got = await request('/api/v1/supervisor/settings');
      assert.deepStrictEqual(got.body, { enabled: true, agent: 'claude', model: 'opus', yolo: false, vigilia: { enabled: false, interval_minutes: 60, max_actions_per_night: 10 } });
    });
  });

  // --- sesión persistente en el host ------------------------------------------------------

  describe('GET /session y POST /session/start', () => {
    const enable = async (body: Record<string, unknown>) => {
      await request('/api/v1/supervisor/settings', { method: 'PUT', body });
    };

    it('sin agente configurado: 400 con error claro', async () => {
      await enable({ enabled: true, agent: null });
      const res = await request('/api/v1/supervisor/session/start', { method: 'POST' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /agente/);
    });

    it('con el supervisor desactivado: 400 con error claro', async () => {
      await enable({ enabled: false, agent: 'pi' });
      const res = await request('/api/v1/supervisor/session/start', { method: 'POST' });
      assert.strictEqual(res.status, 400);
      assert.match(res.body.error, /desactivado/);
    });

    it("arranca la sesión hc 'supervisor' en el host con el agente y el modelo", async () => {
      await enable({ enabled: true, agent: 'pi', model: 'anthropic/claude-x' });
      const res = await request('/api/v1/supervisor/session/start', { method: 'POST' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, 'running');
      assert.strictEqual(res.body.terminal, 't1');
      assert.ok(res.body.startedAt);
      assert.strictEqual(res.body.error, null);

      // un terminal hc local (sin máquina de run) llamado 'supervisor', con el argv correcto
      const terms = await hc.listTerminals();
      assert.strictEqual(terms.length, 1);
      assert.strictEqual(terms[0].name, SUPERVISOR_TERMINAL_NAME);
      const created = hc.terminals[0];
      assert.strictEqual(created.machine, null); // en el HOST, no en un contenedor de run
      assert.deepStrictEqual(created.argv, ['pi', '--model', 'anthropic/claude-x']);
      assert.strictEqual(created.cwd, path.join(tempDir, 'supervisor'));

      // el skill (AGENTS.md) quedó empaquetado en el directorio de trabajo
      const skillPath = path.join(tempDir, 'supervisor', 'AGENTS.md');
      const skill = fs.readFileSync(skillPath, 'utf8');
      assert.match(skill, /supervisor/i);
      // El skill se escribe con modo 0600 explícito (mismo usuario, nadie más lee).
      assert.strictEqual(fs.statSync(skillPath).mode & 0o777, 0o600);
      // la API y la ruta del token aparecen; el token nunca va en el fichero
      assert.ok(skill.includes(path.join(tempDir, 'token')));
      assert.ok(!skill.includes(orchestrator.config.authToken));
    });

    it('es idempotente: un segundo start reanuda el mismo terminal', async () => {
      const before = hc.terminals.length;
      const res = await request('/api/v1/supervisor/session/start', { method: 'POST' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, 'running');
      assert.strictEqual(res.body.terminal, 't1');
      assert.strictEqual(hc.terminals.length, before); // no se creó otro

      const session = await request('/api/v1/supervisor/session');
      assert.strictEqual(session.status, 200);
      assert.strictEqual(session.body.status, 'running');
      assert.strictEqual(session.body.terminal, 't1');
    });

    it('GET /session: parado cuando el terminal ya no está vivo', async () => {
      hc.terminals[0].state = 'finished';
      const session = await request('/api/v1/supervisor/session');
      assert.strictEqual(session.status, 200);
      assert.strictEqual(session.body.status, 'stopped');
      assert.strictEqual(session.body.terminal, null);
      hc.terminals[0].state = 'live';
    });

    it('un fallo de hc queda como estado error (no rompe la API)', async () => {
      await hc.killTerminal('t1'); // el terminal ya no existe
      const original = hc.startTerminal.bind(hc);
      hc.startTerminal = async () => {
        throw new Error('hc caído a propósito');
      };
      try {
        const res = await request('/api/v1/supervisor/session/start', { method: 'POST' });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.status, 'error');
        assert.match(res.body.error, /hc caído/);
        const session = await request('/api/v1/supervisor/session');
        assert.strictEqual(session.body.status, 'error');
        assert.match(session.body.error, /hc caído/);
      } finally {
        hc.startTerminal = original;
      }
    });
  });

  // --- ronda de corrección de la revisión P0 ----------------------------------------------

  describe('ronda de revisión P0: carrera, reinicio y persistencia', () => {
    let settingsRepo: SettingsRepository;
    let mgrDir: string;

    beforeEach(() => {
      settingsRepo = new SettingsRepository(initDatabase(':memory:'));
      settingsRepo.saveSupervisorSettings({ enabled: true, agent: 'pi' });
      mgrDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-mgr-'));
    });
    afterEach(() => {
      try {
        fs.rmSync(mgrDir, { recursive: true, force: true });
      } catch {
        // ignorar
      }
    });

    const manager = (hcClient: FakeHcClient) =>
      new SupervisorManager({ settingsRepo, hcClient, dataDir: mgrDir, apiBase: 'http://127.0.0.1:1' });

    it('dos start concurrentes crean un solo terminal (el segundo ve «starting»)', async () => {
      const hc = new FakeHcClient();
      const mgr = manager(hc);
      // Llamadas síncronas consecutivas: la primera deja el flag 'starting' antes de su
      // primer await; la segunda debe devolver el estado en vuelo, no crear otro terminal.
      const [a, b] = await Promise.all([mgr.start(), mgr.start()]);
      assert.strictEqual(a.status, 'running');
      assert.strictEqual(b.status, 'starting');
      assert.strictEqual(b.terminal, null);
      assert.strictEqual(hc.terminals.length, 1);
      // Al terminar, el flag se libera: un start posterior reanuda el mismo terminal.
      const c = await mgr.start();
      assert.strictEqual(c.status, 'running');
      assert.strictEqual(c.terminal, a.terminal);
      assert.strictEqual(hc.terminals.length, 1);
    });

    it('tras reiniciar el orquestador: un manager nuevo re-encontrar el terminal vivo y conserva lo persistido', async () => {
      const hc1 = new FakeHcClient();
      const started = await manager(hc1).start();
      assert.strictEqual(started.status, 'running');
      assert.ok(started.startedAt);

      // Reinicio del orquestador: misma DB y mismo dataDir, hc nuevo, pero el terminal del
      // host sigue vivo con el nombre estable.
      const hc2 = new FakeHcClient();
      hc2.terminals.push({ machine: null, argv: ['pi'], cwd: path.join(mgrDir, 'supervisor'), address: 't-host-1', name: SUPERVISOR_TERMINAL_NAME });
      const mgr2 = manager(hc2);

      const state = await mgr2.sessionState();
      assert.strictEqual(state.status, 'running');
      assert.strictEqual(state.terminal, 't-host-1');
      assert.strictEqual(state.startedAt, started.startedAt); // conserva el persistido

      const resumed = await mgr2.start();
      assert.strictEqual(resumed.status, 'running');
      assert.strictEqual(resumed.terminal, 't-host-1');
      assert.strictEqual(hc2.terminals.length, 1); // reanudar no crea otro
    });

    it('un start fallido persiste el error y sobrevive al reinicio (sin startedAt viejo)', async () => {
      const hc = new FakeHcClient();
      hc.startTerminal = async () => {
        throw new Error('hc caído');
      };
      const failed = await manager(hc).start();
      assert.strictEqual(failed.status, 'error');
      assert.match(failed.error!, /hc caído/);
      assert.strictEqual(failed.startedAt, null); // nunca reportar un startedAt de otra corrida

      const mgr2 = manager(new FakeHcClient()); // tras el reinicio: sin terminal vivo
      const state = await mgr2.sessionState();
      assert.strictEqual(state.status, 'error');
      assert.match(state.error!, /hc caído/);
    });

    it('con el terminal muerto, sessionState conserva el startedAt persistido', async () => {
      const hc = new FakeHcClient();
      const started = await manager(hc).start();
      hc.terminals[0].state = 'finished'; // el terminal del host murió
      const state = await manager(hc).sessionState();
      assert.strictEqual(state.status, 'stopped');
      assert.strictEqual(state.terminal, null);
      assert.strictEqual(state.startedAt, started.startedAt); // no se pierde supervisor_started_at
    });
  });

  // --- status agregado --------------------------------------------------------------------

  describe('GET /api/v1/supervisor/status', () => {
    it('resume runs en marcha, tickets supervisables, stuck y equipos', async () => {
      // Un ticket simple, no supervisable, con su run en marcha.
      const single = orchestrator.ticketRepo.create({
        title: 'Ticket simple',
        repo_url: 'https://github.com/acme/single',
        agent: 'pi',
        supervisable: false,
      });
      const runSingle = orchestrator.runRepo.create(single.id);
      orchestrator.runRepo.update(runSingle.id, { state: 'running' });

      // Un ticket hub supervisable (default true) con un repo entregado.
      const hub = orchestrator.ticketRepo.create({
        title: 'Ticket hub',
        hub_url: 'https://github.com/acme/hub',
        agent: 'pi',
      });
      assert.strictEqual(hub.supervisable, true); // el flag nace marcado
      const runHub = orchestrator.runRepo.create(hub.id);
      orchestrator.runRepo.update(runHub.id, {
        state: 'waiting',
        repo_states: {
          uno: { url: 'https://github.com/acme/uno', base: 'main', branch: 't/uno', status: 'pushed' },
        },
      });

      const res = await request('/api/v1/supervisor/status');
      assert.strictEqual(res.status, 200);

      const byId = Object.fromEntries(res.body.runs.map((r: any) => [r.id, r]));
      assert.strictEqual(byId[runSingle.id].ticket_id, single.id);
      assert.strictEqual(byId[runSingle.id].state, 'running');
      assert.strictEqual(byId[runSingle.id].agent, 'pi');
      assert.strictEqual(byId[runSingle.id].supervisable, false);
      assert.strictEqual(byId[runHub.id].agent, 'pi');
      assert.strictEqual(byId[runHub.id].supervisable, true);
      // P3 (plan 2026-12-18-supervisor-de-la-factoria): cada run trae su attention
      // (contrato aditivo con bond-app): actividad normal vs espera sin causa confirmada.
      assert.strictEqual(byId[runSingle.id].attention.kind, 'none');
      assert.match(byId[runSingle.id].attention.reason, /actividad normal/);
      assert.strictEqual(byId[runHub.id].attention.kind, 'unknown');
      assert.match(byId[runHub.id].attention.reason, /no se interviene/);

      const tickets = Object.fromEntries(res.body.tickets.map((t: any) => [t.id, t]));
      assert.strictEqual(tickets[single.id].supervisable, false);
      assert.strictEqual(tickets[hub.id].supervisable, true);

      // Sin hallazgos de stuck asentados y sin loops iniciados: vacíos.
      assert.deepStrictEqual(res.body.stuck, []);
      const team = res.body.teams.find((t: any) => t.run_id === runHub.id);
      assert.ok(team, 'el run hub aparece en el resumen de equipos');
      assert.strictEqual(team.hub_url, 'https://github.com/acme/hub');
      assert.strictEqual(team.repos.length, 1);
      assert.strictEqual(team.repos[0].status, 'pushed');
    });

    it('los runs finished no cuentan como «en marcha»', async () => {
      const t = orchestrator.ticketRepo.create({
        title: 'Ya entregado',
        repo_url: 'https://github.com/acme/done',
        agent: 'pi',
      });
      const run = orchestrator.runRepo.create(t.id);
      orchestrator.runRepo.update(run.id, { state: 'finished' });
      const res = await request('/api/v1/supervisor/status');
      assert.strictEqual(res.status, 200);
      const runIds = res.body.runs.map((r: any) => r.id);
      assert.ok(!runIds.includes(run.id), 'el run finished no aparece como en marcha');
      const ticketIds = res.body.tickets.map((x: any) => x.id);
      assert.ok(!ticketIds.includes(t.id), 'su ticket no cuenta como activo por un run finished');
      orchestrator.runRepo.update(run.id, { state: 'running' }); // no contaminar otros tests
    });

    it('el resume trae las cuatro secciones del contrato', async () => {
      const res = await request('/api/v1/supervisor/status');
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.runs));
      assert.ok(Array.isArray(res.body.tickets));
      assert.ok(Array.isArray(res.body.stuck));
      assert.ok(Array.isArray(res.body.teams));
    });
  });
});