import fs from 'node:fs';
import path from 'node:path';
import type { DockerContainerSummary, DockerNetworkSummary } from '../runner/docker-client.ts';

export interface CleanupDockerClient {
  listManagedContainers(instanceId?: string): Promise<DockerContainerSummary[]>;
  listManagedNetworks(instanceId?: string): Promise<DockerNetworkSummary[]>;
  listManagedVolumes(instanceId?: string, danglingOnly?: boolean): Promise<Array<{ name: string; runId?: string; instanceId?: string }>>;
  listDanglingImages(): Promise<string[]>;
  stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number>;
  removeVolume(volumeName: string): Promise<void>;
  removeNetwork(networkName: string): Promise<void>;
  pruneDanglingImages(): Promise<number>;
}

export interface CleanupContext {
  dockerClient: CleanupDockerClient;
  dataDir: string;
  instanceId?: string;
  protectedRunIds: Set<string>;
  allInstances?: boolean;
}

export interface CleanupReport {
  containers: Array<{ name: string; runId?: string; status: string }>;
  volumes: Array<{ name: string; runId?: string }>;
  networks: Array<{ name: string; runId?: string }>;
  captures: string[];
  dangling_images: number;
}

export interface CleanupResult {
  removed: {
    containers: number;
    volumes: number;
    networks: number;
    machines: number;
    captures: number;
    dangling_images: number;
  };
  errors: string[];
}

function isProtected(runId: string | undefined, protectedRunIds: Set<string>): boolean {
  return Boolean(runId && protectedRunIds.has(runId));
}

function listOrphanCaptures(dataDir: string, protectedRunIds: Set<string>): string[] {
  const outputDir = path.join(dataDir, 'host-browser', 'output');
  if (!fs.existsSync(outputDir)) return [];
  try {
    return fs
      .readdirSync(outputDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !protectedRunIds.has(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Inspect orphaned bond-app resources (Docker containers, dangling volumes, networks,
 * host-browser capture folders, and dangling Docker images) without deleting anything.
 */
export async function inspectCleanup(ctx: CleanupContext): Promise<CleanupReport> {
  const { dockerClient, dataDir, instanceId, protectedRunIds, allInstances = false } = ctx;

  let containers: CleanupReport['containers'] = [];
  try {
    const allContainers = await dockerClient.listManagedContainers();
    containers = allContainers
      .filter((c) => {
        if (isProtected(c.runId, protectedRunIds)) return false;
        if (allInstances || !instanceId || !c.instanceId || c.instanceId === instanceId) return true;
        // Exited/dead containers from other instances are safe to clean; running ones are left alone unless allInstances.
        return !c.status.toLowerCase().startsWith('up');
      })
      .map((c) => ({ name: c.name, runId: c.runId, status: c.status }));
  } catch {
    // Docker unavailable
  }

  let volumes: CleanupReport['volumes'] = [];
  try {
    const dangling = await dockerClient.listManagedVolumes(undefined, true);
    volumes = dangling
      .filter((v) => !isProtected(v.runId, protectedRunIds))
      .map((v) => ({ name: v.name, runId: v.runId }));
  } catch {
    // Docker unavailable
  }

  let networks: CleanupReport['networks'] = [];
  try {
    const managed = await dockerClient.listManagedNetworks(allInstances ? undefined : instanceId);
    networks = managed
      .filter((n) => !isProtected(n.runId, protectedRunIds))
      .map((n) => ({ name: n.name, runId: n.runId }));
  } catch {
    // Docker unavailable
  }

  let danglingImages = 0;
  try {
    danglingImages = (await dockerClient.listDanglingImages()).length;
  } catch {
    // Docker unavailable
  }

  const captures = listOrphanCaptures(dataDir, protectedRunIds);

  return {
    containers,
    volumes,
    networks,
    captures,
    dangling_images: danglingImages,
  };
}

/**
 * Remove orphaned bond-app resources found by `inspectCleanup`, optionally pruning
 * dangling Docker images and sweeping orphaned hc machines.
 */
export async function runCleanup(
  ctx: CleanupContext & {
    includeDanglingImages?: boolean;
    sweepMachines?: () => Promise<string[]>;
  },
): Promise<CleanupResult> {
  const report = await inspectCleanup(ctx);
  const errors: string[] = [];
  const removed = {
    containers: 0,
    volumes: 0,
    networks: 0,
    machines: 0,
    captures: 0,
    dangling_images: 0,
  };

  for (const c of report.containers) {
    try {
      await ctx.dockerClient.stopAndRemoveContainer(c.name);
      removed.containers += 1;
    } catch (err: unknown) {
      errors.push(`container ${c.name}: ${(err as Error).message}`);
    }
  }

  // Re-check dangling volumes after container removal so newly freed bond-app volumes are also removed.
  let volumesToRemove = report.volumes;
  try {
    const refreshed = await ctx.dockerClient.listManagedVolumes(undefined, true);
    volumesToRemove = refreshed
      .filter((v) => !isProtected(v.runId, ctx.protectedRunIds))
      .map((v) => ({ name: v.name, runId: v.runId }));
  } catch {
    // Keep initial list
  }

  for (const v of volumesToRemove) {
    try {
      await ctx.dockerClient.removeVolume(v.name);
      removed.volumes += 1;
    } catch (err: unknown) {
      errors.push(`volume ${v.name}: ${(err as Error).message}`);
    }
  }

  for (const n of report.networks) {
    try {
      await ctx.dockerClient.removeNetwork(n.name);
      removed.networks += 1;
    } catch (err: unknown) {
      errors.push(`network ${n.name}: ${(err as Error).message}`);
    }
  }

  if (ctx.sweepMachines) {
    try {
      const machines = await ctx.sweepMachines();
      removed.machines = machines.length;
    } catch (err: unknown) {
      errors.push(`hc machines: ${(err as Error).message}`);
    }
  }

  const outputDir = path.join(ctx.dataDir, 'host-browser', 'output');
  for (const runId of report.captures) {
    try {
      fs.rmSync(path.join(outputDir, runId), { recursive: true, force: true });
      removed.captures += 1;
    } catch (err: unknown) {
      errors.push(`captures ${runId}: ${(err as Error).message}`);
    }
  }

  if (ctx.includeDanglingImages) {
    try {
      removed.dangling_images = await ctx.dockerClient.pruneDanglingImages();
    } catch (err: unknown) {
      errors.push(`dangling images: ${(err as Error).message}`);
    }
  }

  return { removed, errors };
}
