import { HcClient, viaCommandFor } from '../../src/runner/hc-client.ts';

/** In-memory hc for unit tests: never runs the real `hc` (and never touches a core). */
export class FakeHcClient extends HcClient {
  machines = new Set<string>();
  terminals: Array<{ machine: string; argv: string[]; cwd: string; address: string }> = [];
  removed: string[] = [];

  constructor() {
    super('hc-fake-never-run', async () => {
      throw new Error('FakeHcClient must not exec');
    });
  }

  override async addMachine(name: string, containerName: string): Promise<void> {
    viaCommandFor(containerName); // same validation as the real client
    this.machines.add(name);
  }

  override async removeMachine(name: string): Promise<void> {
    this.machines.delete(name);
    this.removed.push(name);
  }

  override async listMachines(): Promise<string[]> {
    return [...this.machines];
  }

  override async assertTerminalAlive(_address: string, _settleMs?: number): Promise<void> {}

  override async startTerminal(machine: string, argv: string[], cwd: string): Promise<string> {
    if (!this.machines.has(machine)) throw new Error(`unknown machine ${machine}`);
    const address = `${machine}/t1`;
    this.terminals.push({ machine, argv, cwd, address });
    return address;
  }
}
