import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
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

class MockDockerClient extends DockerClient {
  public stoppedContainers: string[] = [];

  override async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    this.stoppedContainers.push(containerName);
    return 15;
  }
}

describe('HTTP REST API & SSE', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let orchestrator: Orchestrator;

  before(async () => {
    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    const mockDocker = new MockDockerClient();
    const config = loadConfig({ dbPath: ':memory:' });

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      mockDocker,
      config
    );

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
  });

  const request = async (
    path: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: any; rawBody: string }> => {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const req = http.request(
        url,
        {
          method: options.method || 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(options.headers || {}),
          },
        },
        (res) => {
          let rawBody = '';
          res.on('data', (c) => (rawBody += c.toString()));
          res.on('end', () => {
            let body: any = null;
            try {
              body = JSON.parse(rawBody);
            } catch {
              body = rawBody;
            }
            resolve({ status: res.statusCode || 500, body, rawBody });
          });
        }
      );
      req.on('error', reject);
      if (options.body) {
        req.write(JSON.stringify(options.body));
      }
      req.end();
    });
  };

  it('responds to GET /health', async () => {
    const res = await request('/health');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.status, 'ok');
  });

  it('manages ticket lifecycle via API', async () => {
    const createRes = await request('/api/v1/tickets', {
      method: 'POST',
      body: {
        title: 'API Ticket',
        repo_url: 'https://github.com/org/repo.git',
        budget_usd: 1.5,
      },
    });
    assert.strictEqual(createRes.status, 201);
    assert.strictEqual(createRes.body.title, 'API Ticket');
    const ticketId = createRes.body.id;

    const listRes = await request('/api/v1/tickets');
    assert.strictEqual(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body));
    assert.ok(listRes.body.some((t: any) => t.id === ticketId));

    const getRes = await request(`/api/v1/tickets/${ticketId}`);
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.id, ticketId);
  });

  it('creates runs and executes valid state transitions', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Run test',
      repo_url: 'https://github.com/org/repo.git',
    });

    const createRunRes = await request('/api/v1/runs', {
      method: 'POST',
      body: { ticket_id: ticket.id },
    });
    assert.strictEqual(createRunRes.status, 201);
    const runId = createRunRes.body.id;
    assert.strictEqual(createRunRes.body.state, 'ready');

    // Valid transition ready -> queued
    const trans1 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'queued' },
    });
    assert.strictEqual(trans1.status, 200);
    assert.strictEqual(trans1.body.state, 'queued');

    // Valid transition queued -> running
    const trans2 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'running' },
    });
    assert.strictEqual(trans2.status, 200);
    assert.strictEqual(trans2.body.state, 'running');

    // Valid transition running -> verifying
    const trans3 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'verifying' },
    });
    assert.strictEqual(trans3.status, 200);
    assert.strictEqual(trans3.body.state, 'verifying');

    // Valid transition verifying -> pr_ready
    const trans4 = await request(`/api/v1/runs/${runId}/transition`, {
      method: 'POST',
      body: { state: 'pr_ready' },
    });
    assert.strictEqual(trans4.status, 200);
    assert.strictEqual(trans4.body.state, 'pr_ready');
  });

  it('rejects invalid state transitions with 400 Bad Request (Criterion 2 negative)', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Negative transition test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);

    // Invalid: ready -> pr_ready
    const res = await request(`/api/v1/runs/${run.id}/transition`, {
      method: 'POST',
      body: { state: 'pr_ready' },
    });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error.includes("Invalid state transition from 'ready' to 'pr_ready'"));
    assert.strictEqual(res.body.from, 'ready');
    assert.strictEqual(res.body.to, 'pr_ready');

    // Run remains in 'ready'
    const fetched = orchestrator.runRepo.get(run.id)!;
    assert.strictEqual(fetched.state, 'ready');
  });

  it('cancels an active run via POST /api/v1/runs/:id/cancel', async () => {
    const ticket = orchestrator.ticketRepo.create({
      title: 'Cancel test',
      repo_url: 'https://github.com/org/repo.git',
    });
    const run = orchestrator.createRun(ticket.id);
    orchestrator.transitionRun(run.id, 'queued');
    orchestrator.transitionRun(run.id, 'running');

    const res = await request(`/api/v1/runs/${run.id}/cancel`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.run.state, 'failed');
    assert.strictEqual(res.body.run.failure_reason, 'cancelled');
    assert.ok(typeof res.body.durationMs === 'number');
  });

  it('manages settings and agent credentials via API (D7)', async () => {
    const listBefore = await request('/api/v1/settings/credentials');
    assert.strictEqual(listBefore.status, 200);
    const piBefore = listBefore.body.find((a: any) => a.agent === 'pi');
    assert.strictEqual(piBefore.configured, false);

    const putRes = await request('/api/v1/settings/credentials/pi', {
      method: 'PUT',
      body: {
        provider: 'llamaswap',
        config_json: JSON.stringify({ key: 'secret-xyz' }),
      },
    });
    assert.strictEqual(putRes.status, 200);

    const getRes = await request('/api/v1/settings/credentials/pi');
    assert.strictEqual(getRes.status, 200);
    assert.strictEqual(getRes.body.agent, 'pi');
    assert.strictEqual(getRes.body.provider, 'llamaswap');

    const listAfter = await request('/api/v1/settings/credentials');
    const piAfter = listAfter.body.find((a: any) => a.agent === 'pi');
    assert.strictEqual(piAfter.configured, true);
    assert.strictEqual(piAfter.provider, 'llamaswap');
  });

  it('streams SSE events over GET /api/v1/events', async () => {
    const eventPromise = new Promise<string>((resolve) => {
      const req = http.get(`${baseUrl}/api/v1/events`, (res) => {
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.headers['content-type'], 'text/event-stream');
        res.on('data', (chunk) => {
          const text = chunk.toString();
          if (text.includes('run.cost_updated')) {
            resolve(text);
            req.destroy();
          }
        });
      });
    });

    // Wait 50ms for SSE connection
    await new Promise((r) => setTimeout(r, 50));

    // Emit event
    orchestrator.eventBus.publish('test-run-sse', 'test-ticket-sse', 'run.cost_updated', {
      run_id: 'test-run-sse',
      ticket_id: 'test-ticket-sse',
      cost_usd: 0.12,
      timestamp: Date.now(),
    });

    const receivedText = await eventPromise;
    assert.ok(receivedText.includes('event: run.cost_updated'));
    assert.ok(receivedText.includes('"cost_usd":0.12'));
  });
});
