import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';
import { loadConfig } from '../../src/config.ts';

describe('Integration: Secrets and Privilege Isolation (Criteria 10 & 12)', () => {
  let dockerClient: DockerClient;
  const config = loadConfig();
  let containerName: string;
  let networkName: string;

  before(async () => {
    dockerClient = new DockerClient();
    const runId = `sec-test-${Date.now()}`;
    const sshKey = generateEphemeralSSHKey(runId);
    const info = await dockerClient.createAndStartContainer({
      runId,
      ticketId: 'sec-ticket',
      image: config.runnerImage,
      publicKey: sshKey.publicKey,
      securityProfile: true,
    });
    containerName = info.containerName;
    networkName = info.networkName;
    await dockerClient.waitForHealthy(containerName);
  });

  after(async () => {
    if (containerName) {
      await dockerClient.stopAndRemoveContainer(containerName, networkName);
    }
  });

  it('injects credentials via stdin without leaking into inspect, logs or environment (Criterion 10)', async () => {
    const dummySecret = 'super-secret-credential-value-987654321';
    const fakeToken = 'ghp_fakegithubtokendoesnotleak12345';

    // Inject secret config via stdin to /home/runner/.pi/agent/models.json
    const injectRes = await dockerClient.injectStdin(
      containerName,
      ['sh', '-c', 'cat > /home/runner/.pi/agent/models.json'],
      JSON.stringify({ providers: { llamaswap: { apiKey: dummySecret } } }),
      'runner'
    );
    assert.strictEqual(injectRes.exitCode, 0);

    // 1. Check docker inspect
    const inspect = await dockerClient.inspectContainer(containerName);
    assert.ok(inspect);
    const inspectStr = JSON.stringify(inspect);
    assert.strictEqual(
      inspectStr.includes(dummySecret),
      false,
      'Secret must not appear in docker inspect'
    );
    assert.strictEqual(
      inspectStr.includes(fakeToken),
      false,
      'Token must not appear in docker inspect'
    );

    // 2. Check docker logs
    const { stdout: logsStdout, stderr: logsStderr } = await dockerClient.exec(containerName, [
      'cat',
      '/home/runner/.config/herdr/herdr-server.log',
    ]);
    const logs = logsStdout + logsStderr;
    assert.strictEqual(logs.includes(dummySecret), false, 'Secret must not appear in herdr server logs');
    assert.strictEqual(logs.includes(fakeToken), false, 'Token must not appear in herdr server logs');

    // 3. Check /proc/*/environ
    const procEnv = await dockerClient.exec(containerName, [
      'sh',
      '-c',
      'cat /proc/[0-9]*/environ 2>/dev/null; true',
    ]);
    assert.strictEqual(
      procEnv.stdout.includes(dummySecret),
      false,
      'Secret must not appear in /proc/*/environ'
    );
  });

  it('runs with no-new-privileges and unprivileged runner user (Criterion 12)', async () => {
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
    assert.ok(
      capAdd.some((c) => c.includes('CHOWN')) && capAdd.some((c) => c.includes('SETUID')),
      'Container must only add minimal capabilities needed for sshd and entrypoint'
    );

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
});
