// Plan bond-app-ticket-desde-pr P5 (D5): integración del montaje de un hub desde PR con remotos git locales.
// Verifica que hub y repos con origin/<rama> reciben la rama local <rama> sin moverse de la base,
// los repos sin <rama> quedan en su base, y `bond team` usa la rama local existente.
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

async function makeBareRepo(
  baseDir: string,
  name: string,
  baseBranch: string,
  files: Record<string, string>,
  extraBranch?: { name: string; file: [string, string] }
): Promise<string> {
  const bare = path.join(baseDir, `${name}.git`);
  const work = path.join(baseDir, `${name}-work`);
  await execFileAsync('git', ['init', '--bare', bare]);
  await execFileAsync('git', ['clone', bare, work]);
  await execFileAsync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
  await execFileAsync('git', ['-C', work, 'config', 'user.name', 'Tester']);
  await execFileAsync('git', ['-C', work, 'checkout', '-b', baseBranch]);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(work, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  await execFileAsync('git', ['-C', work, 'add', '-A']);
  await execFileAsync('git', ['-C', work, 'commit', '-m', `init ${name}`]);
  await execFileAsync('git', ['-C', work, 'push', 'origin', baseBranch]);
  if (extraBranch) {
    await execFileAsync('git', ['-C', work, 'checkout', '-b', extraBranch.name]);
    const full = path.join(work, extraBranch.file[0]);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, extraBranch.file[1]);
    await execFileAsync('git', ['-C', work, 'add', '-A']);
    await execFileAsync('git', ['-C', work, 'commit', '-m', `pr commit ${name}`]);
    await execFileAsync('git', ['-C', work, 'push', 'origin', extraBranch.name]);
  }
  await execFileAsync('chmod', ['-R', '777', bare]);
  return bare;
}

describe('Integration: Hub mount from PR with local branches (P5)', () => {
  let tempDir: string;
  let bareHub: string;
  let bareApi: string;
  let bareWeb: string;
  let orchestrator: Orchestrator;
  const cleanupRuns: string[] = [];

  const hubUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB';
  const apiUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/navis-api';
  const webUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/navis-web';
  const pat = 'a'.repeat(52);

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-pr-hub-'));
    bareApi = await makeBareRepo(
      tempDir,
      'api',
      'develop',
      { 'README.md': '# api\n', '.bond/bond.toml': 'agents = ["pi"]\ndefault_agent = "pi"\n' },
      { name: 'feat/vertical', file: ['pr.txt', 'from-pr\n'] }
    );
    bareWeb = await makeBareRepo(tempDir, 'web', 'main', {
      'README.md': '# web\n',
      '.bond/bond.toml': 'agents = ["pi"]\ndefault_agent = "pi"\n',
    });
    const hubToml = [
      'name = "ismHUB"',
      'base = "develop"',
      '',
      '[repos.api]',
      'url = "../navis-api"',
      'path = "repos/api"',
      'base = "develop"',
      'link = "submodule"',
      '',
      '[repos.web]',
      'url = "../navis-web"',
      'path = "repos/web"',
      'base = "main"',
      'link = "submodule"',
      '',
    ].join('\n');
    bareHub = await makeBareRepo(
      tempDir,
      'hub',
      'develop',
      { 'hub.toml': hubToml, '.bond/bond.toml': 'agents = ["pi"]\ndefault_agent = "pi"\n' },
      { name: 'feat/vertical', file: ['hub-pr.txt', 'hub-pr\n'] }
    );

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
        instanceId: `test-prhub-${Date.now()}`,
        reconcileIntervalMs: 0,
      })
    );
  });

  after(async () => {
    for (const r of cleanupRuns) {
      try {
        await orchestrator.cancelRun(r);
      } catch {}
    }
    await orchestrator.stop();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('crea rama local <rama> en hub y repos con origin/<rama> sin moverse de la base; repos sin ella quedan en su base', async () => {
    const ticket = orchestrator.ticketRepo.create({
      id: 'az-veltechai-pr-17',
      title: 'Vertical from PR',
      hub_url: hubUrl,
      hub_base: 'develop',
      target_branch: 'feat/vertical',
      source_pr_url: `${hubUrl}/pullrequest/17`,
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    const started = await orchestrator.startRunForTest(run.id, {
      extraMounts: [
        `${bareHub}:/workspace/bare-hub.git:ro`,
        `${bareApi}:/workspace/bare-api.git:ro`,
        `${bareWeb}:/workspace/bare-web.git:ro`,
      ],
      gitInsteadOf: {
        [hubUrl]: '/workspace/bare-hub.git',
        [apiUrl]: '/workspace/bare-api.git',
        [webUrl]: '/workspace/bare-web.git',
      },
    });
    assert.strictEqual(started.state, 'analyzing');
    const analysisPromise = orchestrator.analysisOf(run.id);
    if (analysisPromise) await analysisPromise;

    const ctr = started.container_name!;
    const hubCur = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub', 'branch', '--show-current']);
    assert.strictEqual(hubCur.stdout.trim(), 'develop');
    const hubPrBranch = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub', 'rev-parse', '--verify', 'refs/heads/feat/vertical']);
    assert.strictEqual(hubPrBranch.exitCode, 0, 'hub debe tener la rama local feat/vertical');

    const apiCur = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub/repos/api', 'branch', '--show-current']);
    assert.strictEqual(apiCur.stdout.trim(), 'develop');
    const apiPrFile = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub/repos/api', 'show', 'feat/vertical:pr.txt']);
    assert.strictEqual(apiPrFile.exitCode, 0);
    assert.strictEqual(apiPrFile.stdout.trim(), 'from-pr');

    const webCur = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub/repos/web', 'branch', '--show-current']);
    assert.strictEqual(webCur.stdout.trim(), 'main');
    const webPrBranch = await orchestrator.dockerClient.exec(ctr, ['git', '-C', '/workspace/hub/repos/web', 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/vertical']);
    assert.notStrictEqual(webPrBranch.exitCode, 0, 'repo sin la rama remota no debe tener feat/vertical');
  });
});
