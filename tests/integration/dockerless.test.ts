import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config.ts';
import { Orchestrator, ValidationError } from '../../src/core/orchestrator.ts';
import { initDatabase } from '../../src/db/database.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import type { Run, Ticket } from '../../src/types.ts';
import { createServer } from '../../src/server/app.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { useHcSandbox, sandboxMachines } from '../helpers/hc-sandbox.ts';

const sandbox = useHcSandbox();
after(() => sandbox.cleanup());

it('creates, launches, reconciles and cancels a Dockerless ticket through the API', async (t) => {
  // Ensure the relaunch availability probe finds a test executable even on CI.
  const previousPath = process.env.PATH;
  const bin = path.join(sandbox.root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  const workspace = path.join(sandbox.root, 'local workspace');
  fs.mkdirSync(workspace);
  const db = initDatabase(':memory:');
  const dockerCalls: string[] = [];
  let dockerAvailable = false;
  const docker = new Proxy(new DockerClient(), {
    get(_target, property) {
      return async () => {
        if (dockerAvailable && ['listManagedContainers', 'listManagedNetworks', 'listManagedVolumes'].includes(String(property))) {
          return [];
        }
        dockerCalls.push(String(property));
        throw new Error('Docker is unavailable');
      };
    },
  });
  const config = loadConfig({
    dataDir: sandbox.root,
    agentCommand: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
  });
  const orchestrator = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), docker, config,
  );
  const server = createServer(orchestrator);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const request = (route: string, method: string, body?: object) => fetch(
      `http://127.0.0.1:${address.port}/api/v1${route}`, {
        method,
        headers: { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );

    const invalid = await request('/tickets', 'POST', { title: 'Local', host_path: 'relative/path' });
    assert.equal(invalid.status, 400, await invalid.text());

    const created = await request('/tickets', 'POST', { title: 'Local', host_path: workspace, story: 'Test' });
    assert.equal(created.status, 201);
    const ticket = await created.json() as Ticket;
    assert.equal(ticket.host_path, workspace);

    const initialMachines = await sandboxMachines(sandbox);
    const runCreated = await request('/runs', 'POST', { ticket_id: ticket.id });
    assert.equal(runCreated.status, 201);
    const initialRun = await runCreated.json() as Run;
    const started = await request(`/runs/${initialRun.id}/start`, 'POST', {});
    const run = await started.json() as Run;
    assert.equal(started.status, 200, JSON.stringify(run));
    assert.equal(run.state, 'running');
    assert.equal(run.hc_machine, undefined);
    assert.equal(run.container_name, undefined);
    assert.ok(run.hc_terminal);
    assert.deepEqual(await sandboxMachines(sandbox), initialMachines);
    const [terminal] = await orchestrator.getRunTerminals(run.id);
    assert.equal(terminal.address, run.hc_terminal);
    assert.equal(terminal.cwd, workspace);
    assert.deepEqual(dockerCalls, []);

    const reconciled = await orchestrator.reconcile();
    assert.deepEqual(reconciled.runsMarkedFailed, []);
    assert.deepEqual(dockerCalls.splice(0), ['listManagedContainers']);
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'running');

    dockerAvailable = true;
    await orchestrator.reconcile({ boot: false });
    await orchestrator.reconcile({ boot: false });
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'running');

    // hc ls omits labels in the real core. Exercise the wire path and the actual parent.
    const action = {
      kind: 'delegate', run_id: run.id, reason: 'Design review',
      params: { name: 'codex-design', agent: 'codex', message: 'Review the design' },
    };
    const propose = async () => {
      const response = await request('/supervisor/actions', 'POST', action);
      const text = await response.text();
      assert.equal(response.status, 201, text);
      const pending = JSON.parse(text);
      assert.equal(pending.status, 'pending');
      return async () => {
        const approved = await request(`/supervisor/actions/${pending.id}/approve`, 'POST', {});
        assert.equal(approved.status, 200);
        return await approved.json() as { status: string; result: { terminal: string; parent: string } };
      };
    };
    assert.equal((await request('/supervisor/settings', 'PUT', { yolo: true })).status, 200);
    for (const bad of [{ parent: 't55' }, { cwd: '/' }, { name: 'gru' }, { agent: 'sh' }, { message: '' }]) {
      await assert.rejects(orchestrator.delegateAgent(run.id, { ...action.params, ...bad }), ValidationError);
      const invalid = await request('/supervisor/actions', 'POST', { ...action, params: { ...action.params, ...bad } });
      assert.equal(invalid.status, 400, JSON.stringify(bad));
    }
    const approve = await propose();
    assert.equal((await orchestrator.getRunTerminals(run.id)).length, 1);
    const unrelated = await orchestrator.hcClient.startTerminal(
      null, config.agentCommand!, workspace, 'unrelated', { 'bond.run': 'other-run' },
    );
    await assert.rejects(orchestrator.relaunchOptions(run.id, 'unrelated'), /No delegate/);
    const approved = await approve();
    assert.equal(approved.status, 'executed', JSON.stringify(approved));
    const child = approved.result.terminal;
    const detail = await orchestrator.hcClient.getTerminal(child);
    assert.equal(detail.parent, run.hc_terminal);
    assert.equal(detail.cwd, workspace);
    assert.equal(detail.labels?.['bond.run'], run.id);
    assert.equal(orchestrator.runRepo.get(run.id)?.hc_terminal, run.hc_terminal);
    const terms = await orchestrator.getRunTerminals(run.id);
    assert.ok(!terms.some(t => t.address === unrelated));
    assert.deepEqual(terms.filter((t) => t.address === child).map((t) => t.agent), ['codex']);
    const team = await orchestrator.getRunTeamStatus(run.id);
    assert.deepEqual(team.filter((r) => r.agent?.pane === child).map((r) => r.agent?.kind), ['codex']);
    await assert.rejects(orchestrator.delegateAgent(run.id, action.params), /already exists/);
    const duplicate = await propose();
    assert.equal((await duplicate()).status, 'failed', 'cannot duplicate a live delegate');
    await assert.rejects(orchestrator.relaunchOptions(run.id, 'unknown'), /No delegate/);
    assert.equal((await sandbox.hc(['kill', child, '--json'])).code, 0);
    const closed = await orchestrator.getClosedAgents(run.id);
    assert.ok(closed.some((c) => c.name === action.params.name), JSON.stringify(closed));
    const relaunched = await orchestrator.relaunchAgent(run.id, action.params.name, {
      agent: 'codex', handoff: 'Continue the review',
    });
    assert.equal(relaunched.hc_terminal, run.hc_terminal);
    assert.equal(relaunched.agent_override, run.agent_override);
    const replacement = (await orchestrator.getRunTerminals(run.id)).find((t) => t.name === action.params.name);
    assert.ok(replacement);
    assert.notEqual(replacement.address, child);
    assert.equal((await orchestrator.hcClient.getTerminal(replacement.address)).parent, run.hc_terminal);
    const stale = await propose();

    const cancelled = await request(`/runs/${run.id}/cancel`, 'POST', {});
    assert.equal(cancelled.status, 200, await cancelled.text());
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'failed');
    assert.equal(orchestrator.runRepo.get(run.id)?.hc_terminal, undefined);
    assert.notEqual((await sandbox.hc(['get', run.hc_terminal, '--json'])).code, 0);
    assert.notEqual((await sandbox.hc(['get', child, '--json'])).code, 0);
    assert.notEqual((await sandbox.hc(['get', replacement.address, '--json'])).code, 0);
    assert.equal((await stale()).status, 'failed', 'a cancelled run cannot receive new work');
    await assert.rejects(orchestrator.delegateAgent(run.id, action.params), /active run/);
    assert.equal((await orchestrator.hcClient.getTerminal(unrelated)).state, 'live');
    await orchestrator.hcClient.killTerminal(unrelated);
    assert.equal(fs.statSync(workspace).isDirectory(), true);
    assert.deepEqual(dockerCalls, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

it('a Dockerless run survives a machine reboot as waiting and relaunches its agent with a handoff', async (t) => {
  const workspace = path.join(sandbox.root, 'reboot workspace');
  fs.mkdirSync(workspace);
  const db = initDatabase(':memory:');
  const docker = new Proxy(new DockerClient(), {
    get(_target, property) {
      return async () => {
        throw new Error('Docker is unavailable');
      };
    },
  });
  const config = loadConfig({
    dataDir: sandbox.root,
    agentCommand: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
  });
  const orchestrator = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), docker, config,
  );
  const server = createServer(orchestrator);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const request = (route: string, method: string, body?: object) => fetch(
      `http://127.0.0.1:${address.port}/api/v1${route}`, {
        method,
        headers: { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }
    );

    const created = await request('/tickets', 'POST', { title: 'Reboot', host_path: workspace, story: 'Test' });
    assert.equal(created.status, 201);
    const ticket = await created.json() as Ticket;
    const runCreated = await request('/runs', 'POST', { ticket_id: ticket.id });
    assert.equal(runCreated.status, 201);
    const started = await request(`/runs/${(await runCreated.json() as Run).id}/start`, 'POST', {});
    assert.equal(started.status, 200);
    const run = await started.json() as Run;
    assert.equal(run.state, 'running');
    assert.ok(run.hc_terminal);

    // The machine restarted under the run: its last activity is before this boot and the
    // shutdown took its terminal down (the record stays, finished — like `hc ls --all` shows).
    const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 10 * 60_000).toISOString();
    orchestrator.runRepo.update(run.id, { last_active_at: beforeBoot });
    const killed = await sandbox.hc(['kill', run.hc_terminal, '--json']);
    assert.equal(killed.code, 0, killed.stderr);

    const reconciled = await orchestrator.reconcile({ boot: false });
    assert.deepEqual(reconciled.runsMarkedFailed, []);
    assert.deepEqual(reconciled.runsMarkedReboot, [run.id]);
    const after = orchestrator.runRepo.get(run.id);
    assert.equal(after?.state, 'waiting');
    assert.match(after?.failure_reason ?? '', /se reinició/);
    assert.equal(ticketRepoStatus(orchestrator, ticket.id), 'waiting');

    // The person relaunches the agent: the run's terminal, with a handoff, in the same folder.
    const name = 'gru';
    const closed = await orchestrator.getClosedAgents(run.id);
    assert.ok(closed.some((c) => c.name === name), JSON.stringify(closed));
    const options = await request(`/runs/${run.id}/agents/${encodeURIComponent(name)}/relaunch`, 'GET');
    const optionsText = await options.text();
    assert.equal(options.status, 200, optionsText);
    const preview = JSON.parse(optionsText) as { from: string; cwd: string; agents: Array<{ agent: string; available: boolean; reason?: string }> };
    assert.equal(preview.cwd, workspace);
    const pick = preview.agents.find((a) => a.available);
    if (!pick) {
      t.skip('no agent installed on this computer to relaunch with');
      return;
    }
    const relaunched = await request(`/runs/${run.id}/agents/${encodeURIComponent(name)}/relaunch`, 'POST', {
      agent: pick.agent,
      handoff: 'Traspaso de prueba: continúa desde aquí.',
    });
    const relaunchedText = await relaunched.text();
    assert.equal(relaunched.status, 200, relaunchedText);
    const fresh = JSON.parse(relaunchedText) as Run;
    assert.equal(fresh.state, 'running');
    assert.ok(fresh.hc_terminal && fresh.hc_terminal !== run.hc_terminal);
    const term = await orchestrator.hcClient.getTerminal(fresh.hc_terminal);
    assert.equal(term.state, 'live');
    assert.equal(term.cwd, workspace);
    assert.equal(term.labels?.['bond.run'], run.id);
    const handoffDir = path.join(sandbox.root, 'runs', run.id, '.bond-app', 'handoff');
    const handoffs = fs.readdirSync(handoffDir);
    assert.equal(handoffs.length, 1);
    assert.match(fs.readFileSync(path.join(handoffDir, handoffs[0]), 'utf8'), /Traspaso de prueba/);

    const cancelled = await request(`/runs/${run.id}/cancel`, 'POST', {});
    assert.equal(cancelled.status, 200, await cancelled.text());
    assert.equal(orchestrator.runRepo.get(run.id)?.state, 'failed');
    assert.equal(fs.statSync(workspace).isDirectory(), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

function ticketRepoStatus(orchestrator: Orchestrator, ticketId: string): string | undefined {
  return orchestrator.ticketRepo.get(ticketId)?.status;
}

it('a folder loop uses the live Gru and member shells, waits for manual delivery and cleans its channel', { timeout: 35000 }, async () => {
  const workspace = path.join(sandbox.root, 'loop workspace');
  const plans = path.join(workspace, 'docs', 'plans');
  fs.mkdirSync(plans, { recursive: true });
  fs.writeFileSync(path.join(plans, 'design.md'), '# Design');
  const db = initDatabase(':memory:');
  const dockerCalls: string[] = [];
  const docker = new Proxy(new DockerClient(), {
    get(_target, property) {
      return async () => { dockerCalls.push(String(property)); throw new Error('No Docker'); };
    },
  });
  // Keep the original terminal alive across loop start/stop. Each command runs as a
  // separate shell tool call, with the environment inherited by that terminal.
  const agent = [
    'name=${BOND_AGENT#*/}',
    'echo "$HC_TERMINAL_ID" > "$name.id"',
    'while true; do',
    '  if [ -f "$name.cmd" ]; then',
    '    mv "$name.cmd" "$name.work"',
    '    bash "$name.work" > "$name.tmp" 2>&1',
    '    mv "$name.tmp" "$name.out"',
    '  fi',
    '  sleep 0.05',
    'done',
  ].join('\n');
  const o = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), docker,
    loadConfig({ dataDir: sandbox.root, agentCommand: ['sh', '-c', agent] }),
  );
  const ticket = o.ticketRepo.create({ title: 'Local', host_path: workspace, loop: { enabled: true, max_iterations: 1 } });
  const run = o.createRun(ticket.id);
  const layout = o.hostLayout(run.id);
  const command = async (name: string, text: string) => {
    const file = path.join(workspace, name);
    fs.writeFileSync(file + '.new', text);
    fs.renameSync(file + '.new', file + '.cmd');
    for (let i = 0; i < 120 && !fs.existsSync(file + '.out'); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const out = fs.readFileSync(file + '.out', 'utf8').trim();
    fs.unlinkSync(file + '.out');
    return out;
  };
  try {
    const started = await o.startRun(run.id);
    assert.equal(await command('gru', 'echo "$BOND_AGENT:$BOND_LOOP"'), 'pi/gru:');
    assert.equal(fs.readFileSync(path.join(workspace, 'gru.id'), 'utf8').trim(), started.hc_terminal);
    assert.deepEqual(await o.listLoopPlans(run.id), ['docs/plans/design.md']);
    await assert.rejects(o.startLoop(run.id, { mode: 'free', plan: '../unsafe.md' }), /docs\/plans/);
    const loop = await o.startLoop(run.id, { mode: 'free', plan: 'docs/plans/design.md', instructions: 'One review' });
    assert.equal(loop.loop_state, 'running');
    assert.equal(await command('gru', 'echo "$BOND_LOOP:$BOND_LOOP_ROLE:$BOND_LOOP_LOG"'), '1:lead:docs/loops/' + run.id + '.md');
    const delegate = await o.delegateAgent(run.id, { agent: 'pi', name: 'kevin', message: 'Test' });
    assert.equal(delegate.parent, started.hc_terminal);
    assert.equal(await command('kevin', 'echo "$BOND_AGENT:$BOND_LOOP_ROLE"'), 'pi/kevin:member');
    assert.match(await command('kevin', 'bond-app loop next --progress yes test'), /Solo gru/);
    const question = command('kevin', 'bond-app ask "Which version?"');
    for (let i = 0; i < 50 && !o['loopAsks'].get(run.id)?.pending.size; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.match(await command('gru', 'bond-app answer 1 "v2"'), /entregada/);
    assert.equal(await question, 'v2');
    assert.equal((await o.pauseLoop(run.id)).loop_state, 'paused');
    await o.messageLoop(run.id, 'Review v2');
    assert.equal((await o.resumeLoop(run.id)).loop_state, 'running');
    assert.match(await command('gru', 'bond-app loop next --progress yes done'), /Límite/);
    assert.equal(o.runRepo.get(run.id)?.loop_state, 'finishing');
    assert.match(await command('gru', 'bond-app loop finish --result pass --report "$BOND_LOOP_LOG"'), /carpeta local/);
    assert.equal(o.runRepo.get(run.id)?.loop_state, 'finished');
    assert.equal(o.runRepo.get(run.id)?.state, 'waiting');
    assert.equal(await command('gru', 'echo "$BOND_LOOP:$BOND_LOOP_ROLE"'), ':');
    const log = path.join(workspace, 'docs', 'loops', run.id + '.md');
    assert.match(fs.readFileSync(log, 'utf8'), /One review[\s\S]*Review v2/);
    assert.equal((await o.startLoop(run.id, { mode: 'free' })).state, 'running');
    assert.equal((await o.stopLoop(run.id)).loop_state, 'stopped');
    await o.cancelRun(run.id);
    assert.ok(!fs.existsSync(layout.chan));
    assert.ok(fs.existsSync(log));
    assert.deepEqual(dockerCalls, []);
  } finally {
    await o.stop();
    db.close();
  }
});

it('runs a supervised phase through real worker terminals and keeps Gru while awaiting acceptance', { timeout: 35000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  const workspace = path.join(sandbox.root, 'supervised workspace');
  fs.mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  const db = initDatabase(':memory:');
  const agent = [
    'sleep 2',
    'case "$BOND_AGENT" in',
    '  */dev-*) echo hello > feature && git add feature && git commit -m feature && bond-app loop submit "$(git rev-parse HEAD)" "tests passed" ;;',
    '  */rev-*) test -s feature && bond-app loop review approve "$(git rev-parse HEAD)" "verified" ;;',
    'esac',
    'exec sleep 60',
  ].join('\n');
  const o = new Orchestrator(
    new TicketRepository(db), new RunRepository(db), new SettingsRepository(db),
    new EventBus(new EventRepository(db)), new DockerClient(),
    loadConfig({ dataDir: sandbox.root, agentCommand: ['sh', '-ec', agent] }),
  );
  const ticket = o.ticketRepo.create({ title: 'Supervised', host_path: workspace, loop: { enabled: true, max_iterations: 1 } });
  const run = o.createRun(ticket.id);
  try {
    const started = await o.startRun(run.id);
    await o.startLoop(run.id, { verify: 'test -s feature' });
    for (let i = 0; i < 160 && o.runRepo.get(run.id)?.loop_state === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const result = o.runRepo.get(run.id)!;
    assert.equal(result.loop_state, 'finished', JSON.stringify(result.loop_config));
    assert.equal(result.loop_config?.supervised?.acceptance, 'pending');
    assert.equal(git('show', ticket.target_branch + ':feature'), 'hello');
    assert.equal(git('branch', '--show-current'), 'main');
    for (let i = 0; i < 80 && git('worktree', 'list', '--porcelain').includes('detached'); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(git('worktree', 'list').split('\n').length, 1);
    assert.deepEqual((await o.getRunTerminals(run.id)).map(t => t.address), [started.hc_terminal]);
    await o.acceptLoop(run.id);
  } finally {
    await o.cancelRun(run.id);
    await o.stop();
    db.close();
  }
});
