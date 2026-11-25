// Plan bond-app-ticket-desde-pr P4: modo hub en Azure DevOps y URLs relativas en hub.toml.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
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
import { AzureDevOpsClient } from '../../src/runner/azure-devops-client.ts';
import type { FetchLike } from '../../src/runner/github-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import {
  fixedGaps,
  parseHubToml,
  repoNameFromUrl,
  resolveHubRepoUrl,
  setRepoUrlInHubToml,
} from '../../src/core/hub.ts';
import { HubSession } from '../../src/core/hub-session.ts';
import { assertHubPushTarget, PushNotAllowedError } from '../../src/core/delivery.ts';

const PAT = 'a'.repeat(52);
const GH_TOKEN = 'ghp_' + 'x'.repeat(36);

function fakeFetch(routes: (c: { url: string; method: string; body?: string }) => { status: number; json?: unknown }): FetchLike {
  return async (url, init) => {
    const r = routes({ url, method: init.method, body: init.body });
    return { ok: r.status < 400, status: r.status, text: async () => (r.json === undefined ? '' : JSON.stringify(r.json)) };
  };
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-az-'));
  const db = initDatabase(':memory:');
  const settings = new SettingsRepository(db);
  const tickets = new TicketRepository(db);
  const orch = new Orchestrator(
    tickets,
    new RunRepository(db),
    settings,
    new EventBus(new EventRepository(db)),
    new DockerClient(),
    loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: 'tok-123456789012345678', analysisCommand: 'off', deliveryRetryDelaysMs: [0] }),
    async () => {},
    new FakeHcClient() as never
  );
  return { tempDir, settings, tickets, orch };
}

