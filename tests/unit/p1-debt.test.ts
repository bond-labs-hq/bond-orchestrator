import { describe, it, before } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { Orchestrator, ValidationError } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { HubSession, isBondTeamArgv } from '../../src/core/hub-session.ts';
import { HcClient } from '../../src/runner/hc-client.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const appDir = path.join(repoRoot, 'app');
const modsDir = path.join(appDir, 'mods');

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
    instanceId: 'test-p1-debt',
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

describe('P1 Deuda: equipo hc fiable y criterios 1 a 6', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let boardModel: any, agentsModel: any;
  before(async () => {
    boardModel = await import(path.join(modsDir, 'bond-board', 'model.js'));
    agentsModel = await import(path.join(modsDir, 'bond-agents', 'model.js'));
  });

  describe('Criterion 1: teamOpen con motor hc decide reutilización desde hcClient sin docker exec', () => {
    it('decides reuse from hcClient with zero dockerClient.exec calls when engine is hc', async () => {
      const { docker, hcClient } = setup();
      const machine = 'bond-hub-reuse-test';
      await hcClient.addMachine(machine, 'test-ctr');

      let dockerExecCount = 0;
      docker.exec = async () => {
        dockerExecCount++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const session = new HubSession(docker, 'test-ctr', hcClient, machine);

      // Initially no terminals on the branch: teamOpen should return false with 0 docker exec
      const openInitial = await session.teamOpen('feat/reuse', 2, 'hc');
      assert.strictEqual(openInitial, false);
      assert.strictEqual(dockerExecCount, 0, 'dockerClient.exec must be zero');

      // Add 2 live repo worker terminals for feat/reuse
      hcClient.terminals.push(
        {
          machine,
          argv: ['pi'],
          cwd: '/workspace/hub/repos/repo-a',
          address: `${machine}/t2`,
          name: 'repo-a',
          labels: { 'bond.branch': 'feat/reuse', 'bond.repo': 'repos/repo-a' },
          state: 'live',
        },
        {
          machine,
          argv: ['pi'],
          cwd: '/workspace/hub/repos/repo-b',
          address: `${machine}/t3`,
          name: 'repo-b',
          labels: { 'bond.branch': 'feat/reuse', 'bond.repo': 'repos/repo-b' },
          state: 'live',
        }
      );

      // Now teamOpen should return true with 0 docker exec calls
      const openReused = await session.teamOpen('feat/reuse', 2, 'hc');
      assert.strictEqual(openReused, true);
      assert.strictEqual(dockerExecCount, 0, 'dockerClient.exec must remain zero for hc engine');
    });

    it('conserves current docker exec behavior when engine is herdr', async () => {
      const { docker, hcClient } = setup();
      let dockerExecCount = 0;
      docker.exec = async (_ctr, cmd) => {
        dockerExecCount++;
        if (cmd.some((c) => String(c).includes('bond team status --json'))) {
          return {
            stdout: JSON.stringify([
              { branch: 'feat/herdr', agent: 'pi' },
              { branch: 'feat/herdr', agent: 'pi' },
            ]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      const session = new HubSession(docker, 'test-ctr', hcClient, 'bond-herdr-test');
      const openHerdr = await session.teamOpen('feat/herdr', 2, 'herdr');
      assert.strictEqual(openHerdr, true);
      assert.strictEqual(dockerExecCount, 1, 'dockerClient.exec must be called for herdr engine');
    });
  });

  describe('Criterion 2: messageTeam aísla fallos por terminal sin duplicar mensajes y con error claro', () => {
    it('sends message once to each working terminal when one fails, throws ValidationError, and avoids duplicate docker fallback', async () => {
      const { orchestrator, ticketRepo, runRepo, docker, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub Multi Worker Nudge',
        repos: [{ url: 'https://github.com/org/r1' }, { url: 'https://github.com/org/r2' }, { url: 'https://github.com/org/r3' }],
        team_engine: 'hc',
        target_branch: 'feat/multi',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'running',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-multi',
        hc_terminal: 'bond-test-multi/t1',
      });

      // Three branch terminals
      hcClient.terminals.push(
        { machine: 'bond-test-multi', argv: [], cwd: '', address: 'bond-test-multi/t2', state: 'live', labels: { 'bond.branch': 'feat/multi' } },
        { machine: 'bond-test-multi', argv: [], cwd: '', address: 'bond-test-multi/t3', state: 'live', labels: { 'bond.branch': 'feat/multi' } },
        { machine: 'bond-test-multi', argv: [], cwd: '', address: 'bond-test-multi/t4', state: 'live', labels: { 'bond.branch': 'feat/multi' } }
      );

      // Make terminal t3 fail on sendText, while t2 and t4 succeed
      const sentAddresses: string[] = [];
      let dockerExecCalls = 0;
      docker.exec = async () => {
        dockerExecCalls++;
        return { stdout: '', stderr: '', exitCode: 0 };
      };

      hcClient.sendText = async (address: string, _text: string) => {
        sentAddresses.push(address);
        if (address === 'bond-test-multi/t3') {
          throw new Error('connection reset by peer');
        }
      };

      // nudgeRun in running state routes to messageTeam
      await assert.rejects(
        async () => {
          await orchestrator.nudgeRun(run.id, 'Hello workers');
        },
        (err: unknown) => {
          assert.ok(err instanceof ValidationError, 'Should throw ValidationError');
          assert.match((err as Error).message, /bond-test-multi\/t3/);
          assert.match((err as Error).message, /connection reset by peer/);
          return true;
        }
      );

      // Verify each non-failing terminal received the message exactly once
      assert.deepStrictEqual(sentAddresses, [
        'bond-test-multi/t2',
        'bond-test-multi/t3',
        'bond-test-multi/t4',
      ]);
      // Verify docker exec fallback was NEVER called (no message duplication)
      assert.strictEqual(dockerExecCalls, 0, 'Must not duplicate messages via docker exec fallback');
    });
  });

  describe('Criterion 3: getMachineTerminals obtiene estado con hc ls --json sin hc get por terminal', () => {
    it('obtains terminal details directly from hc ls --json without getTerminal calls when ls provides them', async () => {
      const hcClient = new FakeHcClient();
      const machine = 'bond-ls-test';
      hcClient.terminals.push(
        {
          machine,
          argv: ['pi'],
          cwd: '/workspace/hub/repos/repo-a',
          address: `${machine}/t1`,
          name: 'hub-leader',
          labels: { 'herdr.space': 's1', 'herdr.tab': 't1' },
          state: 'live',
          status: 'working',
          turn: 3,
        },
        {
          machine,
          argv: ['pi'],
          cwd: '/workspace/hub/repos/repo-b',
          address: `${machine}/t2`,
          name: 'repo-b',
          labels: { 'bond.branch': 'feat/test', 'bond.repo': 'repos/repo-b' },
          state: 'live',
          status: 'idle',
          turn: 1,
        }
      );

      hcClient.getTerminalCallCount = 0;
      const details = await hcClient.getMachineTerminals(machine);

      assert.strictEqual(details.length, 2);
      assert.strictEqual(details[0].address, `${machine}/t1`);
      assert.strictEqual(details[0].status, 'working');
      assert.strictEqual(details[0].turn, 3);
      assert.strictEqual(details[1].address, `${machine}/t2`);
      assert.strictEqual(details[1].status, 'idle');
      assert.strictEqual(details[1].turn, 1);

      // Critical: zero getTerminal calls because ls had status and labels
      assert.strictEqual(hcClient.getTerminalCallCount, 0, 'Must not call getTerminal when ls provides details');
    });

    it('falls back to getTerminal when ls is missing status or labels (salvo que falte el dato)', async () => {
      const hcClient = new FakeHcClient();
      const machine = 'bond-fallback-test';
      // listTerminals returns a terminal lacking status and labels (as older/bare hc ls might)
      hcClient.listTerminals = async (_m?: string) => [
        {
          address: `${machine}/t1`,
          name: 'hub-leader',
          cwd: '/workspace/hub',
          state: 'live',
          status: undefined,
          exit_code: null,
          turn: 0,
          labels: undefined,
          agent: 'hub-leader',
        },
      ];
      // But terminalStates (what getTerminal returns) has them
      hcClient.terminalStates.set(`${machine}/t1`, {
        status: 'working',
        labels: { 'herdr.space': 's1' },
      });

      hcClient.getTerminalCallCount = 0;
      const details = await hcClient.getMachineTerminals(machine);

      assert.strictEqual(details.length, 1);
      assert.strictEqual(details[0].status, 'working');
      assert.strictEqual(details[0].labels?.['herdr.space'], 's1');
      assert.strictEqual(hcClient.getTerminalCallCount, 1, 'Calls getTerminal when data is missing from ls');
    });
  });

  describe('Criterion 4: La interfaz nunca imprime idle-waiting y muestra texto en español coherente', () => {
    it('getRunTeamStatus produces "en espera" instead of synthetic "idle-waiting" when leader is waiting', async () => {
      const { orchestrator, ticketRepo, runRepo, hcClient } = setup();

      const ticket = ticketRepo.create({
        title: 'Hub Leader Waiting Status',
        repos: [{ url: 'https://github.com/org/r1' }, { url: 'https://github.com/org/r2' }],
        team_engine: 'hc',
        target_branch: 'feat/waiting',
      });
      const run = orchestrator.createRun(ticket.id);
      runRepo.update(run.id, {
        state: 'waiting',
        container_name: 'test-ctr',
        hc_machine: 'bond-test-waiting',
        hc_terminal: 'bond-test-waiting/t1',
      });

      // Leader terminal with status idle and turn > 0 (waiting for input)
      hcClient.terminals.push({
        machine: 'bond-test-waiting',
        argv: ['pi'],
        cwd: '/workspace/hub',
        address: 'bond-test-waiting/t1',
        name: 'hub-leader',
        labels: { 'herdr.space': 's1', 'herdr.tab': 't1' },
        state: 'live',
        status: 'idle',
        turn: 2,
      });

      const teamStatus = await orchestrator.getRunTeamStatus(run.id);
      assert.strictEqual(teamStatus.length, 1);
      assert.strictEqual(teamStatus[0].repo, 'orquestador');
      assert.strictEqual(teamStatus[0].state, 'bloqueado');
      assert.strictEqual(teamStatus[0].agent?.status, 'en espera');
      assert.notStrictEqual(teamStatus[0].agent?.status, 'idle-waiting', 'Must never be synthetic idle-waiting');
    });

    it('agents panel model and board card model format as "En espera" and never output "idle-waiting"', () => {
      // 1. Agents model
      const sections = agentsModel.buildAgentsSections(
        [{ id: 'run-1', ticket_id: 't-1', state: 'waiting' }],
        [{ id: 't-1', title: 'Task 1', mode: 'hub' }],
        'run-1',
        {
          'run-1': [
            {
              repo: 'orquestador',
              state: 'bloqueado',
              agent: { name: 'hub leader', status: 'en espera' },
            },
            {
              repo: 'orquestador-legacy',
              state: 'bloqueado',
              agent: { name: 'hub leader', status: 'idle-waiting' },
            },
          ],
        }
      );

      assert.strictEqual(sections[0].rows[0].agentStatus, 'en espera');
      assert.strictEqual(sections[0].rows[0].style.label, 'En espera');
      assert.strictEqual(sections[0].rows[0].style.icon, '⏳');

      // Legacy fallback also formats cleanly as en espera
      assert.strictEqual(sections[0].rows[1].agentStatus, 'en espera');
      assert.strictEqual(sections[0].rows[1].style.label, 'En espera');

      // 2. Board card label
      const label1 = boardModel.agentStateLabel({ state: 'waiting' }, { status: 'en espera' });
      assert.strictEqual(label1, 'agente: en espera');

      const labelLegacy = boardModel.agentStateLabel({ state: 'waiting' }, { status: 'idle-waiting' });
      assert.strictEqual(labelLegacy, 'agente: en espera');
      assert.ok(!labelLegacy.includes('idle-waiting'));
    });
  });

  describe('Criterion 5: El campo «Motor de equipo» solo aparece en tickets de modo hub', () => {
    it('validateNewTicket ignores team_engine when mode is repo', () => {
      const baseForm = {
        title: 'Single Repo Ticket',
        agent: 'pi',
        base: 'main',
        budget: '10',
        timeout: '30',
      };

      // In repo mode: team_engine is stripped
      const resRepo = boardModel.validateNewTicket({
        ...baseForm,
        mode: 'repo',
        repo: 'https://github.com/org/single.git',
        team_engine: 'hc',
      });
      assert.strictEqual(resRepo.ok, true);
      assert.strictEqual(resRepo.body.team_engine, undefined, 'team_engine must not be present on repo mode tickets');

      // In hub mode: team_engine is preserved
      const resHub = boardModel.validateNewTicket({
        ...baseForm,
        mode: 'hub',
        hub: 'https://github.com/org/hub.git',
        team_engine: 'herdr',
      });
      assert.strictEqual(resHub.ok, true);
      assert.strictEqual(resHub.body.team_engine, 'herdr', 'team_engine is preserved on hub tickets');

      // In list mode: team_engine is preserved
      const resList = boardModel.validateNewTicket({
        ...baseForm,
        mode: 'list',
        repos: 'https://github.com/org/r1.git\nhttps://github.com/org/r2.git',
        team_engine: 'hc',
      });
      assert.strictEqual(resList.ok, true);
      assert.strictEqual(resList.body.team_engine, 'hc', 'team_engine is preserved on list tickets');
    });
  });

  describe('Criterion 6: M-3 de P7 fallback de launchTeam no compite con líder y restoreDefaultAgent no compite', () => {
    it('isBondTeamArgv (A-1): leader argv with orchestrator prompt does not match, but real bond team does', () => {
      // 1. Leader process: started with `exec pi "$(cat prompt)"` where prompt text
      // mentions `bond team '<branch>'` instructions. Must NOT count as running bond team.
      const leaderPrompt = [
        'You are the hub orchestrator agent for this ticket.',
        'Ticket story: Improve team reliability',
        'Instructions:',
        '1. Open the work team by running:',
        "   bond team 'feat/branch' --repos repo-a,repo-b --no-table",
        '2. Distribute tasks using bond team prompt',
        "3. Coordinate repo agents via 'bond team status'",
      ].join('\n\n');

      const leaderArgvDirect = ['pi', leaderPrompt];
      assert.strictEqual(isBondTeamArgv(leaderArgvDirect), false, 'Leader argv with prompt text must not match');

      const leaderArgvNode = ['node', '/usr/local/bin/pi', leaderPrompt];
      assert.strictEqual(isBondTeamArgv(leaderArgvNode), false, 'Node-wrapped leader argv must not match');

      // 2. Real bond team invocations:
      // a) Direct binary
      assert.strictEqual(isBondTeamArgv(['bond', 'team', 'feat/branch']), true, 'Direct bond team must match');
      assert.strictEqual(isBondTeamArgv(['/usr/local/bin/bond', 'team', 'feat/branch', '--engine', 'hc']), true);
      // b) Node-invoked script (as installed globally via npm in runner/Dockerfile)
      assert.strictEqual(isBondTeamArgv(['node', '/usr/local/bin/bond', 'team', 'feat/branch']), true, 'Node-invoked bond team must match');
      assert.strictEqual(isBondTeamArgv(['node', '/usr/local/lib/node_modules/@jmanuelcorral/bond/bin/bond', 'team', 'feat/branch']), true);
      // c) bond.js / bond.mjs variant
      assert.strictEqual(isBondTeamArgv(['node', '/usr/local/bin/bond.js', 'team', 'feat/branch']), true);
      // d) bond-team binary variant
      assert.strictEqual(isBondTeamArgv(['bond-team', 'feat/branch']), true);
      assert.strictEqual(isBondTeamArgv(['/usr/local/bin/bond-team', 'feat/branch']), true);

      // 3. Negative controls: other processes
      assert.strictEqual(isBondTeamArgv(['node', 'server.js']), false);
      assert.strictEqual(isBondTeamArgv(['sh', '-c', 'echo hello']), false);
      assert.strictEqual(isBondTeamArgv(['node', '/usr/local/bin/bond', 'status']), false);
    });

    it('isTeamCommandRunning (M-2): fails open on docker execution errors instead of throwing', async () => {
      const { docker, hcClient } = setup();
      const machine = 'bond-failopen-test';
      await hcClient.addMachine(machine, 'test-ctr');

      // Docker client rejects with timeout or daemon error
      docker.exec = async () => {
        throw new Error('docker exec timed out after 5000ms');
      };

      const session = new HubSession(docker, 'test-ctr', hcClient, machine);
      const isRunning = await session.isTeamCommandRunning();
      assert.strictEqual(isRunning, false, 'Must fail-open (return false) on docker errors');
    });

    it('does not run fallback bond team while leader is currently running bond team', async () => {
      const { docker, hcClient } = setup();
      const machine = 'bond-compete-test';
      await hcClient.addMachine(machine, 'test-ctr');

      const executedCommands: string[][] = [];
      let isBondTeamProcessRunning = true;

      docker.exec = async (_ctr, cmd) => {
        executedCommands.push(cmd);
        const cmdStr = cmd.join(' ');
        if (cmdStr.includes('CHECK_TEAM_RUNNING') || cmdStr.includes('/proc') || cmdStr.includes('node -e')) {
          return {
            stdout: isBondTeamProcessRunning ? 'running\n' : '',
            stderr: '',
            exitCode: isBondTeamProcessRunning ? 0 : 1,
          };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      docker.injectStdin = async () => ({ stdout: '', stderr: '', exitCode: 0 });

      const session = new HubSession(docker, 'test-ctr', hcClient, machine);

      let teamOpenChecks = 0;
      session.teamOpen = async () => {
        teamOpenChecks++;
        // On 2nd check, simulate leader finished opening team
        if (teamOpenChecks >= 2) {
          isBondTeamProcessRunning = false;
          return true;
        }
        return false;
      };

      const ticket = {
        title: 'Hub Ticket',
        target_branch: 'feat/compete',
        agent: 'pi',
        repos: [{ path: 'repos/repo-a' }],
        team_engine: 'hc' as const,
      };

      const terminal = await session.launchTeam(
        hcClient,
        machine,
        ticket as any,
        [{ name: 'repo-a', path: 'repos/repo-a', url: 'https://github.com/o/ra.git', base: 'main', link: 'symlink' }],
        { waitMs: 100, pollMs: 10 }
      );

      assert.ok(terminal);

      // Verify that the fallback bond team command was NEVER executed because leader was running it
      const fallbackExecuted = executedCommands.some((cmd) =>
        cmd.some((c) => String(c).includes('bond team \'feat/compete\'') || String(c).includes('bond team feat/compete'))
      );
      assert.strictEqual(fallbackExecuted, false, 'Fallback bond team must not execute while leader is running it');
    });

    it('waits for bond team command to finish before executing restoreDefaultAgent', async () => {
      const { docker, hcClient } = setup();
      const machine = 'bond-restore-compete-test';
      await hcClient.addMachine(machine, 'test-ctr');

      const callOrder: string[] = [];
      let processChecks = 0;

      docker.exec = async (_ctr, cmd) => {
        const cmdStr = cmd.join(' ');
        if (cmdStr.includes('CHECK_TEAM_RUNNING') || cmdStr.includes('/proc') || cmdStr.includes('node -e')) {
          processChecks++;
          const running = processChecks <= 2;
          callOrder.push(`procCheck:running=${running}`);
          return {
            stdout: running ? 'running\n' : '',
            stderr: '',
            exitCode: running ? 0 : 1,
          };
        }
        if (cmdStr.includes('mv -f') && cmdStr.includes('bond-app-orig')) {
          callOrder.push('restoreDefaultAgent');
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      docker.injectStdin = async () => ({ stdout: '', stderr: '', exitCode: 0 });

      const session = new HubSession(docker, 'test-ctr', hcClient, machine);
      session.teamOpen = async () => true;

      const ticket = {
        title: 'Hub Ticket Restore',
        target_branch: 'feat/restore',
        agent: 'pi',
        repos: [{ path: 'repos/repo-a' }],
        team_engine: 'hc' as const,
      };

      await session.launchTeam(
        hcClient,
        machine,
        ticket as any,
        [{ name: 'repo-a', path: 'repos/repo-a', url: 'https://github.com/o/ra.git', base: 'main', link: 'symlink' }],
        { waitMs: 50, pollMs: 10 }
      );

      // Verify restoreDefaultAgent occurred AFTER procCheck reported running=false
      const restoreIdx = callOrder.indexOf('restoreDefaultAgent');
      assert.ok(restoreIdx >= 0, 'restoreDefaultAgent must be called');
      const lastCheckBeforeRestore = callOrder.slice(0, restoreIdx).filter((c) => c.startsWith('procCheck:')).pop();
      assert.strictEqual(lastCheckBeforeRestore, 'procCheck:running=false', 'restoreDefaultAgent must only run after bond team has stopped');
    });
  });
});
