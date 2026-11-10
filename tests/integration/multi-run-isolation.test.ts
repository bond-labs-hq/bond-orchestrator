import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';
import { loadConfig } from '../../src/config.ts';

const execFileAsync = promisify(execFile);

describe('Integration: Multi-Run Isolation (Criteria 1, 8, 11, H6, N7)', () => {
  let dockerClient: DockerClient;
  const instanceId = `test-iso-${Date.now()}`;
  let tempDir: string;
  let config: ReturnType<typeof loadConfig>;
  const createdContainers: string[] = [];
  const createdNetworks: string[] = [];

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-iso-test-'));
    dockerClient = new DockerClient();
    config = loadConfig({ dataDir: tempDir, instanceId });
  });

  after(async () => {
    for (const name of createdContainers) {
      await dockerClient.stopAndRemoveContainer(name);
    }
    for (const net of createdNetworks) {
      await dockerClient.removeNetwork(net);
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('runs 3 concurrent runs on dedicated per-run bridge networks with negative connectivity, peer positive control, and 0 shared volumes', async () => {
    const runIds = [
      `iso-run-1-${Date.now()}`,
      `iso-run-2-${Date.now()}`,
      `iso-run-3-${Date.now()}`,
    ];

    // Create 3 dedicated per-run bridge networks and containers scoped with instanceId
    const launches = await Promise.all(
      runIds.map(async (runId, idx) => {
        const networkName = await dockerClient.createNetwork(runId, instanceId);
        createdNetworks.push(networkName);

        const sshKey = generateEphemeralSSHKey(runId);
        const info = await dockerClient.createAndStartContainer({
          runId,
          ticketId: `ticket-${idx + 1}`,
          instanceId,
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

    // H6: Wait for health on ALL 3 containers before running probes
    for (const l of launches) {
      const healthy = await dockerClient.waitForHealthy(l.containerName);
      assert.strictEqual(healthy, true, `Container ${l.containerName} must be healthy and running`);
    }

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
        Networks?: Record<string, { IPAddress?: string; Gateway?: string }>;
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

    // H6 & N7 Positive Control:
    // Launch a peer probe container attached to the SAME user-defined network as container 0.
    // Assert it can connect to container 0's IP on port 2222.
    const targetIp0 = containerIps[0];
    const peerProbeRes = await execFileAsync('docker', [
      'run',
      '--rm',
      '--network',
      launches[0].networkName,
      '--entrypoint',
      'node',
      config.runnerImage,
      '-e',
      `
      const net = require("net");
      const s = net.createConnection({ host: "${targetIp0}", port: 2222, timeout: 4000 });
      s.on("connect", () => { console.log("PEER_CONNECTED"); s.destroy(); process.exit(0); });
      s.on("timeout", () => { console.log("TIMEOUT"); s.destroy(); process.exit(1); });
      s.on("error", (e) => { console.log("ERROR:" + e.code); process.exit(1); });
      `,
    ]);
    assert.ok(
      peerProbeRes.stdout.includes('PEER_CONNECTED'),
      `Peer on same network must be able to reach ${targetIp0}:2222: ${peerProbeRes.stdout}`
    );

    // H6 Negative Test (Criterion 8):
    // From inside container 0, try to reach container 1's IP and SSH port 2222.
    // Distinguish TIMEOUT / EHOSTUNREACH (network block, exit 2) from ECONNREFUSED (exit 3) or success (exit 0).
    const targetIp1 = containerIps[1];
    const negativeProbe = await dockerClient.exec(launches[0].containerName, [
      'node',
      '-e',
      `
      const net = require("net");
      const s = net.createConnection({ host: "${targetIp1}", port: 2222, timeout: 2000 });
      s.on("connect", () => { console.log("CONNECTED"); s.destroy(); process.exit(0); });
      s.on("timeout", () => { console.log("TIMEOUT"); s.destroy(); process.exit(2); });
      s.on("error", (e) => {
        console.log("ERROR:" + e.code);
        if (e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH" || e.code === "ETIMEDOUT") {
          process.exit(2);
        }
        process.exit(3);
      });
      `,
    ]);

    assert.strictEqual(
      negativeProbe.exitCode,
      2,
      `Run 0 must not reach Run 1 (${targetIp1}:2222); expected network isolation exit 2 (TIMEOUT/EHOSTUNREACH), got exit ${negativeProbe.exitCode}. stdout='${negativeProbe.stdout.trim()}' stderr='${negativeProbe.stderr.trim()}'`
    );
    assert.ok(
      negativeProbe.stdout.includes('TIMEOUT') ||
        negativeProbe.stdout.includes('EHOSTUNREACH') ||
        negativeProbe.stdout.includes('ENETUNREACH') ||
        negativeProbe.stdout.includes('ETIMEDOUT'),
      `Expected network isolation block, got stdout: ${negativeProbe.stdout}`
    );

    // H6 & N7: Assert other run's published host port is NOT reachable via the docker gateway
    const netSettings0 = inspectedAll[0]?.NetworkSettings as {
      Networks?: Record<string, { Gateway?: string }>;
    };
    const gateway = netSettings0?.Networks?.[launches[0].networkName]?.Gateway;
    assert.ok(gateway, 'Docker network gateway must be present (N7)');

    const gwProbe = await dockerClient.exec(launches[0].containerName, [
      'node',
      '-e',
      `
      const net = require("net");
      const s = net.createConnection({ host: "${gateway}", port: ${launches[1].port}, timeout: 1500 });
      s.on("connect", () => { console.log("GW_CONNECTED"); s.destroy(); process.exit(0); });
      s.on("timeout", () => { console.log("GW_TIMEOUT"); s.destroy(); process.exit(2); });
      s.on("error", (e) => { console.log("GW_ERROR:" + e.code); process.exit(2); });
      `,
    ]);
    assert.strictEqual(
      gwProbe.exitCode,
      2,
      `Run 0 must not reach Run 1 published port via gateway ${gateway}:${launches[1].port}`
    );

    // Teardown all containers and networks
    for (const l of launches) {
      await dockerClient.stopAndRemoveContainer(l.containerName, l.networkName);
    }
    createdContainers.length = 0;
    createdNetworks.length = 0;

    // Verify dedicated networks are removed after cleanup
    const remainingNets = await dockerClient.listManagedNetworks(instanceId);
    assert.strictEqual(
      remainingNets.length,
      0,
      'Dedicated networks must be removed after cleanup'
    );
  });
});
