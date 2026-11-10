import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';
import { loadConfig } from '../../src/config.ts';

describe('Integration: Multi-Run Isolation (Criteria 1, 8, 11)', () => {
  let dockerClient: DockerClient;
  const config = loadConfig();
  const createdContainers: string[] = [];
  const createdNetworks: string[] = [];

  before(() => {
    dockerClient = new DockerClient();
  });

  after(async () => {
    for (const name of createdContainers) {
      await dockerClient.stopAndRemoveContainer(name);
    }
    for (const net of createdNetworks) {
      await dockerClient.removeNetwork(net);
    }
  });

  it('runs 3 concurrent runs on dedicated per-run bridge networks with negative connectivity and 0 shared volumes', async () => {
    const runIds = [
      `iso-run-1-${Date.now()}`,
      `iso-run-2-${Date.now()}`,
      `iso-run-3-${Date.now()}`,
    ];

    // Create 3 dedicated per-run bridge networks and containers
    const launches = await Promise.all(
      runIds.map(async (runId, idx) => {
        const networkName = await dockerClient.createNetwork(runId);
        createdNetworks.push(networkName);

        const sshKey = generateEphemeralSSHKey(runId);
        const info = await dockerClient.createAndStartContainer({
          runId,
          ticketId: `ticket-${idx + 1}`,
          image: config.runnerImage,
          network: networkName,
          publicKey: sshKey.publicKey,
        });
        createdContainers.push(info.containerName);
        return { ...info, networkName };
      })
    );

    // Verify all 3 containers are running
    assert.strictEqual(launches.length, 3);
    const ports = new Set(launches.map((l) => l.port));
    assert.strictEqual(ports.size, 3, 'Each run must receive a distinct host port');

    // Inspect each container
    const inspectedAll = await Promise.all(
      launches.map((l) => dockerClient.inspectContainer(l.containerName))
    );

    const containerIps: string[] = [];
    const containerNetworks = new Set<string>();

    for (let i = 0; i < inspectedAll.length; i++) {
      const inspected = inspectedAll[i];
      assert.ok(inspected, `Container ${launches[i].containerName} should be inspectable`);

      // Criterion 8: Dedicated user-defined bridge network, NOT host network and NOT default shared bridge
      const hostConfig = inspected.HostConfig as { NetworkMode?: string };
      assert.strictEqual(
        hostConfig.NetworkMode,
        launches[i].networkName,
        'Container NetworkMode must be the dedicated user-defined network'
      );
      containerNetworks.add(hostConfig.NetworkMode!);

      const netSettings = inspected.NetworkSettings as {
        Networks?: Record<string, { IPAddress?: string }>;
        Ports?: Record<string, Array<{ HostIp?: string; HostPort?: string }>>;
      };
      assert.ok(netSettings.Networks?.[launches[i].networkName], 'Per-run network settings must exist');
      const ip = netSettings.Networks[launches[i].networkName].IPAddress;
      assert.ok(ip, 'Container must have an internal IP in its dedicated network');
      containerIps.push(ip);

      // Port binding must be strictly 127.0.0.1
      const portBindings = netSettings.Ports?.['2222/tcp'];
      assert.ok(portBindings && portBindings.length > 0);
      assert.strictEqual(portBindings[0].HostIp, '127.0.0.1');

      // Criterion 11: No shared volumes
      const mounts = (inspected.Mounts as Array<{ Source?: string; Destination?: string }>) || [];
      assert.strictEqual(
        mounts.length,
        0,
        'Containers must have 0 shared volume mounts (Criterion 11)'
      );
    }

    // Verify networks are distinct
    assert.strictEqual(containerNetworks.size, 3, 'All 3 containers must run on distinct networks');

    // Criterion 8 NEGATIVE TEST:
    // From inside container 0, try to reach container 1's IP and SSH port 2222
    const ipTarget = containerIps[1];
    const probe = await dockerClient.exec(launches[0].containerName, [
      'node',
      '-e',
      `
      const net = require("net");
      const s = net.createConnection({ host: "${ipTarget}", port: 2222, timeout: 1500 });
      s.on("connect", () => { console.log("CONNECTED"); s.destroy(); process.exit(0); });
      s.on("timeout", () => { console.log("TIMEOUT"); s.destroy(); process.exit(1); });
      s.on("error", (e) => { console.log("ERROR:" + e.code); process.exit(1); });
      `,
    ]);

    assert.strictEqual(
      probe.exitCode,
      1,
      `Run 0 must not reach Run 1 (${ipTarget}:2222); probe exited with ${probe.exitCode}`
    );
    assert.ok(
      !probe.stdout.includes('CONNECTED'),
      'Inter-run connectivity must be blocked (Criterion 8 negative)'
    );

    // Teardown all containers and networks
    for (const l of launches) {
      await dockerClient.stopAndRemoveContainer(l.containerName, l.networkName);
    }
    createdContainers.length = 0;
    createdNetworks.length = 0;

    // Verify dedicated networks are removed after cleanup
    const remainingNets = await dockerClient.listManagedNetworks();
    const remainingForRuns = remainingNets.filter((n) =>
      runIds.some((rid) => n.name.includes(rid))
    );
    assert.strictEqual(
      remainingForRuns.length,
      0,
      'Dedicated networks must be removed after cleanup'
    );
  });
});
