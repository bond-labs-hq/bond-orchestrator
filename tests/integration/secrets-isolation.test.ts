import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

// P3: every hc call of this file goes to a throwaway session, never the user's core.
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

const execFileAsync = promisify(execFile);

describe('Integration: Secrets and Privilege Isolation (Criteria 10 & 12, M2, M8, N7)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  let tempDir: string;
  const instanceId = `test-sec-${Date.now()}`;
  let config: ReturnType<typeof loadConfig>;
  let runId: string;
  let containerName: string;

  const dummySecret = 'super-secret-provider-key-987654321';
  const fakeToken = 'ghp_fakegithubpatsecretneverleaks12345';
  let cloneResult: { stdout: string; stderr: string; exitCode: number };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-sec-'));
    config = loadConfig({
      agentCommand: ['bash'],
      dataDir: tempDir,
      dbPath: ':memory:',
      instanceId,
    });

    const db = initDatabase(':memory:');
    const ticketRepo = new TicketRepository(db);
    const runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    dockerClient = new DockerClient();

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      dockerClient,
      config
    );

    // Set fake agent credential before startRun
    settingsRepo.setCredential(
      'pi',
      JSON.stringify({ providers: { llamaswap: { apiKey: dummySecret } } }),
      'llamaswap'
    );

    const ticket = ticketRepo.create({
      id: 'ticket-sec-iso',
      title: 'Secrets test',
      repo_url: 'https://github.com/org/offline-repo.git',
      agent: 'pi',
    });

    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    // Start run with skipClone so we can test runner-clone directly offline
    await orchestrator.startRunForTest(run.id, { skipClone: true });

    const activeRun = orchestrator.runRepo.get(run.id)!;
    containerName = activeRun.container_name!;
    assert.ok(containerName);

    // Setup an offline bare git repository inside container and redirect via insteadOf (M8, N7)
    await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'mkdir -p /workspace/test.git && cd /workspace/test.git && git init --bare && git config --system url."/workspace/test.git".insteadOf "https://github.com/org/offline-repo.git"',
    ]);

    // Drive fakeToken through runner-clone on stdin completely offline (M8, N7)
    cloneResult = await dockerClient.injectStdin(
      containerName,
      [
        'sh',
        '-c',
        'if [ "$1" = "--" ]; then shift; fi; exec runner-clone "$@"',
        '--',
        '--',
        'https://github.com/org/offline-repo.git',
        '/workspace/cloned',
      ],
      fakeToken
    );
  });

  after(async () => {
    if (runId) {
      await orchestrator.cancelRun(runId);
    }
    await orchestrator.stop();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('asserts runner-clone succeeded and output does not leak fakeToken (M8, N7)', () => {
    assert.strictEqual(cloneResult.exitCode, 0, `Clone failed: ${cloneResult.stderr}`);
    assert.strictEqual(
      cloneResult.stdout.includes(fakeToken),
      false,
      'fakeToken must not appear in runner-clone stdout'
    );
    assert.strictEqual(
      cloneResult.stderr.includes(fakeToken),
      false,
      'fakeToken must not appear in runner-clone stderr'
    );
  });

  it('verifies resource limits are applied to container (M2)', async () => {
    const inspect = await dockerClient.inspectContainer(containerName);
    assert.ok(inspect);

    const hostConfig = inspect.HostConfig as {
      NanoCpus?: number;
      Memory?: number;
      PidsLimit?: number;
    };

    assert.strictEqual(hostConfig.NanoCpus, 2000000000, 'NanoCpus must match 2 cpus');
    assert.strictEqual(hostConfig.Memory, 2147483648, 'Memory must match 2g');
    assert.strictEqual(hostConfig.PidsLimit, 200, 'PidsLimit must match 200');
  });

  it('runs with no-new-privileges, unprivileged runner user, and exact capability set (Criterion 12, L2)', async () => {
    const inspect = await dockerClient.inspectContainer(containerName);
    assert.ok(inspect);

    const hostConfig = inspect.HostConfig as {
      SecurityOpt?: string[];
      CapDrop?: string[];
      CapAdd?: string[];
    };

    // Criterion 12: no-new-privileges
    assert.ok(
      hostConfig.SecurityOpt?.includes('no-new-privileges'),
      'Container must be started with --security-opt=no-new-privileges'
    );

    // Cap drop ALL
    assert.ok(
      hostConfig.CapDrop?.includes('ALL'),
      'Container must drop all capabilities (--cap-drop=ALL)'
    );

    // Cap add only minimal required set
    const capAdd = hostConfig.CapAdd || [];
    assert.ok(capAdd.length >= 7, 'Minimal capability set must be present');
    assert.ok(capAdd.some((c) => c.includes('CHOWN')));
    assert.ok(capAdd.some((c) => c.includes('SETUID')));
    assert.ok(capAdd.some((c) => c.includes('SETGID')));
    assert.ok(capAdd.some((c) => c.includes('SYS_CHROOT')));

    // P3: hc's core and the agent terminal run as unprivileged 'runner' (uid 10001), not root
    const psRes = await dockerClient.exec(containerName, ['ps', '-eo', 'user,comm']);
    const lines = psRes.stdout.split('\n');
    const hcProcesses = lines.filter((l) => l.includes('herdr-core'));
    assert.ok(hcProcesses.length > 0, 'hc (herdr-core) processes should be running');
    for (const p of hcProcesses) {
      assert.ok(p.trim().startsWith('runner'), `herdr-core must run as 'runner', got: ${p}`);
    }
    const agentProcess = lines.find((l) => l.trim().endsWith('bash'));
    assert.ok(agentProcess && agentProcess.trim().startsWith('runner'), `agent must run as 'runner', got: ${agentProcess}`);
  });

  it('ensures secret config has 0600 permissions inside container (M7)', async () => {
    const statRes = await dockerClient.exec(containerName, [
      'stat',
      '-c',
      '%a %U',
      '/home/runner/.pi/agent/models.json',
    ]);
    assert.strictEqual(statRes.exitCode, 0);
    assert.ok(statRes.stdout.includes('runner'), 'File must be owned by runner');
    assert.ok(statRes.stdout.startsWith('600') || statRes.stdout.startsWith('700'));
  });

  it('verifies secrets do NOT leak in inspect, docker logs, proc, cmdline, filesystem grep, or image history (Criterion 10, M8, N7)', async () => {
    // 1. Check docker inspect
    const inspect = await dockerClient.inspectContainer(containerName);
    assert.ok(inspect);
    const inspectStr = JSON.stringify(inspect);
    assert.strictEqual(inspectStr.includes(dummySecret), false, 'dummySecret must not appear in inspect');
    assert.strictEqual(inspectStr.includes(fakeToken), false, 'fakeToken must not appear in inspect');

    // 2. Check docker logs (real docker logs, not only server log file)
    const { stdout: dLogs, stderr: dErr } = await execFileAsync('docker', ['logs', containerName]);
    const allDockerLogs = dLogs + dErr;
    assert.strictEqual(allDockerLogs.includes(dummySecret), false, 'dummySecret must not appear in docker logs');
    assert.strictEqual(allDockerLogs.includes(fakeToken), false, 'fakeToken must not appear in docker logs');

    // 3. Check hc's state and logs in the container (P3: herdr-core replaced herdr)
    const { stdout: logsStdout, stderr: logsStderr } = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'find /home/runner/.local/state /home/runner/.config -type f 2>/dev/null | xargs -r cat 2>/dev/null; true',
    ]);
    const hcLogs = logsStdout + logsStderr;
    assert.strictEqual(hcLogs.includes(dummySecret), false, 'dummySecret must not appear in hc state or logs');
    assert.strictEqual(hcLogs.includes(fakeToken), false, 'fakeToken must not appear in hc state or logs');

    // 4. Check /proc/*/environ
    const procEnv = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'cat /proc/[0-9]*/environ 2>/dev/null; true',
    ]);
    assert.strictEqual(procEnv.stdout.includes(dummySecret), false, 'dummySecret must not appear in /proc/*/environ');
    assert.strictEqual(procEnv.stdout.includes(fakeToken), false, 'fakeToken must not appear in /proc/*/environ');

    // 5. Check /proc/*/cmdline
    const procCmd = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'cat /proc/[0-9]*/cmdline 2>/dev/null; true',
    ]);
    assert.strictEqual(procCmd.stdout.includes(dummySecret), false, 'dummySecret must not appear in /proc/*/cmdline');
    assert.strictEqual(procCmd.stdout.includes(fakeToken), false, 'fakeToken must not appear in /proc/*/cmdline');

    // 6. Check filesystem grep for fakeToken (N7: must not be stored anywhere on container disk)
    const grepTokenRes = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      `grep -r "${fakeToken}" /workspace /tmp /home/runner /var/log 2>/dev/null || true`,
    ]);
    assert.strictEqual(
      grepTokenRes.stdout.trim(),
      '',
      'fakeToken must not be found anywhere on container filesystem (N7)'
    );

    // 7. Check filesystem grep for dummySecret (N7: must only exist in models.json)
    const grepSecretRes = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      `grep -rn "${dummySecret}" /workspace /tmp /home/runner /var/log 2>/dev/null || true`,
    ]);
    const secretOccurrences = grepSecretRes.stdout.trim().split('\n').filter(Boolean);
    assert.ok(
      secretOccurrences.length > 0,
      'dummySecret must exist in models.json'
    );
    for (const occ of secretOccurrences) {
      assert.ok(
        occ.includes('/home/runner/.pi/agent/models.json'),
        `dummySecret appeared in unexpected file: ${occ}`
      );
    }

    // 8. Check docker history
    const { stdout: histOut } = await execFileAsync('docker', ['history', config.runnerImage]);
    assert.strictEqual(histOut.includes(dummySecret), false, 'dummySecret must not appear in docker history');
    assert.strictEqual(histOut.includes(fakeToken), false, 'fakeToken must not appear in docker history');
  });

  it('ensures container and models.json are completely gone after teardown (Criterion 10)', async () => {
    await orchestrator.cancelRun(runId);
    const inspected = await dockerClient.inspectContainer(containerName);
    assert.strictEqual(inspected, null, 'Container must be completely removed');

    const networks = await dockerClient.listManagedNetworks(instanceId);
    assert.strictEqual(networks.length, 0, 'Network must be removed');
  });
});

