// Plan bond-app-ticket-desde-pr P4: integración del montaje de un hub de Azure con URLs relativas (formato ismHUB) usando remotos git locales.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { useHcSandbox } from '../helpers/hc-sandbox.ts';

const execFileAsync = promisify(execFile);
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

async function makeBareRepo(baseDir: string, name: string, branch: string, files: Record<string, string>): Promise<string> {
  const bare = path.join(baseDir, `${name}.git`);
  const work = path.join(baseDir, `${name}-work`);
  await execFileAsync('git', ['init', '--bare', bare]);
  await execFileAsync('git', ['clone', bare, work]);
  await execFileAsync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', work, 'config', 'user.name', 'Tester']);
  await execFileAsync('git', ['-C', work, 'checkout', '-b', branch]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(work, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  await execFileAsync('git', ['-C', work, 'add', '-A']);
  await execFileAsync('git', ['-C', work, 'commit', '-m', `init ${name}`]);
  await execFileAsync('git', ['-C', work, 'push', 'origin', branch]);
  await execFileAsync('chmod', ['-R', '777', bare]);
  return bare;
}

describe('Integration: Azure hub mount with relative URLs (P4)', () => {
  let tempDir: string;
  let bareHub: string;
  let bareSub: string;
  let orchestrator: Orchestrator;
  const cleanupRuns: string[] = [];

  const hubUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB';
  const subUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python';
  const pat = 'a'.repeat(52);

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-az-hub-'));
    bareSub = await makeBareRepo(tempDir, 'sub', 'develop', {
      'README.md': '# graph retrieval\n',
      '.bond/bond.toml': 'agents = ["pi"]\ndefault_agent = "pi"\n',
    });
    const hubToml = [
      'name = "ismHUB"',
      'base = "develop"',
      '',
      '[repos.graph-retrieval]',
      'url = "../navis-graph-retrieval-api-python"',
      'path = "repos/navis-graph-retrieval-api-python"',
      'base = "develop"',
      'link = "submodule"',
      '',
    ].join('\n');
    bareHub = await makeBareRepo(tempDir, 'hub', 'develop', {
      'hub.toml': hubToml,
      '.bond/bond.toml': 'agents = ["pi"]\ndefault_agent = "pi"\n',
    });

    const db = initDatabase(':memory:');
    const settingsRepo = new SettingsRepository(db);
    settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/veltechai', pat, 'Ana', true);
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      settingsRepo,
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      loadConfig({
        agentCommand: ['bash'],
        analysisCommand: 'off',
        dataDir: tempDir,
        dbPath: ':memory:',
        instanceId: `test-azhub-${Date.now()}`,
        reconcileIntervalMs: 0,
      })
    );
  });

  after(async () => {
    for (const r of cleanupRuns) {
      try {
        await orchestrator.cancelRun(r);
      } catch {
        // ignore
      }
    }
    await orchestrator.stop();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('monta un hub de Azure con URL relativa ../repo desde remotos locales y resuelve el repo en su rama', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'ticket-az-hub-mount',
      title: 'Azure hub mount',
      hub_url: hubUrl,
      hub_base: 'develop',
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    const started = await orchestrator.startRunForTest(run.id, {
      extraMounts: [`${bareHub}:/workspace/bare-hub.git:ro`, `${bareSub}:/workspace/bare-sub.git:ro`],
      gitInsteadOf: {
        [hubUrl]: '/workspace/bare-hub.git',
        [subUrl]: '/workspace/bare-sub.git',
      },
    });
    assert.strictEqual(started.state, 'analyzing');

    const analysisPromise = orchestrator.analysisOf(run.id);
    const analyzed = analysisPromise ? await analysisPromise : orchestrator.runRepo.get(run.id)!;
    assert.ok(analyzed.hub_analysis, 'hub_analysis debe existir');
    assert.strictEqual(analyzed.hub_analysis!.repos.length, 1);
    assert.strictEqual(analyzed.hub_analysis!.repos[0].url, subUrl);

    const subHead = await orchestrator.dockerClient.exec(
      started.container_name!,
      ['git', '-C', '/workspace/hub/repos/navis-graph-retrieval-api-python', 'branch', '--show-current']
    );
    assert.strictEqual(subHead.exitCode, 0);
    assert.strictEqual(subHead.stdout.trim(), 'develop');
  });
});