describe('P4: URLs relativas en hub.toml y modo hub en Azure DevOps', () => {
  it('resolveHubRepoUrl y parseHubToml resuelven URLs relativas como git submodule (ismHUB y GitHub)', () => {
    assert.strictEqual(
      resolveHubRepoUrl('../navis-graph-retrieval-api-python', 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB'),
      'https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python'
    );
    assert.strictEqual(
      resolveHubRepoUrl('../x', 'https://acme.visualstudio.com/Proj/_git/hub'),
      'https://dev.azure.com/acme/Proj/_git/x'
    );
    assert.strictEqual(
      resolveHubRepoUrl('../x', 'https://github.com/o/hub.git'),
      'https://github.com/o/x.git'
    );
    assert.strictEqual(
      resolveHubRepoUrl('../x', 'https://github.com/o/hub'),
      'https://github.com/o/x'
    );
    assert.strictEqual(
      resolveHubRepoUrl('../x.git', 'https://github.com/o/hub.git'),
      'https://github.com/o/x.git'
    );
    // Sin remoto base o URL absoluta de otro host, no cambia
    assert.strictEqual(resolveHubRepoUrl('../x', null), '../x');
    assert.strictEqual(resolveHubRepoUrl('https://gitlab.com/o/x.git', 'https://github.com/o/hub.git'), 'https://gitlab.com/o/x.git');

    const ismHubToml = [
      'name = "ismHUB"',
      'base = "develop"',
      '',
      '[repos.graph-retrieval]',
      'url = "../navis-graph-retrieval-api-python"',
      'path = "repos/navis-graph-retrieval-api-python"',
      'base = "develop"',
      'link = "submodule"',
    ].join('\n');
    const parsed = parseHubToml(ismHubToml, 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB');
    assert.strictEqual(parsed.name, 'ismHUB');
    assert.strictEqual(parsed.base, 'develop');
    assert.deepStrictEqual(parsed.repos, [{
      name: 'navis-graph-retrieval-api-python'.replace('navis-graph-retrieval-api-python', 'graph-retrieval'),
      path: 'repos/navis-graph-retrieval-api-python',
      url: 'https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python',
      base: 'develop',
      link: 'submodule',
    }]);

    assert.strictEqual(repoNameFromUrl('https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python'), 'navis-graph-retrieval-api-python');
    const updated = setRepoUrlInHubToml('[repos.a]\npath = "repos/a"\n', 'a', 'https://dev.azure.com/acme/P/_git/a');
    assert.match(updated, /url\s+=\s+"https:\/\/dev\.azure\.com\/acme\/P\/_git\/a"/);
  });

  it('TicketRepository: hub_url acepta Azure en forma canónica y rechaza hosts no soportados', () => {
    const h = harness();
    try {
      const t = h.tickets.create({
        title: 'Azure hub',
        hub_url: 'https://veltechai.visualstudio.com/NAVIS/_git/ismHUB.git',
        hub_base: 'develop',
      });
      assert.strictEqual(t.mode, 'hub');
      assert.strictEqual(t.hub_url, 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB');
      assert.strictEqual(t.repo_url, 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB');
      assert.strictEqual(t.hub_base, 'develop');
      assert.throws(() => h.tickets.create({ title: 'bad', hub_url: 'https://gitlab.com/o/hub.git' }), /Invalid hub_url/);
    } finally {
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('HubSession.mountExisting: clona repos de Azure con PAT por stdin y deja repos de otro org como hueco', async () => {
    const clones: Array<{ url: string; dest: string; stdin: string; cmd: string[] }> = [];
    const hubToml = [
      'name = "ismHUB"',
      'base = "develop"',
      '[repos.graph-retrieval]',
      'url = "../navis-graph-retrieval-api-python"',
      'path = "repos/navis-graph-retrieval-api-python"',
      'base = "develop"',
      'link = "submodule"',
      '[repos.other-org]',
      'url = "https://dev.azure.com/other/P/_git/ext"',
      'path = "repos/ext"',
      'base = "main"',
      'link = "submodule"',
    ].join('\n');

    const fakeDocker = {
      exec: async (_ctr: string, cmd: string[]) => {
        const joined = cmd.join(' ');
        if (joined.includes('cat /workspace/hub/hub.toml')) return { stdout: hubToml, stderr: '', exitCode: 0 };
        if (joined.includes('ls-tree HEAD')) return { stdout: '', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      injectStdin: async (_ctr: string, cmd: string[], input: string) => {
        // runner-clone receives [..., '--', '--', url, dest]
        const dest = cmd[cmd.length - 1];
        const url = cmd[cmd.length - 2];
        clones.push({ url, dest, stdin: input, cmd });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    } as unknown as DockerClient;

    const session = new HubSession(fakeDocker, 'ctr-az');
    const tokenResolver = (url: string) => (url.includes('/veltechai/') ? PAT : null);
    const res = await session.mountExisting('https://dev.azure.com/veltechai/NAVIS/_git/ismHUB', 'develop', tokenResolver);

    assert.strictEqual(clones.length, 2);
    assert.deepStrictEqual(
      clones.map((c) => [c.url, c.dest, c.stdin]),
      [
        ['https://dev.azure.com/veltechai/NAVIS/_git/ismHUB', '/workspace/hub', `${PAT}\n`],
        ['https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python', '/workspace/repos/graph-retrieval', `${PAT}\n`],
      ]
    );
    for (const c of clones) {
      assert.ok(!c.cmd.join(' ').includes(PAT), 'el PAT nunca va en argv');
    }
    assert.ok(res.inaccessible['other-org'], 'repo de otra organización queda como hueco reportado, no error');
    const gaps = fixedGaps({
      hub: res.hub,
      inaccessible: res.inaccessible,
      missingBases: res.missingBases,
      missingAgents: [],
      checkFailures: [],
      proposedUrls: {},
    });
    assert.strictEqual(gaps.length, 1);
    assert.strictEqual(gaps[0].kind, 'repo_inaccessible');
    assert.match(gaps[0].message, /Azure DevOps/);
  });

  it('runHubDelivery y assertHubPushTarget: entrega repos de Azure con repoAccessFor y abre PRs en Azure', async () => {
    const h = harness();
    try {
      h.settings.setAzureDevOpsCredential('https://dev.azure.com/veltechai', PAT, 'Ana', true);
      const t = h.tickets.create({
        title: 'Azure hub delivery',
        hub_url: 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB',
        hub_base: 'develop',
      });
      const run = h.orch.createRun(t.id);
      const repoUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/navis-graph-retrieval-api-python';
      assertHubPushTarget(t, [repoUrl, t.hub_url!], repoUrl, t.target_branch, 'develop');
      assert.throws(() => assertHubPushTarget(t, [repoUrl], 'https://dev.azure.com/veltechai/NAVIS/_git/other', t.target_branch, 'develop'), PushNotAllowedError);

      h.orch.runRepo.update(run.id, {
        state: 'running',
        container_name: 'ctr-1',
        hub_analysis: {
          status: 'ready',
          hub: 'ismHUB',
          created: false,
          repos: [{ name: 'graph-retrieval', path: 'repos/navis-graph-retrieval-api-python', url: repoUrl, base: 'develop', link: 'submodule' }],
          gaps: [],
          warnings: [],
          agent_summary: null,
          checked_at: new Date().toISOString(),
        },
      });

      const pushes: Array<{ url: string; stdin: string }> = [];
      const anyDocker = h.orch.dockerClient as unknown as {
        exec: (c: string, cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
        injectStdin: (c: string, cmd: string[], input: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
      };
      anyDocker.exec = async (_c, cmd) => {
        if (cmd.join(' ').includes('bond-commit')) return { stdout: `head=${'a'.repeat(40)}\n`, stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      anyDocker.injectStdin = async (_c, cmd, input) => {
        // PUSH_SCRIPT args: ['bash', '-c', PUSH_SCRIPT, 'runner-push', repoUrl, ...]
        pushes.push({ url: cmd[4], stdin: input });
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      (h.orch as unknown as Record<string, unknown>).hubSessionOf = () => ({
        worktreeOf: async (dir: string) => `/wt/${dir.split('/').pop()}`,
        hasBranch: async (dir: string) => dir !== '/workspace/hub',
        bundleBranch: async () => 'b'.repeat(40),
        runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      });

      const prs: string[] = [];
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.method === 'POST' && c.url.includes('/pullrequests?')) {
          prs.push(c.url);
          return { status: 201, json: { pullRequestId: 99 } };
        }
        return { status: 404 };
      }));

      const delivered = await h.orch.deliverRun(run.id);
      assert.strictEqual(delivered.state, 'finished');
      assert.strictEqual(pushes.length, 1);
      assert.deepStrictEqual(pushes[0], { url: repoUrl, stdin: `${PAT}\n` });
      assert.strictEqual(prs.length, 1);
      assert.ok(prs[0].includes('veltechai/NAVIS/_apis/git/repositories/navis-graph-retrieval-api-python/pullrequests'));
      assert.strictEqual(delivered.repo_states!['graph-retrieval'].status, 'pr_opened');
      assert.strictEqual(delivered.repo_states!['graph-retrieval'].pr_number, 99);
      assert.strictEqual(delivered.repo_states!._hub_.status, 'no_changes');
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('GET /api/v1/repos/devcontainer?url=... detecta hubs de Azure con AzureDevOpsClient.isHub', async () => {
    const h = harness();
    const server = createServer(h.orch);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const req = (p: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { Authorization: 'Bearer tok-123456789012345678' } }, (res) => {
        let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, body: raw ? JSON.parse(raw) : null }));
      });
      r.on('error', reject);
      r.end();
    });
    try {
      const azUrl = 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB';
      // Sin PAT -> checked: false
      assert.deepStrictEqual((await req(`/api/v1/repos/devcontainer?url=${encodeURIComponent(azUrl)}`)).body, { devcontainer: false, hub: false, checked: false });
      // Con PAT -> consulta isHub
      h.settings.setAzureDevOpsCredential('https://dev.azure.com/veltechai', PAT, 'Ana', true);
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.url.includes('/items?path=%2Fhub.toml')) return { status: 200 };
        return { status: 404 };
      }));
      assert.deepStrictEqual((await req(`/api/v1/repos/devcontainer?url=${encodeURIComponent(azUrl)}&ref=develop`)).body, { devcontainer: false, hub: true, checked: true });
      // URL inválida -> 400
      assert.strictEqual((await req('/api/v1/repos/devcontainer?url=https://gitlab.com/a/b')).status, 400);
      // GitHub con owner/repo sigue igual
      h.settings.setGitHubCredential(GH_TOKEN, 'octo');
      h.orch.github.hasDevcontainer = async () => true;
      h.orch.github.isHub = async () => false;
      assert.deepStrictEqual((await req('/api/v1/repos/devcontainer?owner=octo&repo=api')).body, { devcontainer: true, hub: false, checked: true });
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});
