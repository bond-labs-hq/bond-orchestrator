import { HcClient, hostViaCommand, viaCommandFor } from '../../src/runner/hc-client.ts';

/** In-memory hc for unit tests: never runs the real `hc` (and never touches a core). */
export class FakeHcClient extends HcClient {
  machines = new Set<string>();
  machineTargets = new Map<string, string>();
  terminals: Array<{ machine: string | null; argv: string[]; cwd: string; address: string; name?: string; labels?: Record<string, string>; state?: string; status?: string; turn?: number; agent?: string; exit_code?: number | null }> = [];
  removed: string[] = [];
  added: string[] = [];
  sent: Array<{ address: string; text: string }> = [];
  terminalScreens = new Map<string, string>();
  /** P4: what `hc get` says per terminal address (default: live, no status). */
  terminalStates = new Map<string, { state?: string | null; status?: string | null; exit_code?: number | null; turn?: number; name?: string; cwd?: string; labels?: Record<string, string>; agent?: string }>();

  constructor() {
    super('hc-fake-never-run', async () => {
      throw new Error('FakeHcClient must not exec');
    });
  }

  override async addMachine(name: string, containerName: string): Promise<void> {
    const target = viaCommandFor(containerName); // same validation as the real client
    this.machines.add(name);
    this.machineTargets.set(name, target);
    this.added.push(name);
  }

  /** «Sin contenedor»: a machine reached by a local via script, with its own session. */
  override async addHostMachine(name: string, viaScript: string): Promise<void> {
    const target = hostViaCommand(viaScript);
    this.machines.add(name);
    this.machineTargets.set(name, target);
    this.added.push(name);
  }

  startedSessions: Array<{ session: string; env: NodeJS.ProcessEnv }> = [];
  override async startSession(session: string, env: NodeJS.ProcessEnv): Promise<void> {
    this.startedSessions.push({ session, env });
  }

  stoppedSessions: string[] = [];
  override async stopSession(session: string): Promise<void> {
    this.stoppedSessions.push(session);
  }

  getTerminalCallCount = 0;

  override async getTerminal(address: string) {
    this.getTerminalCallCount++;
    const s = this.terminalStates.get(address);
    const term = this.terminals.find((t) => t.address === address);
    return {
      address,
      name: s?.name ?? term?.name,
      cwd: s?.cwd ?? term?.cwd,
      state: s?.state ?? (term as any)?.state ?? 'live',
      status: s?.status ?? (term as any)?.status ?? null,
      exit_code: s?.exit_code ?? null,
      turn: s?.turn ?? (term as any)?.turn ?? 0,
      labels: s?.labels ?? term?.labels ?? {},
      agent: s?.agent ?? (term?.name && term.name !== 't1' && term.name !== 'agent' ? term.name : undefined),
      argv: term?.argv,
    };
  }

  /** Issue #3: `hc kill` + `hc rm`, recorded; the terminal leaves the list. */
  killed: string[] = [];
  override async killTerminal(address: string): Promise<void> {
    this.killed.push(address);
    this.terminals = this.terminals.filter((t) => t.address !== address);
  }

  override async listTerminals(machine?: string) {
    const all = this.terminals.map((t) => {
      const s = this.terminalStates.get(t.address);
      return {
        address: t.address,
        name: s?.name ?? t.name,
        cwd: s?.cwd ?? t.cwd,
        state: s?.state ?? (t as any)?.state ?? 'live',
        status: s?.status ?? (t as any)?.status,
        exit_code: s?.exit_code ?? null,
        turn: s?.turn ?? (t as any)?.turn ?? 0,
        labels: s?.labels ?? t.labels,
        agent: t.agent ?? s?.agent ?? (t.name && t.name !== 't1' && t.name !== 'agent' ? t.name : undefined),
      };
    });
    if (!machine) return all;
    const prefix = `${machine}/`;
    return all.filter((t) => t.address.startsWith(prefix) || t.address === machine);
  }

  override async sendText(address: string, text: string): Promise<void> {
    this.sent.push({ address, text });
  }

  override async readTerminal(address: string, _lines = 100): Promise<string> {
    return this.terminalScreens.get(address) || '';
  }

  override async removeMachine(name: string): Promise<void> {
    this.machines.delete(name);
    this.machineTargets.delete(name);
    this.removed.push(name);
  }

  override async listMachines(): Promise<string[]> {
    return [...this.machines];
  }

  override async listMachinesDetails() {
    return [...this.machines].map((name) => ({
      name,
      target: this.machineTargets.get(name),
    }));
  }

  override async assertTerminalAlive(_address: string, _settleMs?: number): Promise<void> {}

  override async startTerminal(
    machine: string | null,
    argv: string[],
    cwd: string,
    name = 'agent',
    labels?: Record<string, string>
  ): Promise<string> {
    // machine null: terminal local del core por defecto (p. ej. la sesión del supervisor).
    if (machine !== null && machine !== undefined && !this.machines.has(machine)) {
      throw new Error(`unknown machine ${machine}`);
    }
    const scope = this.terminals.filter((t) => (t.machine ?? null) === (machine ?? null));
    const address = machine ? `${machine}/t${scope.length + 1}` : `t${scope.length + 1}`;
    this.terminals.push({ machine: machine ?? null, argv, cwd, address, name, labels });
    return address;
  }

  override async labelTerminal(_address: string, _labels: Record<string, string>): Promise<void> {}
}
