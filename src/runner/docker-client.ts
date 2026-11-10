import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ContainerStartOptions {
  runId: string;
  ticketId: string;
  instanceId?: string;
  image: string;
  network?: string;
  publicKey: string;
  cpus?: number;
  memory?: string;
  pidsLimit?: number;
  securityProfile?: boolean;
  extraMounts?: string[];
}

export interface ContainerInfo {
  containerId: string;
  containerName: string;
  port: number;
  networkName: string;
}

export interface DockerContainerSummary {
  id: string;
  name: string;
  status: string;
  runId?: string;
  ticketId?: string;
  instanceId?: string;
}

export interface DockerNetworkSummary {
  id: string;
  name: string;
  runId?: string;
  instanceId?: string;
}

export class DockerClient {
  async createNetwork(runId: string, instanceId?: string): Promise<string> {
    const networkName = `bond-net-${runId}`;
    const args = [
      'network',
      'create',
      '--driver',
      'bridge',
      '--label',
      'bond-app=true',
      '--label',
      `bond-app-run-id=${runId}`,
    ];
    if (instanceId) {
      args.push('--label', `bond-app-instance=${instanceId}`);
    }
    args.push(networkName);

    try {
      await execFileAsync('docker', args);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (msg.includes('already exists')) {
        const { stdout } = await execFileAsync('docker', ['network', 'inspect', networkName]);
        if (!stdout.includes('"bond-app": "true"') && !stdout.includes('"bond-app":"true"')) {
          throw new Error(`Pre-existing network '${networkName}' exists but is not managed by bond-app (L4)`);
        }
      } else {
        throw err;
      }
    }
    return networkName;
  }

