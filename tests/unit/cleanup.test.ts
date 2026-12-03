import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { inspectCleanup, runCleanup, type CleanupDockerClient } from '../../src/core/cleanup.ts';

function makeMockDocker(overrides?: Partial<CleanupDockerClient>): {
  client: CleanupDockerClient;
  removedContainers: string[];
  removedVolumes: string[];
  removedNetworks: string[];
  prunedImages: number[];
} {
  const removedContainers: string[] = [];
  const removedVolumes: string[] = [];
  const removedNetworks: string[] = [];
  const prunedImages: number[] = [];

  const client: CleanupDockerClient = {
    listManagedContainers: async () => [
      { id: 'c1', name: 'bond-app-run-active', status: 'Up 5 minutes', runId: 'run-active', instanceId: 'inst-1' },
      { id: 'c2', name: 'bond-app-run-old', status: 'Up 2 days', runId: 'run-old', instanceId: 'inst-1' },
      { id: 'c3', name: 'bond-app-run-other-up', status: 'Up 1 minute', runId: 'run-other-up', instanceId: 'inst-2' },
      { id: 'c4', name: 'bond-app-run-other-dead', status: 'Exited (0) 3 days ago', runId: 'run-other-dead', instanceId: 'inst-2' },
    ],
    listManagedNetworks: async (instanceId?: string) => [
      { id: 'n1', name: 'bond-net-run-active', runId: 'run-active', instanceId: 'inst-1' },
      { id: 'n2', name: 'bond-net-run-old', runId: 'run-old', instanceId: 'inst-1' },
      ...(instanceId ? [] : [{ id: 'n3', name: 'bond-net-other', runId: 'run-other', instanceId: 'inst-2' }]),
    ],
    listManagedVolumes: async () => [
      { name: 'bond-ws-run-active', runId: 'run-active', instanceId: 'inst-1' },
      { name: 'bond-ws-run-old', runId: 'run-old', instanceId: 'inst-2' },
    ],
    listDanglingImages: async () => ['img1', 'img2'],
    stopAndRemoveContainer: async (name: string) => {
      removedContainers.push(name);
      return 1;
    },
    removeVolume: async (name: string) => {
      removedVolumes.push(name);
    },
    removeNetwork: async (name: string) => {
      removedNetworks.push(name);
    },
    pruneDanglingImages: async () => {
      prunedImages.push(2);
      return 2;
    },
    ...overrides,
  };

  return { client, removedContainers, removedVolumes, removedNetworks, prunedImages };
}

describe('cleanup', () => {
  it('inspectCleanup excludes protected runs and running containers of other instances', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-clean-test-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'host-browser', 'output', 'run-active'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'host-browser', 'output', 'run-old'), { recursive: true });

      const { client } = makeMockDocker();
      const report = await inspectCleanup({
        dockerClient: client,
        dataDir: tmpDir,
        instanceId: 'inst-1',
        protectedRunIds: new Set(['run-active']),
      });

      assert.deepEqual(
        report.containers.map((c) => c.name),
        ['bond-app-run-old', 'bond-app-run-other-dead'],
      );
      assert.deepEqual(
        report.volumes.map((v) => v.name),
        ['bond-ws-run-old'],
      );
      assert.deepEqual(
        report.networks.map((n) => n.name),
        ['bond-net-run-old'],
      );
      assert.deepEqual(report.captures, ['run-old']);
      assert.equal(report.dangling_images, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runCleanup removes orphaned resources and respects includeDanglingImages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-clean-run-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'host-browser', 'output', 'run-active'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'host-browser', 'output', 'run-old'), { recursive: true });

      const { client, removedContainers, removedVolumes, removedNetworks } = makeMockDocker();
      const res = await runCleanup({
        dockerClient: client,
        dataDir: tmpDir,
        instanceId: 'inst-1',
        protectedRunIds: new Set(['run-active']),
        includeDanglingImages: false,
        sweepMachines: async () => ['bond-run-old'],
      });

      assert.deepEqual(res.errors, []);
      assert.deepEqual(res.removed, {
        containers: 2,
        volumes: 1,
        networks: 1,
        machines: 1,
        captures: 1,
        dangling_images: 0,
      });
      assert.deepEqual(removedContainers, ['bond-app-run-old', 'bond-app-run-other-dead']);
      assert.deepEqual(removedVolumes, ['bond-ws-run-old']);
      assert.deepEqual(removedNetworks, ['bond-net-run-old']);
      assert.equal(fs.existsSync(path.join(tmpDir, 'host-browser', 'output', 'run-active')), true);
      assert.equal(fs.existsSync(path.join(tmpDir, 'host-browser', 'output', 'run-old')), false);

      const resWithImages = await runCleanup({
        dockerClient: client,
        dataDir: tmpDir,
        instanceId: 'inst-1',
        protectedRunIds: new Set(['run-active']),
        includeDanglingImages: true,
      });
      assert.equal(resWithImages.removed.dangling_images, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runCleanup collects per-item errors without aborting remaining cleanup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-clean-err-'));
    try {
      const { client } = makeMockDocker({
        removeVolume: async () => {
          throw new Error('volume busy');
        },
      });
      const res = await runCleanup({
        dockerClient: client,
        dataDir: tmpDir,
        instanceId: 'inst-1',
        protectedRunIds: new Set(['run-active']),
      });

      assert.equal(res.removed.containers, 2);
      assert.equal(res.removed.volumes, 0);
      assert.equal(res.removed.networks, 1);
      assert.equal(res.errors.length, 1);
      assert.match(res.errors[0], /volume bond-ws-run-old: volume busy/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
