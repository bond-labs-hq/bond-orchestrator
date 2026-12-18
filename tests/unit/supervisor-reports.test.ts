/**
 * Plan 2026-12-15-ejecucion-supervisor P3: los informes del supervisor como artefacto.
 * POST /api/v1/supervisor/reports (201 + fichero .md + índice + evento 'supervisor.report'),
 * GET la lista (máx 50, más recientes primero), GET /reports/<id> con el body, 400 por
 * title/body vacíos o fuera de tamaño y 404 por id inexistente.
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
import { SUPERVISOR_REPORT_BODY_MAX_BYTES, SUPERVISOR_REPORT_LIST_MAX } from '../../src/core/supervisor-reports.ts';

describe('supervisor P3 — informes como artefacto', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;
  let eventRepo: EventRepository;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-supervisor-p3-reports-test-'));
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });

    const hc = new FakeHcClient();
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
    options: { method?: string; body?: unknown; rawBody?: string } = {}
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
      if (options.rawBody !== undefined) req.write(options.rawBody);
      else if (options.body !== undefined) req.write(JSON.stringify(options.body));
      req.end();
    });
  };

  const reportsDir = (): string => path.join(tempDir, 'supervisor', 'reports');

  it('POST crea el informe: 201 { id, title, scope, created_at }, .md en disco, índice y evento', async () => {
    const res = await request('/api/v1/supervisor/reports', {
      method: 'POST',
      body: { title: 'Informe de la mañana', body: '# Status\n\nTodo verde.\n', scope: 'todos' },
    });
    assert.strictEqual(res.status, 201);
    assert.ok(res.body.id);
    assert.strictEqual(res.body.title, 'Informe de la mañana');
    assert.strictEqual(res.body.scope, 'todos');
    assert.ok(res.body.created_at);
    assert.strictEqual(res.body.body, undefined, 'la lista/creación no devuelve el body');

    // El fichero .md existe en <dataDir>/supervisor/reports/ con el body tal cual.
    const filePath = path.join(reportsDir(), `${res.body.id}.md`);
    assert.ok(fs.existsSync(filePath), 'el .md se persistió en <dataDir>/supervisor/reports/');
    assert.strictEqual(fs.readFileSync(filePath, 'utf8'), '# Status\n\nTodo verde.\n');
    // 0600 explícito (como el resto de ficheros sensibles del supervisor).
    assert.strictEqual(fs.statSync(filePath).mode & 0o777, 0o600);

    const events = eventRepo.list().filter((e) => e.type === 'supervisor.report');
    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(events[0].payload, {
      report_id: res.body.id,
      title: 'Informe de la mañana',
      scope: 'todos',
    });
  });

  it('GET /reports lista (más recientes primero) y GET /reports/<id> devuelve el body', async () => {
    const first = await request('/api/v1/supervisor/reports', {
      method: 'POST',
      body: { title: 'Primero', body: 'body uno' },
    });
    const second = await request('/api/v1/supervisor/reports', {
      method: 'POST',
      body: { title: 'Segundo', body: 'body dos', scope: 'acme/repo' },
    });
    const list = await request('/api/v1/supervisor/reports');
    assert.strictEqual(list.status, 200);
    assert.ok(Array.isArray(list.body));
    const ids = list.body.map((r: any) => r.id);
    assert.ok(ids.indexOf(second.body.id) < ids.indexOf(first.body.id), 'más recientes primero');
    assert.ok(list.body.every((r: any) => r.id && r.title && 'scope' in r && r.created_at));

    const detail = await request(`/api/v1/supervisor/reports/${second.body.id}`);
    assert.strictEqual(detail.status, 200);
    assert.strictEqual(detail.body.id, second.body.id);
    assert.strictEqual(detail.body.title, 'Segundo');
    assert.strictEqual(detail.body.scope, 'acme/repo');
    assert.strictEqual(detail.body.body, 'body dos');
    assert.ok(detail.body.created_at);
  });

  it('la lista se acota a los 50 más recientes', async () => {
    for (let i = 0; i < SUPERVISOR_REPORT_LIST_MAX + 3; i++) {
      const res = await request('/api/v1/supervisor/reports', {
        method: 'POST',
        body: { title: `Lote ${i}`, body: `cuerpo ${i}` },
      });
      assert.strictEqual(res.status, 201);
    }
    const list = await request('/api/v1/supervisor/reports');
    assert.strictEqual(list.body.length, SUPERVISOR_REPORT_LIST_MAX);
  });

  it('title/body vacíos o fuera de tamaño: 400; scope no string: 400', async () => {
    assert.strictEqual((await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: '', body: 'x' } })).status, 400);
    assert.strictEqual((await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 't', body: '   ' } })).status, 400);
    assert.strictEqual((await request('/api/v1/supervisor/reports', { method: 'POST', body: { body: 'x' } })).status, 400);
    const longTitle = 'x'.repeat(201);
    assert.strictEqual((await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: longTitle, body: 'x' } })).status, 400);
    const bigBody = 'y'.repeat(SUPERVISOR_REPORT_BODY_MAX_BYTES + 1);
    const big = await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 't', body: bigBody } });
    assert.strictEqual(big.status, 400);
    assert.strictEqual((await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 't', body: 'x', scope: 42 } })).status, 400);
  });

  it('scope fuera de tamaño (>200 chars): 400', async () => {
    const longScope = 's'.repeat(201);
    const res = await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 't', body: 'x', scope: longScope } });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /scope/i);
    // Justo en el tope (200) sí se acepta.
    const ok = await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 't', body: 'x', scope: 's'.repeat(200) } });
    assert.strictEqual(ok.status, 201);
  });

  it('el body exactamente en el tope (200KB) se acepta', async () => {
    const body = 'z'.repeat(SUPERVISOR_REPORT_BODY_MAX_BYTES);
    const res = await request('/api/v1/supervisor/reports', { method: 'POST', body: { title: 'en el tope', body } });
    assert.strictEqual(res.status, 201);
    const detail = await request(`/api/v1/supervisor/reports/${res.body.id}`);
    assert.strictEqual(detail.body.body.length, SUPERVISOR_REPORT_BODY_MAX_BYTES);
  });

  it('GET /reports/<id> inexistente: 404', async () => {
    const res = await request('/api/v1/supervisor/reports/no-existe');
    assert.strictEqual(res.status, 404);
    assert.match(res.body.error, /no-existe|not found|no existe/i);
  });
});