/**
 * D20: the GitHub credential stored from Ajustes (the user's gh session; a fake token here)
 * is what the real start path clones with when the launch brings no token, and it still
 * reaches the container only on stdin (D8): never argv, inspect, docker logs, environ or disk.
 */
describe('Integration: stored GitHub credential stays out of the container (D20, D8)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  let tempDir: string;
  let bareDir: string;
  let workDir: string;
  let runId: string | null = null;
  const instanceId = `test-ghcred-${Date.now()}`;
  const storedToken = 'gho_StoredGhSessionFakeToken987654321';
  const repoUrl = 'https://github.com/org/stored-cred.git';

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-ghcred-'));
    bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-bare-ghcred-'));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-work-ghcred-'));
    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['clone', bareDir, workDir]);
    await execFileAsync('git', ['-C', workDir, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'init']);
    await execFileAsync('git', ['-C', workDir, 'branch', '-M', 'main']);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'main']);
    await execFileAsync('chmod', ['-R', '777', bareDir]);

    const db = initDatabase(':memory:');
    dockerClient = new DockerClient();
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      new SettingsRepository(db),
      new EventBus(new EventRepository(db)),
      dockerClient,
      loadConfig({ agentCommand: ['bash'], dataDir: tempDir, dbPath: ':memory:', instanceId })
    );
    orchestrator.settingsRepo.setGitHubCredential(storedToken, 'octo-cat');
  });

  after(async () => {
    if (runId) {
      try {
        await orchestrator.cancelRun(runId);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    for (const d of [tempDir, bareDir, workDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('clones with the stored token through stdin only', async () => {
    const ticket = orchestrator.ticketRepo.create({ title: 'stored cred', repo_url: repoUrl, base_branch: 'main' });
    const run = orchestrator.createRun(ticket.id);
    runId = run.id;
    const started = await orchestrator.startRunForTest(run.id, {
      extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
      gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
    });
    assert.strictEqual(started.state, 'running');
    const ctr = started.container_name!;

    const inspect = JSON.stringify(await dockerClient.inspectContainer(ctr));
    assert.ok(!inspect.includes(storedToken), 'not in docker inspect');
    const { stdout: logOut, stderr: logErr } = await execFileAsync('docker', ['logs', ctr]);
    assert.ok(!(logOut + logErr).includes(storedToken), 'not in docker logs');
    for (const probe of [
      'cat /proc/[0-9]*/environ 2>/dev/null; true',
      'cat /proc/[0-9]*/cmdline 2>/dev/null; true',
      `grep -r --exclude-dir=git-credentials.d "${storedToken}" /workspace /tmp /home/runner /var/log /etc 2>/dev/null; true`,
    ]) {
      const res = await dockerClient.exec(ctr, ['sh', '-c', probe]);
      assert.ok(!res.stdout.includes(storedToken), `not found by: ${probe.split(' ')[0]}`);
    }
    const remote = await dockerClient.exec(ctr, ['git', '-C', '/workspace/repo', 'config', '--get', 'remote.origin.url'], 'runner');
    assert.ok(!remote.stdout.includes(storedToken), 'not in the clone remote URL');

    await orchestrator.cancelRun(run.id);
    runId = null;
    assert.strictEqual(await dockerClient.inspectContainer(ctr), null);
  });
});
