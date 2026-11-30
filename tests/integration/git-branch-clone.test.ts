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

// P3: every hc call of this file goes to a throwaway session, never the user's core.
const hcSandbox = useHcSandbox();
after(async () => {
  await hcSandbox.cleanup();
});

const execFileAsync = promisify(execFile);

describe('Integration: Git Clone and Branch Checkout (Criterion 4, 10, D14, N4)', () => {
  let orchestrator: Orchestrator;
  let dockerClient: DockerClient;
  let ticketRepo: TicketRepository;
  let runRepo: RunRepository;
  let tempDir: string;
  let bareDir: string;
  let workDir: string;
  const instanceId = `test-git-${Date.now()}`;
  let config: ReturnType<typeof loadConfig>;
  const cleanupRuns: string[] = [];

  const repoUrl = 'https://github.com/org/test-repo.git';
  const dummyToken = 'ghp_fakepatdummytoken1234567890';

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-test-git-'));
    bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-bare-'));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-app-work-'));

    // Initialize local bare git repo (no internet / no github.com)
    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['clone', bareDir, workDir]);
    await execFileAsync('git', ['-C', workDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', workDir, 'config', 'user.name', 'Tester']);
    await execFileAsync('git', ['-C', workDir, 'commit', '--allow-empty', '-m', 'initial commit on main']);
    await execFileAsync('git', ['-C', workDir, 'branch', '-M', 'main']);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'main']);

    // Create develop branch
    await execFileAsync('git', ['-C', workDir, 'checkout', '-b', 'develop']);
    await execFileAsync('git', ['-C', workDir, 'commit', '--allow-empty', '-m', 'develop commit']);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'develop']);

    // Create an existing branch on origin
    await execFileAsync('git', ['-C', workDir, 'checkout', '-b', 'feat/existing-branch']);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'feat/existing-branch']);

    // Create a PR branch on origin with its own commit (ahead of main)
    await execFileAsync('git', ['-C', workDir, 'checkout', 'main']);
    await execFileAsync('git', ['-C', workDir, 'checkout', '-b', 'feat/pr-branch']);
    await execFileAsync('git', ['-C', workDir, 'commit', '--allow-empty', '-m', 'pr branch commit']);
    await execFileAsync('git', ['-C', workDir, 'push', 'origin', 'feat/pr-branch']);

    // Ensure permissions allow reading by unprivileged runner
    await execFileAsync('chmod', ['-R', '777', bareDir]);

    config = loadConfig({
      agentCommand: ['bash'],
      dataDir: tempDir,
      dbPath: ':memory:',
      instanceId,
    });

    const db = initDatabase(':memory:');
    ticketRepo = new TicketRepository(db);
    runRepo = new RunRepository(db);
    const eventRepo = new EventRepository(db);
    const settingsRepo = new SettingsRepository(db);
    const eventBus = new EventBus(eventRepo);
    dockerClient = new DockerClient();

    orchestrator = new Orchestrator(
      ticketRepo,
      runRepo,
      settingsRepo,
      eventBus,
      dockerClient,
      config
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
    if (bareDir && fs.existsSync(bareDir)) {
      fs.rmSync(bareDir, { recursive: true, force: true });
    }
    if (workDir && fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('refuses startRun with no token and no stored GitHub credential (N4, D20)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-notoken',
      title: 'Missing token ticket',
      repo_url: repoUrl,
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    await assert.rejects(
      async () => {
        await orchestrator.startRun(run.id);
      },
      /No hay credencial de GitHub: conéctala en Ajustes/
    );
    assert.strictEqual(runRepo.get(run.id)!.state, 'ready', 'nothing was created');
  });

  it('clones with the stored GitHub credential when the launch brings no token (D20)', async () => {
    const settings = orchestrator.settingsRepo;
    settings.setGitHubCredential('gho_StoredFakeTokenForIntegration0123', 'octo-cat');
    try {
      const ticket = ticketRepo.create({
        id: 'ticket-stored-cred',
        title: 'Stored credential ticket',
        repo_url: repoUrl,
        base_branch: 'main',
        target_branch: 'feat/ticket-stored-cred',
      });
      const run = orchestrator.createRun(ticket.id);
      cleanupRuns.push(run.id);
      const startedRun = await orchestrator.startRunForTest(run.id, {
        extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
        gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
      });
      assert.strictEqual(startedRun.state, 'running');
      const branch = await dockerClient.exec(startedRun.container_name!, ['git', '-C', '/workspace/repo', 'branch', '--show-current']);
      assert.strictEqual(branch.stdout.trim(), 'feat/ticket-stored-cred');
      await orchestrator.cancelRun(run.id);
    } finally {
      settings.deleteGitHubCredential();
    }
  });

  it('refuses start when target_branch already exists on origin (N4)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-existing-branch',
      title: 'Existing branch ticket',
      repo_url: repoUrl,
      base_branch: 'main',
      target_branch: 'feat/existing-branch',
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    await assert.rejects(
      async () => {
        await orchestrator.startRunForTest(run.id, {
          githubToken: dummyToken,
          extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
          gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
        });
      },
      /Remote branch 'feat\/existing-branch' already exists on origin \(N4\)/
    );
  });

  it('allows existing remote branch when allowExistingRemoteBranch is true (N4)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-allowed-existing',
      title: 'Allowed existing branch ticket',
      repo_url: repoUrl,
      base_branch: 'main',
      target_branch: 'feat/existing-branch',
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    const startedRun = await orchestrator.startRunForTest(run.id, {
      githubToken: dummyToken,
      allowExistingRemoteBranch: true,
      extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
      gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
    });

    assert.strictEqual(startedRun.state, 'running');
    await orchestrator.cancelRun(run.id);
  });

  it('clones offline bare repo and checks out -B target_branch origin/base_branch (D14, N4)', async () => {
    const ticket = ticketRepo.create({
      id: 'ticket-checkout-success',
      title: 'Checkout success ticket',
      repo_url: repoUrl,
      base_branch: 'develop',
      target_branch: 'feat/ticket-checkout-success',
      bondify: false,
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    const startedRun = await orchestrator.startRunForTest(run.id, {
      githubToken: dummyToken,
      extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
      gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
    });

    assert.strictEqual(startedRun.state, 'running');
    const containerName = startedRun.container_name!;
    assert.ok(containerName);

    // Verify current branch in container is feat/ticket-checkout-success
    const branchRes = await dockerClient.exec(containerName, [
      'git',
      '-C',
      '/workspace/repo',
      'branch',
      '--show-current',
    ]);
    assert.strictEqual(branchRes.stdout.trim(), 'feat/ticket-checkout-success');

    // Verify head commit matches origin/develop commit
    const headCommit = await dockerClient.exec(containerName, [
      'git',
      '-C',
      '/workspace/repo',
      'rev-parse',
      'HEAD',
    ]);
    const developCommit = await dockerClient.exec(containerName, [
      'git',
      '-C',
      '/workspace/repo',
      'rev-parse',
      'origin/develop',
    ]);
    assert.strictEqual(headCommit.stdout.trim(), developCommit.stdout.trim());

    await orchestrator.cancelRun(run.id);
  });

  it('checks out origin/<target_branch> (with PR commits) when source_pr_url is set (P2, D4)', async () => {
    const ticket = ticketRepo.create({
      id: 'gh-org-test-repo-pr-7',
      title: 'PR branch checkout',
      repo_url: repoUrl,
      base_branch: 'main',
      target_branch: 'feat/pr-branch',
      source_pr_url: 'https://github.com/org/test-repo/pull/7',
      // No bondify commit on top: HEAD must be the PR's own commit.
      bondify: false,
    });
    const run = orchestrator.createRun(ticket.id);
    cleanupRuns.push(run.id);

    const startedRun = await orchestrator.startRunForTest(run.id, {
      githubToken: dummyToken,
      extraMounts: [`${bareDir}:/workspace/bare.git:ro`],
      gitInsteadOf: { [repoUrl]: '/workspace/bare.git' },
    });

    assert.strictEqual(startedRun.state, 'running');
    const containerName = startedRun.container_name!;
    assert.ok(containerName);

    const branchRes = await dockerClient.exec(containerName, [
      'git', '-C', '/workspace/repo', 'branch', '--show-current',
    ]);
    assert.strictEqual(branchRes.stdout.trim(), 'feat/pr-branch');

    const headCommit = await dockerClient.exec(containerName, [
      'git', '-C', '/workspace/repo', 'rev-parse', 'HEAD',
    ]);
    const prCommit = await dockerClient.exec(containerName, [
      'git', '-C', '/workspace/repo', 'rev-parse', 'origin/feat/pr-branch',
    ]);
    const mainCommit = await dockerClient.exec(containerName, [
      'git', '-C', '/workspace/repo', 'rev-parse', 'origin/main',
    ]);
    assert.strictEqual(headCommit.stdout.trim(), prCommit.stdout.trim());
    assert.notStrictEqual(headCommit.stdout.trim(), mainCommit.stdout.trim());

    await orchestrator.cancelRun(run.id);
  });
});
