import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';

const execFileAsync = promisify(execFile);

export interface ContainerStartOptions {
  runId: string;
  ticketId: string;
  image: string;
  network?: string;
  publicKey: string;
  cpus?: number;
  memory?: string;
  securityProfile?: boolean;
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
}

export interface DockerNetworkSummary {
  id: string;
  name: string;
  runId?: string;
}

export class DockerClient {
  async findFreePort(): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address === 'object') {
          const port = address.port;
          server.close(() => resolve(port));
        } else {
          server.close(() => reject(new Error('Failed to obtain ephemeral port')));
        }
      });
      server.on('error', reject);
    });
  }

  async createNetwork(runId: string): Promise<string> {
    const networkName = `bond-net-${runId}`;
    try {
      await execFileAsync('docker', [
        'network',
        'create',
        '--driver',
        'bridge',
        '--label',
        'bond-app=true',
        '--label',
        `bond-app-run-id=${runId}`,
        networkName,
      ]);
    } catch {
      // If already exists or created concurrently, proceed
    }
    return networkName;
  }

  async removeNetwork(networkName: string): Promise<void> {
    try {
      await execFileAsync('docker', ['network', 'rm', networkName]);
    } catch {
      // already removed or not found
    }
  }

  async listManagedNetworks(): Promise<DockerNetworkSummary[]> {
    try {
      const { stdout } = await execFileAsync('docker', [
        'network',
        'ls',
        '--filter',
        'label=bond-app=true',
        '--format',
        '{{.ID}}\t{{.Name}}\t{{.Labels}}',
      ]);

      const lines = stdout.trim().split('\n').filter(Boolean);
      return lines.map((line) => {
        const [id, name, labelsStr] = line.split('\t');
        const labels = labelsStr ? labelsStr.split(',') : [];
        let runId: string | undefined;

        for (const l of labels) {
          if (l.startsWith('bond-app-run-id=')) {
            runId = l.slice('bond-app-run-id='.length);
          }
        }

        return { id, name, runId };
      });
    } catch {
      return [];
    }
  }

  async createAndStartContainer(options: ContainerStartOptions): Promise<ContainerInfo> {
    const port = await this.findFreePort();
    const containerName = `bond-app-${options.runId}`;
    const network = options.network || (await this.createNetwork(options.runId));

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
      '--network',
      network,
      '-p',
      `127.0.0.1:${port}:2222`,
    ];

    // Security options: criterion 12
    // --cap-drop=ALL plus minimal capabilities needed for sshd and entrypoint privilege dropping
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

    // Resource limits
    if (options.cpus) {
      args.push(`--cpus=${options.cpus}`);
    }
    if (options.memory) {
      args.push(`--memory=${options.memory}`);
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
    user?: string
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

      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      child.on('error', reject);
      child.on('close', (code) => {
        resolve({
          stdout,
          stderr,
          exitCode: code ?? 0,
        });
      });

      child.stdin.write(inputData);
      child.stdin.end();
    });
  }

  async exec(
    containerName: string,
    command: string[],
    user?: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const args = ['exec'];
    if (user) {
      args.push('-u', user);
    }
    args.push(containerName, ...command);

    try {
      const { stdout, stderr } = await execFileAsync('docker', args);
      return { stdout, stderr, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: e.stdout || '',
        stderr: e.stderr || '',
        exitCode: e.code || 1,
      };
    }
  }

  async stopAndRemoveContainer(containerName: string, networkName?: string): Promise<number> {
    const t0 = Date.now();
    try {
      await execFileAsync('docker', ['rm', '-f', '-v', containerName]);
    } catch {
      // already removed or not found
    }
    if (networkName) {
      await this.removeNetwork(networkName);
    }
    return Date.now() - t0;
  }

  async listManagedContainers(): Promise<DockerContainerSummary[]> {
    try {
      const { stdout } = await execFileAsync('docker', [
        'ps',
        '-a',
        '--filter',
        'label=bond-app=true',
        '--format',
        '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}',
      ]);

      const lines = stdout.trim().split('\n').filter(Boolean);
      return lines.map((line) => {
        const [id, name, status, labelsStr] = line.split('\t');
        const labels = labelsStr ? labelsStr.split(',') : [];
        let runId: string | undefined;
        let ticketId: string | undefined;

        for (const l of labels) {
          if (l.startsWith('bond-app-run-id=')) {
            runId = l.slice('bond-app-run-id='.length);
          } else if (l.startsWith('bond-app-ticket-id=')) {
            ticketId = l.slice('bond-app-ticket-id='.length);
          }
        }

        return { id, name, status, runId, ticketId };
      });
    } catch {
      return [];
    }
  }

  async inspectContainer(containerName: string): Promise<Record<string, unknown> | null> {
    try {
      const { stdout } = await execFileAsync('docker', ['inspect', containerName]);
      const data = JSON.parse(stdout);
      return Array.isArray(data) && data.length > 0 ? (data[0] as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}
