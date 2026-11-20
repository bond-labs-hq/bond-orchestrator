import { describe, it } from 'node:test';
import assert from 'node:assert';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { HcClient } from '../../src/runner/hc-client.ts';

function setup() {
  const db = initDatabase(':memory:');
  const ticketRepo = new TicketRepository(db);
  const runRepo = new RunRepository(db);
  const settingsRepo = new SettingsRepository(db);
  const eventRepo = new EventRepository(db);
  const eventBus = new EventBus(eventRepo);
  const docker = new DockerClient();
  const hcClient = new FakeHcClient();
  const config = loadConfig({
    dbPath: ':memory:',
    dataDir: ':memory:',
    instanceId: 'test-p2-agents',
    analysisCommand: 'off',
  });
  const orchestrator = new Orchestrator(
    ticketRepo,
    runRepo,
    settingsRepo,
    eventBus,
    docker,
    config,
    async () => {},
    hcClient as unknown as HcClient
  );
  return { ticketRepo, runRepo, orchestrator, hcClient };
}

describe('P2: El panel de Agentes siempre muestra el orquestador del run', () => {
  it('single run in queued state without container returns orchestrator row in arrancando state', async () => {
    const { ticketRepo, runRepo, orchestrator } = setup();

    const ticket = ticketRepo.create({
      title: 'Solo Queued Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'pi',
    });
    const run = orchestrator.createRun(ticket.id);

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'arrancando');
    assert.strictEqual(status[0].agent?.status, 'arrancando');
    assert.strictEqual(status[0].agent?.name, 'pi');
    assert.strictEqual(status[0].agent?.kind, 'pi');
  });

  it('single run in waiting state returns orchestrator row in en espera with question', async () => {
    const { ticketRepo, runRepo, orchestrator, hcClient } = setup();

    const ticket = ticketRepo.create({
      title: 'Solo Waiting Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'pi',
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'waiting',
      failure_reason: 'Esperando respuesta: pi',
      container_name: 'test-ctr',
      hc_machine: 'bond-run-test',
      hc_terminal: 'bond-run-test/t1',
    });

    hcClient.terminalStates.set('bond-run-test/t1', {
      name: 'pi',
      state: 'live',
      status: 'done',
      turn: 1,
      agent: 'pi',
    });

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'bloqueado');
    assert.strictEqual(status[0].agent?.status, 'en espera');
    assert.strictEqual(status[0].agent?.question, 'Esperando respuesta: pi');
    assert.strictEqual(status[0].agent?.name, 'pi');
    assert.strictEqual(status[0].agent?.pane, 'bond-run-test/t1');
  });

  it('single run running with working agent returns orchestrator row in trabajando state', async () => {
    const { ticketRepo, runRepo, orchestrator, hcClient } = setup();

    const ticket = ticketRepo.create({
      title: 'Solo Running Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'pi',
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'test-ctr',
      hc_machine: 'bond-run-test',
      hc_terminal: 'bond-run-test/t1',
    });

    hcClient.terminalStates.set('bond-run-test/t1', {
      name: 'pi',
      state: 'live',
      status: 'working',
      turn: 1,
      agent: 'pi',
    });

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'trabajando');
    assert.strictEqual(status[0].agent?.status, 'working');
    assert.strictEqual(status[0].agent?.name, 'pi');
  });

  it('live terminal without hc-agentes status hook (e.g. p5/p6 bare agent or bond tui) returns live state', async () => {
    const { ticketRepo, runRepo, orchestrator, hcClient } = setup();

    const ticket = ticketRepo.create({
      title: 'Legacy Bare Agent Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'pi',
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'test-ctr',
      hc_machine: 'bond-run-test',
      hc_terminal: 'bond-run-test/t1',
    });

    // hc has live terminal with agent name, but no status reported
    hcClient.terminalStates.set('bond-run-test/t1', {
      name: 'pi',
      state: 'live',
      status: null,
      turn: 0,
      agent: 'pi',
    });

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'live');
    assert.strictEqual(status[0].agent?.status, 'live');
    assert.strictEqual(status[0].agent?.name, 'pi');
  });

  it('uses agent from hc ls when hc get has no agent so orchestrator is named bond instead of ticket fallback', async () => {
    const { ticketRepo, runRepo, orchestrator, hcClient } = setup();

    const ticket = ticketRepo.create({
      title: 'Bond TUI Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'pi', // Ticket fallback is pi
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'running',
      container_name: 'test-ctr',
      hc_machine: 'bond-run-test',
      hc_terminal: 'bond-run-test/t1',
    });

    // hc ls has the terminal classified as agent 'bond'
    hcClient.terminals.push({
      machine: 'bond-run-test',
      argv: ['bond', 'tui'],
      cwd: '/workspace/repo',
      address: 'bond-run-test/t1',
      name: 't1',
      agent: 'bond',
      state: 'live',
    });

    // hc get (detail) does NOT bring 'agent'
    hcClient.terminalStates.set('bond-run-test/t1', {
      name: 't1',
      state: 'live',
      status: null,
      turn: 0,
    });

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'live');
    assert.strictEqual(status[0].agent?.status, 'live');
    assert.strictEqual(status[0].agent?.name, 'bond');
  });

  it('run without terminal info returns orchestrator row with ticket metadata and sin estado', async () => {
    const { ticketRepo, runRepo, orchestrator } = setup();

    const ticket = ticketRepo.create({
      title: 'No Terminal Ticket',
      repo_url: 'https://github.com/org/repo-solo',
      agent: 'claude',
    });
    const run = orchestrator.createRun(ticket.id);
    runRepo.update(run.id, {
      state: 'blocked',
      failure_reason: 'cancelled',
      container_name: 'test-ctr',
    });

    const status = await orchestrator.getRunTeamStatus(run.id);
    assert.strictEqual(status.length, 1);
    assert.strictEqual(status[0].repo, 'orquestador');
    assert.strictEqual(status[0].state, 'sin estado');
    assert.strictEqual(status[0].agent?.name, 'claude');
    assert.strictEqual(status[0].agent?.kind, 'claude');
  });
});