  async removeNetwork(networkName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['network', 'rm', networkName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such network') && !msg.includes('not found')) {
        throw err;
      }
    }
  }

  async listManagedNetworks(instanceId?: string): Promise<DockerNetworkSummary[]> {
    const args = [
      'network',
      'ls',
      '--filter',
      'label=bond-app=true',
    ];
    if (instanceId) {
      args.push('--filter', `label=bond-app-instance=${instanceId}`);
    }
    args.push('--format', '{{.ID}}\t{{.Name}}\t{{.Labels}}');

    const { stdout } = await execFileAsync('docker', args);
    const lines = stdout.trim().split('\n').filter(Boolean);

    return lines.map((line) => {
      const [id, name, labelsStr] = line.split('\t');
      const labels = labelsStr ? labelsStr.split(',') : [];
      let runId: string | undefined;
      let instId: string | undefined;

      for (const l of labels) {
        if (l.startsWith('bond-app-run-id=')) {
          runId = l.slice('bond-app-run-id='.length);
        } else if (l.startsWith('bond-app-instance=')) {
          instId = l.slice('bond-app-instance='.length);
        }
      }

      return { id, name, runId, instanceId: instId };
    });
  }

  async createAndStartContainer(options: ContainerStartOptions): Promise<ContainerInfo> {
    const containerName = `bond-app-${options.runId}`;
    const network = options.network || (await this.createNetwork(options.runId, options.instanceId));

    const args: string[] = [
      'run',
      '-d',
      '--name',
      containerName,
      '--label',
      'bond-app=true',
      '--label',
      `bond-app-run-id=${options.runId}`,
      '--label',
      `bond-app-ticket-id=${options.ticketId}`,
    ];

    if (options.instanceId) {
      args.push('--label', `bond-app-instance=${options.instanceId}`);
    }

    // Atomic dynamic host port allocation on loopback only (M5)
    args.push('--network', network, '-p', '127.0.0.1:0:2222');

    // Security options: criterion 12
    if (options.securityProfile !== false) {
      args.push(
        '--cap-drop=ALL',
        '--cap-add=CHOWN',
        '--cap-add=DAC_OVERRIDE',
        '--cap-add=FOWNER',
        '--cap-add=SETUID',
        '--cap-add=SETGID',
        '--cap-add=SYS_CHROOT',
        '--cap-add=NET_BIND_SERVICE',
        '--cap-add=AUDIT_WRITE',
        '--security-opt',
        'no-new-privileges'
      );
    }

    // Resource limits (M2)
    const cpus = options.cpus ?? 2;
    const memory = options.memory ?? '2g';
    const pidsLimit = options.pidsLimit ?? 200;

    args.push(`--cpus=${cpus}`, `--memory=${memory}`, `--pids-limit=${pidsLimit}`);

    if (options.extraMounts) {
      for (const m of options.extraMounts) {
        args.push('-v', m);
      }
    }

    // Ephemeral SSH environment
    args.push(
      '-e',
      'SPIKE_SSH_PORT=2222',
      '-e',
      'SPIKE_SSH_LISTEN=0.0.0.0',
      '-e',
      `SPIKE_AUTHORIZED_KEY=${options.publicKey}`
    );

    // Image
    args.push(options.image);

    const { stdout } = await execFileAsync('docker', args);
    const containerId = stdout.trim();

    // Read the dynamically allocated host port atomically (M5)
    const portRes = await execFileAsync('docker', ['port', containerName, '2222']);
    const match = portRes.stdout.trim().match(/:(\d+)$/);
    if (!match) {
      throw new Error(`Failed to read published port for container '${containerName}': ${portRes.stdout}`);
    }
    const port = parseInt(match[1], 10);

    return {
      containerId,
      containerName,
      port,
      networkName: network,
    };
  }

  async waitForHealthy(containerName: string, timeoutMs = 15000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const { stdout } = await execFileAsync('docker', ['exec', containerName, 'spike-health']);
        if (stdout.includes('"running":true')) {
          return true;
        }
      } catch {
        // Wait and retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  async injectStdin(
    containerName: string,
    command: string[],
    inputData: string,
    user?: string,
    timeoutMs: number = 30000
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const args = ['exec', '-i'];
      if (user) {
        args.push('-u', user);
      }
      args.push(containerName, ...command);

      const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error(`injectStdin timed out after ${timeoutMs} ms`));
        }
      }, timeoutMs);

      // Handle stdin error to prevent EPIPE from crashing Node (H5)
      child.stdin.on('error', (err) => {
        stderr += `\nstdin error: ${err.message}`;
      });

      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            stdout,
            stderr,
            exitCode: code ?? 0,
          });
        }
      });

      try {
        child.stdin.write(inputData, () => {
          try {
            child.stdin.end();
          } catch {
            // ignore
          }
        });
      } catch (err: unknown) {
        stderr += `\nwrite error: ${(err as Error).message}`;
      }
    });
  }

  async exec(
    containerName: string,
    command: string[],
    user?: string,
    timeoutMs: number = 30000
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const args = ['exec'];
    if (user) {
      args.push('-u', user);
    }
    args.push(containerName, ...command);

    try {
      const { stdout, stderr } = await execFileAsync('docker', args, { timeout: timeoutMs });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number; killed?: boolean; message?: string };
      if (e.killed) {
        throw new Error(`docker exec timed out after ${timeoutMs}ms`);
      }
      return {
        stdout: e.stdout || '',
        stderr: e.stderr || e.message || '',
        exitCode: e.code || 1,
      };
    }
  }

  async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    const t0 = Date.now();
    try {
      await execFileAsync('docker', ['rm', '-f', '-v', containerName]);
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (!msg.includes('no such container') && !msg.includes('not found')) {
        throw err;
      }
    }
    if (networkName) {
      await this.removeNetwork(networkName);
    }
    return Date.now() - t0;
  }

  async listManagedContainers(instanceId?: string): Promise<DockerContainerSummary[]> {
    const args = [
      'ps',
      '-a',
      '--filter',
      'label=bond-app=true',
    ];
    if (instanceId) {
      args.push('--filter', `label=bond-app-instance=${instanceId}`);
    }
    args.push('--format', '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}');

    const { stdout } = await execFileAsync('docker', args);
    const lines = stdout.trim().split('\n').filter(Boolean);

    return lines.map((line) => {
      const [id, name, status, labelsStr] = line.split('\t');
      const labels = labelsStr ? labelsStr.split(',') : [];
      let runId: string | undefined;
      let ticketId: string | undefined;
      let instId: string | undefined;

      for (const l of labels) {
        if (l.startsWith('bond-app-run-id=')) {
          runId = l.slice('bond-app-run-id='.length);
        } else if (l.startsWith('bond-app-ticket-id=')) {
          ticketId = l.slice('bond-app-ticket-id='.length);
        } else if (l.startsWith('bond-app-instance=')) {
          instId = l.slice('bond-app-instance='.length);
        }
      }

      return { id, name, status, runId, ticketId, instanceId: instId };
    });
  }

  async updateAuthorizedKeys(containerName: string, publicKey: string): Promise<void> {
    const res = await this.injectStdin(
      containerName,
      ['sh', '-c', 'mkdir -p /home/runner/.ssh && chmod 700 /home/runner/.ssh && cat > /home/runner/.ssh/authorized_keys && chmod 600 /home/runner/.ssh/authorized_keys'],
      publicKey,
      'runner'
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to update authorized_keys in container '${containerName}': ${res.stderr}`);
    }
  }

  async inspectContainer(containerName: string): Promise<Record<string, unknown> | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', containerName]);
      const data = JSON.parse(stdout);
      return Array.isArray(data) && data.length > 0 ? (data[0] as Record<string, unknown>) : null;
    } catch (err: unknown) {
      const e = err as { stderr?: string; message?: string };
      const msg = (e.stderr || e.message || '').toLowerCase();
      if (msg.includes('no such object') || msg.includes('no such container') || msg.includes('not found')) {
        return null;
      }
      throw err;
    }
  }
}
