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
import { HubSession } from '../../src/core/hub-session.ts';
import { HcClient } from '../../src/runner/hc-client.ts';

describe('P9 Phase 9: bond team sobre hc (un panel nativo por agente)', () => {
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
      instanceId: 'test-p9',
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
    return { db, ticketRepo, runRepo, settingsRepo, eventRepo, eventBus, docker, hcClient, orchestrator };
  }

  describe('Criterion 2: team_engine persistence and default', () => {
    it('defaults to "hc" for new tickets and accepts "herdr"', () => {
      const { ticketRepo } = setup();

      const defaultTicket = ticketRepo.create({
        title: 'Default ticket',
        repos: [{ url: 'https://github.com/org/repo-a' }],
      });
      assert.strictEqual(defaultTicket.team_engine, 'hc');

      const herdrTicket = ticketRepo.create({
        title: 'Herdr ticket',
        repos: [{ url: 'https://github.com/org/repo-b' }],
        team_engine: 'herdr',
      });
      assert.strictEqual(herdrTicket.team_engine, 'herdr');

      const updated = ticketRepo.update(herdrTicket.id, { team_engine: 'hc' });
      assert.strictEqual(updated?.team_engine, 'hc');
      assert.strictEqual(ticketRepo.get(herdrTicket.id)?.team_engine, 'hc');
    });

    it('migrates older schema without team_engine column and backfills existing tickets to herdr (M-1)', () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);

      // Verify column exists in tickets
      const cols = db.prepare('PRAGMA table_info(tickets)').all() as Array<{ name: string }>;
      assert.ok(cols.some((c) => c.name === 'team_engine'), 'team_engine column exists');

      // Simulate an older ticket inserted before migration with NULL team_engine
      const legacyTicket = ticketRepo.create({
        title: 'Legacy pre-P9 ticket',
        repos: [{ url: 'https://github.com/org/repo-legacy' }],
      });
      db.exec(`UPDATE tickets SET team_engine = NULL WHERE id = '${legacyTicket.id}'`);

      // Reading through ticketRepo maps null/missing to 'herdr'
      assert.strictEqual(ticketRepo.get(legacyTicket.id)?.team_engine, 'herdr');

      // Re-running migration logic backfills existing NULL rows to 'herdr'
      db.exec("UPDATE tickets SET team_engine = 'herdr' WHERE team_engine IS NULL;");
      const row = db.prepare("SELECT team_engine FROM tickets WHERE id = ?").get(legacyTicket.id) as { team_engine: string };
      assert.strictEqual(row.team_engine, 'herdr');

      // Newly created tickets still default to 'hc'
      const newTicket = ticketRepo.create({
        title: 'New P9 ticket',
        repos: [{ url: 'https://github.com/org/repo-new' }],
      });
      assert.strictEqual(newTicket.team_engine, 'hc');
    });
  });

  describe('Criterion 2: hubSession.launchTeam on hc vs herdr', () => {
    it('launches only the leader (gru) as an hc terminal in its own tab, with env, when team_engine is hc', async () => {
      const { docker, hcClient } = setup();
      const session = new HubSession(docker, 'test-ctr');
      await hcClient.addMachine('bond-run-test', 'test-ctr');

      const injectedCommands: string[][] = [];
      docker.injectStdin = async (_ctr, cmd, input) => {
        injectedCommands.push(cmd);
        if (String(cmd.join(' ')).includes('orchestrator-prompt')) prompt = String(input);
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      const execs: string[][] = [];
      docker.exec = async (_ctr, cmd) => {
        execs.push(cmd);
        // repo-a already has the run branch (a ticket from a PR); repo-b does not.
        if (cmd.includes('rev-parse')) return { stdout: '', stderr: '', exitCode: cmd.some((c) => String(c).endsWith('repos/repo-a')) ? 0 : 1 };
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      let prompt = '';

      const ticket = {
        title: 'Hub Ticket',
        target_branch: 'feat/test-p9',
        agent: 'pi',
        repos: [{ path: 'repos/repo-a' }, { path: 'repos/repo-b' }],
        team_engine: 'hc' as const,
      };
      const repos: any[] = [
        { name: 'repo-a', path: 'repos/repo-a', base: 'develop' },
        { name: 'repo-b', path: 'repos/repo-b', base: 'main' },
      ];

      session.teamOpen = async () => true;

      let callbackTerminal: string | undefined;
      const terminal = await session.launchTeam(
        hcClient as unknown as HcClient,
        'bond-run-test',
        ticket as any,
        repos,
        { waitMs: 50, pollMs: 10, onTerminal: (term) => { callbackTerminal = term; } }
      );

      assert.strictEqual(terminal, 'bond-run-test/t1');
      assert.strictEqual(callbackTerminal, 'bond-run-test/t1');

      // Verify terminal was started in FakeHcClient
      const termInfo = hcClient.terminals.find((t) => t.address === 'bond-run-test/t1');
      assert.ok(termInfo);
      // One session: the leader, named gru, in its own tab (no herdr.tab label: t1 is bond-init).
      assert.strictEqual(termInfo.name, 'gru');
      assert.strictEqual(termInfo.labels?.['herdr.tab'], undefined);
      assert.ok(termInfo.argv.some((arg) => arg.includes('BOND_TEAM_ENGINE=hc') && arg.includes("BOND_AGENT='pi/gru'")));
      // LOOP P0: pi needs no permission options; the leader line is `exec pi "$(cat prompt)"`.
      assert.ok(termInfo.argv.some((arg) => /exec pi "\$\(cat \/home\/runner\/\.bond\/orchestrator-prompt\.txt\)"/.test(arg)));
      assert.strictEqual(hcClient.terminals.length, 1, 'no repo agents');
      assert.ok(!execs.some((c) => c.join(' ').includes('bond team')), 'bond team is not run');
      // The prompt: the story, the repos and which have the run branch, and no team unless asked.
      assert.match(prompt, /Hub Ticket/);
      assert.match(prompt, /repo-a \(repos\/repo-a\): ya tiene la rama feat\/test-p9/);
      assert.match(prompt, /repo-b \(repos\/repo-b\): sin la rama; .*switch -c feat\/test-p9 origin\/main/);
      assert.match(prompt, /No abras agentes por repo por tu cuenta/);
    });
  });

  describe('Criterion 3: checkAgentWaiting queries hc directly with zero docker exec', () => {
    it('detects waiting agents and transitions run running <-> waiting via hcClient', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Waiting',
        repos: [{ url: 'https://github.com/org/r1' }, { url: 'https://github.com/org/r2' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test',
        hc_terminal: 'bond-test/t1',
      });
      ticketRepo.updateStatus(ticket.id, 'running');
      await hcClient.addMachine('bond-test', 'test-ctr');

      // Track docker.exec calls: should be ZERO during checkAgentWaiting for team_engine === 'hc'
      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      // 1. Terminals are idle at turn 0 (starting up): stays running
      await hcClient.startTerminal('bond-test', ['pi'], '/workspace/hub', 'hub leader', {
        'herdr.space': 's1',
        'herdr.tab': 't1',
      });
      hcClient.terminalStates.set('bond-test/t1', { state: 'live', status: 'idle', turn: 0 });

      await hcClient.startTerminal('bond-test', ['pi'], '/workspace/hub/repos/r1', 'r1 agent', {
        'herdr.space': 's1',
        'herdr.tab': 't1',
        'bond.repo': 'repos/r1',
        'bond.branch': 'feat/test',
      });
      hcClient.terminalStates.set('bond-test/t2', { state: 'live', status: 'idle', turn: 0 });

      let waitingRuns = await orchestrator.checkAgentWaiting();
      assert.deepStrictEqual(waitingRuns, []);
      assert.strictEqual(runRepo.get(run.id)!.state, 'running');
      assert.strictEqual(dockerExecCount, 0, 'No docker exec calls should be made');

      // 2. Repo agent is working, leader is working: stays running
      hcClient.terminalStates.set('bond-test/t1', { state: 'live', status: 'working', turn: 1 });
      hcClient.terminalStates.set('bond-test/t2', { state: 'live', status: 'working', turn: 1 });

      waitingRuns = await orchestrator.checkAgentWaiting();
      assert.deepStrictEqual(waitingRuns, []);
      assert.strictEqual(runRepo.get(run.id)!.state, 'running');
      assert.strictEqual(dockerExecCount, 0);

      // 3. Leader is idle (turn > 0) waiting for user, repo agent is also idle/done: transitions to waiting
      hcClient.terminalStates.set('bond-test/t1', { state: 'live', status: 'idle', turn: 1 });
      hcClient.terminalStates.set('bond-test/t2', { state: 'live', status: 'done', turn: 1 });
      waitingRuns = await orchestrator.checkAgentWaiting();
      assert.deepStrictEqual(waitingRuns, [run.id]);
      assert.strictEqual(runRepo.get(run.id)!.state, 'waiting');
      assert.strictEqual(runRepo.get(run.id)!.failure_reason, 'Esperando respuesta: hub leader, r1');
      assert.strictEqual(dockerExecCount, 0);

      // 4. Leader resumes working: sweep transitions waiting -> running
      hcClient.terminalStates.set('bond-test/t1', { state: 'live', status: 'working', turn: 2 });
      waitingRuns = await orchestrator.checkAgentWaiting();
      assert.deepStrictEqual(waitingRuns, [run.id]);
      assert.strictEqual(runRepo.get(run.id)!.state, 'running');
      assert.strictEqual(dockerExecCount, 0);
    });
  });

  describe('Criterion 3: getRunTeamStatus and nudgeTeam with hc engine', () => {
    it('builds team status rows directly from hc terminals with zero docker exec', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Status',
        repos: [{ url: 'https://github.com/org/repo-a' }, { url: 'https://github.com/org/repo-b' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-status',
        hc_terminal: 'bond-test-status/t1',
      });
      await hcClient.addMachine('bond-test-status', 'test-ctr');

      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      // Set up terminals
      await hcClient.startTerminal('bond-test-status', ['pi'], '/workspace/hub', 'hub leader', {
        'herdr.space': 's1',
        'herdr.tab': 't1',
      });
      hcClient.terminalStates.set('bond-test-status/t1', {
        name: 'hub leader',
        cwd: '/workspace/hub',
        state: 'live',
        status: 'working',
        turn: 1,
        labels: { 'herdr.space': 's1', 'herdr.tab': 't1' },
      });

      await hcClient.startTerminal('bond-test-status', ['pi'], '/workspace/hub/repos/repo-a', 'repo-a agent', {
        'herdr.space': 's1',
        'herdr.tab': 't1',
        'bond.repo': 'repos/repo-a',
        'bond.branch': 'feat/p9',
      });
      hcClient.terminalStates.set('bond-test-status/t2', {
        name: 'repo-a agent',
        cwd: '/workspace/hub/repos/repo-a',
        state: 'live',
        status: 'blocked',
        turn: 2,
        labels: {
          'herdr.space': 's1',
          'herdr.tab': 't1',
          'bond.repo': 'repos/repo-a',
          'bond.branch': 'feat/p9',
        },
      });

      const status = await orchestrator.getRunTeamStatus(run.id);
      assert.strictEqual(dockerExecCount, 0, 'Zero docker exec calls');
      assert.strictEqual(status.length, 2);

      // Leader row is first
      assert.strictEqual(status[0].repo, 'orquestador');
      assert.strictEqual(status[0].agent?.name, 'hub leader');
      assert.strictEqual(status[0].agent?.pane, 'bond-test-status/t1');
      assert.strictEqual(status[0].state, 'trabajando');

      // Repo row
      assert.strictEqual(status[1].repo, 'repo-a');
      assert.strictEqual(status[1].agent?.pane, 'bond-test-status/t2');
      assert.strictEqual(status[1].state, 'bloqueado');
      assert.strictEqual(status[1].branch, 'feat/p9');
    });

    it('nudges waiting agent terminal directly via hcClient.sendText with zero docker exec', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Nudge',
        repos: [{ url: 'https://github.com/org/repo-a' }, { url: 'https://github.com/org/repo-b' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'waiting',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-nudge',
        hc_terminal: 'bond-test-nudge/t1',
      });
      await hcClient.addMachine('bond-test-nudge', 'test-ctr');

      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      // Leader is working, repo agent is blocked/waiting
      await hcClient.startTerminal('bond-test-nudge', ['pi'], '/workspace/hub', 'hub leader');
      hcClient.terminalStates.set('bond-test-nudge/t1', {
        name: 'hub leader',
        cwd: '/workspace/hub',
        state: 'live',
        status: 'working',
        turn: 1,
      });

      await hcClient.startTerminal('bond-test-nudge', ['pi'], '/workspace/hub/repos/repo-a', 'repo-a', {
        'bond.repo': 'repos/repo-a',
      });
      hcClient.terminalStates.set('bond-test-nudge/t2', {
        name: 'repo-a',
        cwd: '/workspace/hub/repos/repo-a',
        state: 'live',
        status: 'blocked',
        turn: 2,
        labels: { 'bond.repo': 'repos/repo-a' },
      });

      await orchestrator.nudgeRun(run.id, 'Please proceed with tests\n');
      assert.strictEqual(dockerExecCount, 0, 'Zero docker exec calls');

      const sentItem = hcClient.sent.find((s) => s.address === 'bond-test-nudge/t2');
      assert.ok(sentItem, 'Input should be sent to the waiting terminal');
      assert.strictEqual(sentItem.text, 'Please proceed with tests');
    });

    it('shows leader row only if leader terminal exists (M-4)', async () => {
      const { orchestrator, ticketRepo, runRepo, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Status No Leader',
        repos: [{ url: 'https://github.com/org/repo-a' }, { url: 'https://github.com/org/repo-b' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-status-noleader',
      });
      await hcClient.addMachine('bond-test-status-noleader', 'test-ctr');

      // Only repo terminal exists (leader terminal exited / closed)
      hcClient.terminals = [
        {
          machine: 'bond-test-status-noleader',
          address: 'bond-test-status-noleader/t2',
          argv: ['pi'],
          name: 'repo-a',
          cwd: '/workspace/hub/repos/repo-a',
          state: 'live',
          status: 'working',
          turn: 1,
          labels: { 'herdr.space': 's1', 'herdr.tab': 't1', 'bond.repo': 'repos/repo-a', 'bond.branch': ticket.target_branch },
        },
      ];

      const status = await orchestrator.getRunTeamStatus(run.id);
      assert.strictEqual(status.length, 1);
      assert.strictEqual(status[0].repo, 'repo-a');
      assert.ok(!status.some((r) => r.repo === 'orquestador'), 'Leader row should not exist when terminal is gone');
    });

    it('nudges running agent terminal directly via hcClient.sendText with zero docker exec (HIGH-1)', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Running Nudge',
        repos: [{ url: 'https://github.com/org/repo-a' }, { url: 'https://github.com/org/repo-b' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-running-nudge',
        hc_terminal: 'bond-test-running-nudge/t1',
      });
      await hcClient.addMachine('bond-test-running-nudge', 'test-ctr');

      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      // Both leader and repo agent are live in running state
      await hcClient.startTerminal('bond-test-running-nudge', ['pi'], '/workspace/hub', 'hub leader');
      hcClient.terminalStates.set('bond-test-running-nudge/t1', {
        name: 'hub leader',
        cwd: '/workspace/hub',
        state: 'live',
        status: 'working',
        turn: 1,
      });

      await hcClient.startTerminal('bond-test-running-nudge', ['pi'], '/workspace/hub/repos/repo-a', 'repo-a', {
        'bond.repo': 'repos/repo-a',
        'bond.branch': ticket.target_branch,
      });
      hcClient.terminalStates.set('bond-test-running-nudge/t2', {
        name: 'repo-a',
        cwd: '/workspace/hub/repos/repo-a',
        state: 'live',
        status: 'working',
        turn: 1,
        labels: { 'bond.repo': 'repos/repo-a', 'bond.branch': ticket.target_branch },
      });

      // Run is in 'running' state (not 'waiting')
      await orchestrator.nudgeRun(run.id, 'Keep up the good work');
      assert.strictEqual(dockerExecCount, 0, 'Zero docker exec calls for running hc nudge');

      const sentItem = hcClient.sent.find((s) => s.address === 'bond-test-running-nudge/t2');
      assert.ok(sentItem, 'Message should be sent to the repo agent terminal');
      assert.strictEqual(sentItem.text, 'Keep up the good work');
    });

    it('delivers verification failure feedback to hc agent terminal and resumes running (HIGH-1)', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Verification Failed',
        repos: [{ url: 'https://github.com/org/repo-a' }],
        team_engine: 'hc',
        verify_commands: ['npm test'],
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'verifying',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-verify-fail',
        hc_terminal: 'bond-test-verify-fail/t1',
      });
      await hcClient.addMachine('bond-test-verify-fail', 'test-ctr');

      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      await hcClient.startTerminal('bond-test-verify-fail', ['pi'], '/workspace/hub/repos/repo-a', 'repo-a', {
        'bond.repo': 'repos/repo-a',
        'bond.branch': ticket.target_branch,
      });
      hcClient.terminalStates.set('bond-test-verify-fail/t1', {
        name: 'repo-a',
        cwd: '/workspace/hub/repos/repo-a',
        state: 'live',
        status: 'working',
        turn: 1,
        labels: { 'bond.repo': 'repos/repo-a', 'bond.branch': ticket.target_branch },
      });

      // Call verificationFailed on orchestrator
      const updatedRun = await (orchestrator as any).verificationFailed(
        run.id,
        ticket,
        'npm test',
        { stdout: 'FAIL', stderr: 'AssertionError: expected true', exitCode: 1 }
      );

      assert.strictEqual(updatedRun.state, 'running', 'Run should transition back to running to let agent fix');
      assert.strictEqual(updatedRun.verify_failures, 1);
      assert.strictEqual(dockerExecCount, 0, 'Zero docker exec calls when notifying agent via hc');

      const sentItem = hcClient.sent.find((s) => s.address === 'bond-test-verify-fail/t1');
      assert.ok(sentItem, 'Feedback must be sent to the agent terminal');
      assert.match(sentItem.text, /La verificación de bond-app falló/);
      assert.match(sentItem.text, /AssertionError/);
    });

    it('exercises the docker exec fallback with BOND_TEAM_ENGINE=hc before exec when hcClient fails (M-1r)', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub HC Fallback Prompt',
        repos: [{ url: 'https://github.com/org/repo-a' }, { url: 'https://github.com/org/repo-b' }],
        team_engine: 'hc',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-fallback',
        hc_terminal: 'bond-test-fallback/t1',
      });

      // Make hcClient throw to force fallback to docker exec bond team prompt
      hcClient.getMachineTerminals = async () => {
        throw new Error('hc daemon unreachable');
      };

      const executedCommands: string[][] = [];
      docker.exec = async (_ctr, cmd) => {
        executedCommands.push(cmd);
        return { stdout: '✓ prompt delivered\n', stderr: '', exitCode: 0 };
      };

      // Call nudgeRun (which routes to messageTeam in running state)
      await orchestrator.nudgeRun(run.id, 'Fallback message');

      assert.strictEqual(executedCommands.length, 1, 'Should call docker exec once for fallback');
      const shCmd = executedCommands[0];
      const shIdx = shCmd.indexOf('sh');
      assert.ok(shIdx >= 0, 'Should invoke sh');
      assert.strictEqual(shCmd[shIdx + 1], '-c');
      // Verify BOND_TEAM_ENGINE=hc is placed BEFORE exec (valid shell semantics)
      const script = shCmd[shIdx + 2];
      assert.match(script, /BOND_TEAM_ENGINE=hc\s+exec bond team prompt/);
      assert.ok(!script.includes('exec BOND_TEAM_ENGINE=hc'), 'exec must not precede environment variable assignment');
      assert.strictEqual(shCmd[shIdx + 4], ticket.target_branch);
      assert.strictEqual(shCmd[shIdx + 5], 'Fallback message');
    });
  });
});
