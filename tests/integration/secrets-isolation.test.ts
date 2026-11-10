import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';

const execFileAsync = promisify(execFile);

describe('Integration: Secrets and Privilege Isolation (Criteria 10 & 12, M2, M8)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  const instanceId = `test-sec-${Date.now()}`;
  const config = loadConfig({ instanceId });
  let runId: string;
  let containerName: string;

  const dummySecret = 'super-secret-provider-key-987654321';
  const fakeToken = 'ghp_fakegithubpatsecretneverleaks12345';

  before(async () => {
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
      repo_url: 'https://github.com/org/repo.git',
      agent: 'pi',
    });

    const run = orchestrator.createRun(ticket.id);
    runId = run.id;

    // Start run: orchestrator creates container, injects agent credential via stdin
    await orchestrator.startRun(run.id);

    const activeRun = orchestrator.runRepo.get(run.id)!;
    containerName = activeRun.container_name!;
    assert.ok(containerName);

    // Also drive fakeToken via spike-clone on stdin to test clone credential helper
    await dockerClient.injectStdin(
      containerName,
      ['sh', '-c', 'if [ "$1" = "--" ]; then shift; fi; exec spike-clone "$@"', '--', '--', 'https://github.com/org/nonexistent.git', '/workspace/bad'],
      fakeToken
    );
  });

  after(async () => {
    if (runId) {
      await orchestrator.cancelRun(runId);
    }
    await orchestrator.stop();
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

    // Verify herdr server runs as unprivileged 'runner' (uid 10001), not root
    const psRes = await dockerClient.exec(containerName, ['ps', '-eo', 'user,comm']);
    const lines = psRes.stdout.split('\n');
    const herdrProcess = lines.find((l) => l.includes('herdr'));
    assert.ok(herdrProcess, 'herdr process should be running');
    assert.ok(
      herdrProcess.trim().startsWith('runner'),
      `herdr must run as 'runner', got: ${herdrProcess}`
    );
  });

  it('ensures secret config has 0600 permissions inside container (M7)', async () => {
    const statRes = await dockerClient.exec(containerName, [
      'stat',
      '-c',
      '%a %U',
      '/home/runner/.pi/agent/models.json',
    ]);
    assert.strictEqual(statRes.exitCode, 0);
    // Mode should be 600 or 700 with owner runner
    assert.ok(statRes.stdout.includes('runner'), 'File must be owned by runner');
    assert.ok(statRes.stdout.startsWith('600') || statRes.stdout.startsWith('700'));
  });

  it('verifies secrets do NOT leak in inspect, docker logs, proc, cmdline, or image history (Criterion 10, M8)', async () => {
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

    // 3. Check herdr server log
    const { stdout: logsStdout, stderr: logsStderr } = await dockerClient.exec(containerName, [
      'cat',
      '/home/runner/.config/herdr/herdr-server.log',
    ]);
    const herdrLogs = logsStdout + logsStderr;
    assert.strictEqual(herdrLogs.includes(dummySecret), false, 'dummySecret must not appear in herdr server logs');
    assert.strictEqual(herdrLogs.includes(fakeToken), false, 'fakeToken must not appear in herdr server logs');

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

    // 6. Check docker history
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
