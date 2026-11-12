import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

const execFileAsync = promisify(execFile);
const hcSandbox = useHcSandbox();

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
    await hcSandbox.cleanup();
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

        const info = await dockerClient.createAndStartContainer({
          runId,
          ticketId: `ticket-${idx + 1}`,
          instanceId,
          image: config.runnerImage,
          network: networkName,
        });
        createdContainers.push(info.containerName);
        return { ...info, networkName };
      })
    );

    // Verify all 3 containers are running
    assert.strictEqual(launches.length, 3);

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

      // P3 (D19): nothing is published on the host (no SSH port; access is docker exec only)
      const published = Object.values(netSettings.Ports ?? {}).filter((b) => Array.isArray(b) && b.length > 0);
      assert.strictEqual(published.length, 0, 'No host port may be published');
      const portBindings = (inspected.HostConfig as { PortBindings?: Record<string, unknown> }).PortBindings ?? {};
      assert.strictEqual(Object.keys(portBindings).length, 0, 'No port bindings in HostConfig');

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

    // Nothing listens in the runner image any more (P3): start a throwaway TCP listener on
    // port 7777 in containers 0 and 1 so the probes below have a target.
    for (const l of launches.slice(0, 2)) {
      await execFileAsync('docker', [
        'exec', '-d', '-u', 'runner', l.containerName, 'node', '-e',
        'require("net").createServer((s) => s.end()).listen(7777, "0.0.0.0")',
      ]);
    }
    await new Promise((r) => setTimeout(r, 800));

    // H6 & N7 Positive Control:
    // Launch a peer probe container attached to the SAME user-defined network as container 0.
    // Assert it can connect to container 0's IP on port 7777.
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
      const s = net.createConnection({ host: "${targetIp0}", port: 7777, timeout: 4000 });
      s.on("connect", () => { console.log("PEER_CONNECTED"); s.destroy(); process.exit(0); });
      s.on("timeout", () => { console.log("TIMEOUT"); s.destroy(); process.exit(1); });
      s.on("error", (e) => { console.log("ERROR:" + e.code); process.exit(1); });
      `,
    ]);
    assert.ok(
      peerProbeRes.stdout.includes('PEER_CONNECTED'),
      `Peer on same network must be able to reach ${targetIp0}:7777: ${peerProbeRes.stdout}`
    );

    // H6 Negative Test (Criterion 8):
    // From inside container 0, try to reach container 1's IP and its listener on port 7777.
    // Distinguish TIMEOUT / EHOSTUNREACH (network block, exit 2) from ECONNREFUSED (exit 3) or success (exit 0).
    const targetIp1 = containerIps[1];
    const negativeProbe = await dockerClient.exec(launches[0].containerName, [
      'node',
      '-e',
      `
      const net = require("net");
      const s = net.createConnection({ host: "${targetIp1}", port: 7777, timeout: 2000 });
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
      `Run 0 must not reach Run 1 (${targetIp1}:7777); expected network isolation exit 2 (TIMEOUT/EHOSTUNREACH), got exit ${negativeProbe.exitCode}. stdout='${negativeProbe.stdout.trim()}' stderr='${negativeProbe.stderr.trim()}'`
    );
    assert.ok(
      negativeProbe.stdout.includes('TIMEOUT') ||
        negativeProbe.stdout.includes('EHOSTUNREACH') ||
        negativeProbe.stdout.includes('ENETUNREACH') ||
        negativeProbe.stdout.includes('ETIMEDOUT'),
      `Expected network isolation block, got stdout: ${negativeProbe.stdout}`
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
