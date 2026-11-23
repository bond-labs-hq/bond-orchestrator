import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import {
  DockerClient,
  type ContainerStartOptions,
  type DockerContainerSummary,
} from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import type { HcClient } from '../../src/runner/hc-client.ts';

class TestDockerClient extends DockerClient {
  public injectedStdinCalls: Array<{ container: string; command: string[]; data: string; user?: string }> = [];
  public execCalls: Array<{ container: string; command: string[]; user?: string }> = [];
  public containerFiles = new Map<string, string>();
  public removedContainers: string[] = [];

  override async createNetwork(runId: string): Promise<string> {
    return `bond-net-${runId}`;
  }

  override async createAndStartContainer(options: ContainerStartOptions) {
    return {
      containerId: `ctr-${options.runId}`,
      containerName: `bond-app-${options.runId}`,
      networkName: options.network || `bond-net-${options.runId}`,
    };
  }

  override async waitForHealthy(): Promise<boolean> {
    return true;
  }

  override async listManagedContainers(): Promise<DockerContainerSummary[]> {
    return [];
  }

  override async listManagedNetworks() {
    return [];
  }

  override async stopAndRemoveContainer(containerName: string) {
    this.removedContainers.push(containerName);
    return 1;
  }

  override async removeNetwork() {}

  override async injectStdin(
    containerName: string,
    command: string[],
    inputData: string,
    user?: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.injectedStdinCalls.push({ container: containerName, command, data: inputData, user });
    const targetFile = command[command.length - 1];
    if (targetFile) {
      this.containerFiles.set(targetFile, inputData);
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  override async exec(
    containerName: string,
    command: string[],
    user?: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.execCalls.push({ container: containerName, command, user });
    if (command[0] === 'cat') {
      const file = command[1];
      if (this.containerFiles.has(file)) {
        return { stdout: this.containerFiles.get(file)!, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: 'No such file', exitCode: 1 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

describe('P2: Inyección de la sesión agy y control de autenticación', () => {
  let tempDir: string;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let settingsRepo: SettingsRepository;
  let eventBus: EventBus;
  let docker: TestDockerClient;
  let hcClient: FakeHcClient;
  let orchestrator: Orchestrator;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-p2-test-'));
    const db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    settingsRepo = new SettingsRepository(db, tempDir);
    const eventRepo = new EventRepository(db);
    eventBus = new EventBus(eventRepo);
    docker = new TestDockerClient();
    hcClient = new FakeHcClient();

    const config = loadConfig({
      dbPath: ':memory:',
      dataDir: tempDir,
      instanceId: 'test-p2-agy',
      runnerImage: 'bond-app-runner:p5',
    });

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      docker,
      config,
      async () => {},
      hcClient as unknown as HcClient
    );
  });

  afterEach(async () => {
    await orchestrator.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('(P2.1) getAgentConfigPath("agy") returns path to antigravity-oauth-token', () => {
    const configPath = orchestrator.getAgentConfigPath('agy');
    assert.strictEqual(
      configPath,
      '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token'
    );
  });

  it('(P2.2) injectCredentials writes stored token to container as runner with 0600', async () => {
    const testTokenContent = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: 'tester@example.com',
      token: 'ya29.initial-token',
    });

    // Write token file into dataDir
    const tokenPath = path.join(tempDir, 'antigravity-oauth-token');
    fs.writeFileSync(tokenPath, testTokenContent, { mode: 0o600 });

    const written = await orchestrator.injectCredentials('c-test-123', ['agy']);
    assert.strictEqual(written.length, 1);
    assert.strictEqual(
      written[0],
      '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token'
    );

    assert.strictEqual(docker.injectedStdinCalls.length, 1);
    const call = docker.injectedStdinCalls[0];
    assert.strictEqual(call.container, 'c-test-123');
    assert.strictEqual(call.user, 'runner');
    assert.strictEqual(call.data, testTokenContent);
    assert.ok(call.command.join(' ').includes('umask 077'));
    assert.ok(call.command.join(' ').includes('/home/runner/.gemini/antigravity-cli/antigravity-oauth-token'));
  });

  it('(P2.5) allConfiguredAgents covers every stored credential and injection writes them all (in-run delegation)', async () => {
    // agy session file (from P1 login) plus a pi credential stored via the wizard.
    fs.writeFileSync(
      path.join(tempDir, 'antigravity-oauth-token'),
      JSON.stringify({ auth_method: 'oauth', id_token_email: 't@example.com', token: 'ya29.deleg' }),
      { mode: 0o600 }
    );
    settingsRepo.setCredential('pi', JSON.stringify({ providers: { lan: { apiKey: 'k' } } }), 'lan');

    const agents = orchestrator.allConfiguredAgents();
    assert.ok(agents.includes('agy'), 'agy configured shows up');
    assert.ok(agents.includes('pi'), 'pi configured shows up');

    // A pi ticket that delegates to agy inside the run needs both files in the container.
    const written = await orchestrator.injectCredentials('c-deleg', agents);
    assert.strictEqual(written.length, 2);
    assert.ok(written.some((p) => p.endsWith('antigravity-oauth-token')));
    assert.ok(written.some((p) => p.endsWith('/.pi/agent/models.json')));
  });

  it('(P2.2) launchRun blocks run before launch when agy has no stored session', async () => {
    const ticket = ticketRepo.create({
      title: 'Agy Task without login',
      repo_url: 'https://github.com/org/repo-agy',
      agent: 'agy',
    });

    const run = orchestrator.createRun(ticket.id);

    // No token in tempDir, so settingsRepo has no agy credential
    assert.strictEqual(settingsRepo.getCredential('agy'), null);

    const startedRun = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(startedRun.state, 'blocked');
    assert.strictEqual(
      startedRun.failure_reason,
      'sin sesion agy: haz Login OAuth en Ajustes'
    );

    // Verify ticket status also updated to blocked
    const updatedTicket = ticketRepo.get(ticket.id);
    assert.strictEqual(updatedTicket?.status, 'blocked');

    // No container was spawned
    assert.strictEqual(docker.injectedStdinCalls.length, 0);
  });

  it('(P2.2) launchRun starts run normally when agy token is configured', async () => {
    const testToken = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: 'auth@example.com',
      token: 'secret-tok',
    });
    fs.writeFileSync(path.join(tempDir, 'antigravity-oauth-token'), testToken, { mode: 0o600 });

    const ticket = ticketRepo.create({
      title: 'Agy Task with login',
      repo_url: 'https://github.com/org/repo-agy',
      agent: 'agy',
    });

    const run = orchestrator.createRun(ticket.id);

    const startedRun = await orchestrator.startRunForTest(run.id, { skipClone: true });
    assert.strictEqual(startedRun.state, 'running');
    assert.ok(!startedRun.failure_reason, 'failure_reason should be falsy on running run');

    // Verify token was injected into container
    const agyInjection = docker.injectedStdinCalls.find((c) =>
      c.command.join(' ').includes('/home/runner/.gemini/antigravity-cli/antigravity-oauth-token')
    );
    assert.ok(agyInjection, 'antigravity-oauth-token should be injected');
    assert.strictEqual(agyInjection.data, testToken);
  });

  it('(P2.3) checkAgentWaiting marks run as blocked when terminal shows "You are currently not signed in"', async () => {
    const testToken = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: 'auth@example.com',
      token: 'secret-tok',
    });
    fs.writeFileSync(path.join(tempDir, 'antigravity-oauth-token'), testToken, { mode: 0o600 });

    const ticket = ticketRepo.create({
      title: 'Agy Signed Out Test',
      repo_url: 'https://github.com/org/repo-agy',
      agent: 'agy',
    });

    const run = orchestrator.createRun(ticket.id);

    await orchestrator.startRunForTest(run.id, { skipClone: true });

    // Simulate agy running and printing "You are currently not signed in"
    const terminalAddress = runRepo.get(run.id)!.hc_terminal!;
    hcClient.terminalScreens.set(
      terminalAddress,
      'Welcome to agy.\nYou are currently not signed in. Please run agy auth login.'
    );

    const transitioned = await orchestrator.checkAgentWaiting();
    assert.ok(transitioned.includes(run.id));

    const blockedRun = runRepo.get(run.id)!;
    assert.strictEqual(blockedRun.state, 'blocked');
    assert.strictEqual(
      blockedRun.failure_reason,
      'sin sesion agy: haz Login OAuth en Ajustes'
    );
  });

  it('(P2.4) finishRun syncs refreshed token from container back to orchestrator dataDir', async () => {
    const initialToken = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: 'refresh@example.com',
      token: 'old-access-token',
    });
    const tokenFile = path.join(tempDir, 'antigravity-oauth-token');
    fs.writeFileSync(tokenFile, initialToken, { mode: 0o600 });

    const ticket = ticketRepo.create({
      title: 'Agy Refresh Token Test',
      repo_url: 'https://github.com/org/repo-agy',
      agent: 'agy',
    });

    const run = orchestrator.createRun(ticket.id);

    await orchestrator.startRunForTest(run.id, { skipClone: true });

    // Simulate agy rotating its refresh token inside the container
    const rotatedToken = JSON.stringify({
      auth_method: 'oauth',
      id_token_email: 'refresh@example.com',
      token: 'new-rotated-access-token-999',
    });
    docker.containerFiles.set(
      '/home/runner/.gemini/antigravity-cli/antigravity-oauth-token',
      rotatedToken
    );

    // Call finishRun
    const finishedRun = await orchestrator.finishRun(run.id);
    assert.strictEqual(finishedRun.state, 'finished');

    // Verify token in orchestrator dataDir was updated
    const savedOnHost = fs.readFileSync(tokenFile, 'utf8');
    assert.strictEqual(savedOnHost, rotatedToken);

    const cred = settingsRepo.getCredential('agy');
    assert.strictEqual(cred?.config_json, rotatedToken);
  });
});
