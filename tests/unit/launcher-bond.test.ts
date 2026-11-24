import { describe, it } from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { loadConfig } from '../../src/config.ts';
import type { Ticket } from '../../src/types.ts';

/**
 * P5 (D-G): the run launches `bond tui --agent <agente>` inside the container, with the
 * ticket prompt after `--`. Fallbacks to the bare launcher: runner_launcher="pi", an
 * explicit BOND_APP_AGENT_COMMAND, an image without a `tui`-capable bond, or a clone
 * that is not a bond repo (bond would stop to offer `bond init`).
 */
class FakeBondDocker extends DockerClient {
  execCalls: string[][] = [];
  injectCalls: { cmd: string[]; data: string }[] = [];
  probeResult = 0;
  probeThrows = false;
  injectOk = true;

  override async exec(containerName: string, command: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.execCalls.push(command);
    if (this.probeThrows) throw new Error('container gone');
    return { stdout: '', stderr: '', exitCode: this.probeResult };
  }

  override async injectStdin(containerName: string, command: string[], inputData: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    this.injectCalls.push({ cmd: command, data: inputData });
    return { stdout: '', stderr: '', exitCode: this.injectOk ? 0 : 1 };
  }
}

function makeOrchestrator(opts: { launcher?: 'bond' | 'pi'; agentCommand?: string[] | null; defaultModel?: string | null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-test-'));
  const config = loadConfig({
    dataDir,
    runnerLauncher: opts.launcher ?? 'bond',
    agentCommand: opts.agentCommand ?? null,
  });
  const orch = Object.create(Orchestrator.prototype) as any;
  orch.config = config;
  const docker = new FakeBondDocker();
  orch.dockerClient = docker;
  orch.settingsRepo = {
    getSetupSelection: () => ({ default_model: opts.defaultModel ?? null }),
  };
  return { orch: orch as Orchestrator, docker };
}

function ticket(over: Partial<Ticket> = {}): Ticket {
  return {
    agent: 'pi',
    story: 'como usuario quiero X',
    prompt: undefined,
    model: 'llamaswap/flash-halogen',
    ...over,
  } as Ticket;
}

describe('resolveAgentCommand: bond tui por defecto (D-G)', () => {
  it('pi con modelo: bond tui --agent pi -- --model <m> <prompt>', async () => {
    const { orch, docker } = makeOrchestrator();
    const argv = await orch.resolveAgentCommand('ctr-1', ticket());
    assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
    assert.strictEqual(docker.execCalls.length, 1, 'sondea si la imagen tiene bond util y el repo es bond');
    assert.match(docker.execCalls[0].join(' '), /bond tui --help/);
    assert.match(docker.execCalls[0].join(' '), /\.bond\/bond\.toml/);
  });

  it('agente sin modelo y sin prompt: termina tras -- sin argumentos', async () => {
    const { orch } = makeOrchestrator();
    const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'pi', model: undefined, story: undefined, prompt: undefined }));
    assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--']);
  });

  it('codex y copilot arrancan sin preguntas (plan bond-app-codex-copilot)', async () => {
    const { orch } = makeOrchestrator();
    const bare = { model: undefined, story: undefined, prompt: undefined };
    assert.deepStrictEqual(await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'codex', ...bare })),
      ['bond', 'tui', '--agent', 'codex', '--', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust']);
    assert.deepStrictEqual(await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'copilot', ...bare })),
      ['bond', 'tui', '--agent', 'copilot', '--', '--yolo'], 'sin primer mensaje, sin -i');
    assert.deepStrictEqual(await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'copilot', ...bare, prompt: 'arregla el test' })),
      ['bond', 'tui', '--agent', 'copilot', '--', '--yolo', '-i', 'arregla el test']);
    assert.deepStrictEqual(orch.bareAgentCommand(ticket({ agent: 'codex', ...bare }), ['hola']),
      ['codex', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', 'hola']);
    assert.deepStrictEqual(orch.bareAgentCommand(ticket({ agent: 'copilot', ...bare }), ['hola']), ['copilot', '--yolo', '-i', 'hola']);
  });

  it('promptOverride viaja literal tras -- (nudge/steer)', async () => {
    const { orch } = makeOrchestrator();
    const argv = await orch.resolveAgentCommand('ctr-1', ticket(), 'responde SOLO: hola');
    assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen', 'responde SOLO: hola']);
  });

  it('sin bond util en la imagen cae al agente pelado (fallback)', async () => {
    const { orch, docker } = makeOrchestrator();
    docker.probeResult = 1;
    const argv = await orch.resolveAgentCommand('ctr-1', ticket());
    assert.deepStrictEqual(argv, ['pi', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
  });

  it('si el exec del sondeo falla, fallback sin romper el arranque', async () => {
    const { orch, docker } = makeOrchestrator();
    docker.probeThrows = true;
    const argv = await orch.resolveAgentCommand('ctr-1', ticket({ model: undefined }));
    assert.deepStrictEqual(argv, ['pi', 'como usuario quiero X']);
  });

  it('runner_launcher="pi": nunca sondea ni envuelve (fallback configurado)', async () => {
    const { orch, docker } = makeOrchestrator({ launcher: 'pi' });
    const argv = await orch.resolveAgentCommand('ctr-1', ticket());
    assert.deepStrictEqual(argv, ['pi', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
    assert.strictEqual(docker.execCalls.length, 0);
  });

  it('BOND_APP_AGENT_COMMAND explícita manda sobre bond', async () => {
    const { orch, docker } = makeOrchestrator({ agentCommand: ['bash'] });
    const argv = await orch.resolveAgentCommand('ctr-1', ticket());
    assert.deepStrictEqual(argv, ['bash']);
    assert.strictEqual(docker.execCalls.length, 0);
  });

  it('sin contenedor (todavía) no hay sondeo: comando pelado', async () => {
    const { orch, docker } = makeOrchestrator();
    const argv = await orch.resolveAgentCommand(null, ticket());
    assert.match(argv[0], /^pi$/);
    assert.strictEqual(docker.execCalls.length, 0);
  });

  describe('workaround herdr: prompts multilínea nunca viajan con \\n en el argv', () => {
    it('pi con historia multilínea: se escribe el fichero y el argv lleva @fichero + una línea', async () => {
      const { orch, docker } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ story: 'titulo\n\ncuerpo con\nsaltos' }));
      assert.deepStrictEqual(argv, [
        'bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen',
        '@' + Orchestrator.TASK_FILE, 'Trabaja la tarea del ticket adjunta en el fichero.',
      ]);
      assert.strictEqual(docker.injectCalls.length, 1);
      assert.match(docker.injectCalls[0].cmd.join(' '), new RegExp(Orchestrator.TASK_FILE.replace(/[/\.]/g, '.')));
      assert.strictEqual(docker.injectCalls[0].data, 'titulo\n\ncuerpo con\nsaltos');
      assert.ok(argv.every((a) => !a.includes('\n')), 'ningún elemento del argv lleva saltos de línea');
    });

    it('historia multilínea con fallback pelado (sin bond): también va por fichero', async () => {
      const { orch, docker } = makeOrchestrator();
      docker.probeResult = 1;
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ story: 'a\nb' }));
      assert.deepStrictEqual(argv, ['pi', '--model', 'llamaswap/flash-halogen', '@' + Orchestrator.TASK_FILE, 'Trabaja la tarea del ticket adjunta en el fichero.']);
      assert.strictEqual(docker.injectCalls.length, 1);
    });

    it('agente distinto de pi con historia multilínea: saltos colapsados a espacios', async () => {
      const { orch, docker } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'claude', story: 'uno\ndos' }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'claude', '--', '--dangerously-skip-permissions', 'uno dos']);
      assert.strictEqual(docker.injectCalls.length, 0);
    });

    it('si escribir el fichero falla, se colapsan los saltos (nunca \\n en argv)', async () => {
      const { orch, docker } = makeOrchestrator();
      docker.injectOk = false;
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ story: 'uno\n  dos' }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen', 'uno dos']);
    });

    it('promptOverride multilínea (nudge) también va por fichero', async () => {
      const { orch } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket(), 'paso 1\npaso 2');
      assert.ok(argv.every((a) => !a.includes('\n')));
      assert.ok(argv.includes('@' + Orchestrator.TASK_FILE));
    });
  });

  describe('D-M1 / D-M2: default_model en lanzador', () => {
    it('ticket sin model y agente pi con default_model: inyecta --model <default_model>', async () => {
      const { orch } = makeOrchestrator({ defaultModel: 'llamaswap/flash-halogen' });
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ model: undefined }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
    });

    it('ticket con modelo explícito manda sobre default_model', async () => {
      const { orch } = makeOrchestrator({ defaultModel: 'llamaswap/otro-modelo' });
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ model: 'llamaswap/flash-halogen' }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
    });

    it('ticket sin modelo y sin default_model: comportamiento actual sin --model', async () => {
      const { orch } = makeOrchestrator({ defaultModel: null });
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ model: undefined }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'pi', '--', 'como usuario quiero X']);
    });

    it('agente distinto de pi no recibe --model aunque haya default_model', async () => {
      const { orch } = makeOrchestrator({ defaultModel: 'llamaswap/flash-halogen' });
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'claude', model: undefined }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'claude', '--', '--dangerously-skip-permissions', 'como usuario quiero X']);
    });

    it('agy: bond tui inyecta --dangerously-skip-permissions e -i tras --', async () => {
      const { orch } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'agy', model: undefined, story: 'mi tarea agy' }));
      assert.deepStrictEqual(argv, [
        'bond',
        'tui',
        '--agent',
        'agy',
        '--',
        '--dangerously-skip-permissions',
        '-i',
        'mi tarea agy',
      ]);
    });

    it('agy con prompt con saltos de línea se colapsa a una línea con -i', async () => {
      const { orch } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'agy', story: 'linea 1\nlinea 2' }));
      assert.deepStrictEqual(argv, [
        'bond',
        'tui',
        '--agent',
        'agy',
        '--',
        '--dangerously-skip-permissions',
        '-i',
        'linea 1 linea 2',
      ]);
    });

    it('agy fallback pelado: agy --dangerously-skip-permissions -i <prompt>', () => {
      const { orch } = makeOrchestrator();
      const argv = orch.bareAgentCommand(ticket({ agent: 'agy', story: 'tarea agy' }), ['tarea agy']);
      assert.deepStrictEqual(argv, ['agy', '--dangerously-skip-permissions', '-i', 'tarea agy']);
    });

    it('agy sin historia ni prompt: sin -i (agy sale con 2 ante un -i suelto y el run moría al arrancar)', async () => {
      const { orch } = makeOrchestrator();
      const argv = await orch.resolveAgentCommand('ctr-1', ticket({ agent: 'agy', model: undefined, story: '', prompt: '' }));
      assert.deepStrictEqual(argv, ['bond', 'tui', '--agent', 'agy', '--', '--dangerously-skip-permissions']);
      assert.deepStrictEqual(orch.bareAgentCommand(ticket({ agent: 'agy', story: '' }), []), ['agy', '--dangerously-skip-permissions']);
    });

    it('fallback pelado (agentCommandFor): ticket sin model y con default_model usa pi --model <default_model>', () => {
      const { orch } = makeOrchestrator({ defaultModel: 'llamaswap/flash-halogen' });
      const argv = orch.agentCommandFor(ticket({ model: undefined }));
      assert.deepStrictEqual(argv, ['pi', '--model', 'llamaswap/flash-halogen', 'como usuario quiero X']);
    });
  });

  describe('bondifyRepo: bondificación automática en el run (D-U)', () => {
    it('ya bondificado: no ejecuta bond init ni commit si .bond/bond.toml existe', async () => {
      const { orch, docker } = makeOrchestrator();
      docker.probeResult = 1; // probe fails when file already exists
      const res = await orch.bondifyRepo('ctr-1', ticket(), 'run-1');
      assert.strictEqual(res, false);
      assert.strictEqual(docker.execCalls.length, 1);
      assert.match(docker.execCalls[0].join(' '), /\.bond\/bond\.toml/);
    });

    it('bond ausente: no ejecuta bond init si bond no está en PATH', async () => {
      const { orch, docker } = makeOrchestrator();
      docker.probeResult = 127; // command -v bond fails
      const res = await orch.bondifyRepo('ctr-1', ticket(), 'run-1');
      assert.strictEqual(res, false);
      assert.strictEqual(docker.execCalls.length, 1);
      assert.match(docker.execCalls[0].join(' '), /command -v bond/);
    });

    it('init fail: si bond init falla, no ejecuta git commit y continúa sin lanzar error', async () => {
      class FailingInitDocker extends FakeBondDocker {
        override async exec(containerName: string, command: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
          this.execCalls.push(command);
          const cmdStr = command.join(' ');
          if (cmdStr.includes('command -v bond')) return { stdout: '', stderr: '', exitCode: 0 };
          if (cmdStr.includes('bond init')) return { stdout: '', stderr: 'init failed', exitCode: 1 };
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      const { orch } = makeOrchestrator();
      const docker = new FailingInitDocker();
      orch.dockerClient = docker;
      const res = await orch.bondifyRepo('ctr-1', ticket(), 'run-1');
      assert.strictEqual(res, false);
      assert.strictEqual(docker.execCalls.length, 2, 'probe and init, but no commit');
      assert.match(docker.execCalls[1].join(' '), /bond init --yes --agents pi/);
    });

    it('bondify false: no ejecuta ni el sondeo (cero exec)', async () => {
      const { orch, docker } = makeOrchestrator();
      const res = await orch.bondifyRepo('ctr-1', ticket({ bondify: false }), 'run-1');
      assert.strictEqual(res, false);
      assert.strictEqual(docker.execCalls.length, 0, 'con bondify=false no ejecuta ni el sondeo');
    });

    it('éxito: ejecuta bond init y commit chore: bond init cuando el repo no está bondificado', async () => {
      const { orch, docker } = makeOrchestrator();
      docker.probeResult = 0;
      const res = await orch.bondifyRepo('ctr-1', ticket({ agent: 'claude' }), 'run-1');
      assert.strictEqual(res, true);
      assert.strictEqual(docker.execCalls.length, 3, 'probe, init and commit');
      assert.match(docker.execCalls[1].join(' '), /bond init --yes --agents claude/);
      const commitCmd = docker.execCalls[2].join(' ');
      assert.match(commitCmd, /\/\.agents\//, 'los dirs de runtime van a .git/info/exclude');
      assert.match(commitCmd, /git add \.bond\/bond\.toml/, 'solo se stagea bond.toml (y AGENTS.md si procede)');
      assert.match(commitCmd, /git add AGENTS\.md/);
      assert.doesNotMatch(commitCmd, /git add -A/);
      assert.match(commitCmd, /git -c user\.name=bond-app -c user\.email=bond-app@localhost commit -q -m "chore: bond init"/);
    });
  });
});
