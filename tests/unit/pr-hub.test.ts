// Plan bond-app-ticket-desde-pr P5 (D5, D6, D8): PR de un hub (GitHub y Azure) y PR de un repo
// que está en un hub; montaje de ramas locales desde origin/<rama>; entrega con PRs existentes
// enlazadas, nuevas abiertas y enlaces a PRs hermanas en el cuerpo.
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
import { GitHubClient, type FetchLike } from '../../src/runner/github-client.ts';
import { AzureDevOpsClient } from '../../src/runner/azure-devops-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import { HubSession } from '../../src/core/hub-session.ts';
import { pullRequestBody } from '../../src/core/delivery.ts';

const PAT = 'a'.repeat(52);
const GH = 'ghp_' + 'x'.repeat(36);

type Call = { url: string; method: string; body?: string };
function fakeFetch(routes: (c: Call) => { status: number; json?: unknown }, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    const c = { url, method: init.method, body: init.body };
    calls.push(c);
    const r = routes(c);
    return { ok: r.status < 400, status: r.status, text: async () => (r.json === undefined ? '' : JSON.stringify(r.json)) };
  };
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-pr-hub-test-'));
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

describe('P5: PR de un hub (GitHub y Azure), descubrimiento de hubs, montaje y entrega', () => {
  it('(A) PR de un hub en Azure y GitHub: resolve devuelve hub.repos con branch_exists/pr_url y POST /tickets crea ticket hub', async () => {
    const h = harness();
    const server = createServer(h.orch);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const req = (method: string, p: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Authorization: 'Bearer tok-123456789012345678', 'Content-Type': 'application/json' } }, (res) => {
        let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, body: raw ? JSON.parse(raw) : null }));
      });
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });

    try {
      const ismHubToml = [
        'name = "ismHUB"',
        'base = "develop"',
        '[repos.api]',
        'url = "../navis-api"',
        'path = "repos/navis-api"',
        'base = "develop"',
        '[repos.web]',
        'url = "../navis-web"',
        'path = "repos/navis-web"',
        'base = "develop"',
      ].join('\n');

      h.settings.setAzureDevOpsCredential('https://dev.azure.com/veltechai', PAT, 'Ana', true);
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.url.includes('/repositories/ismHUB/pullrequests/17?')) {
          return {
            status: 200,
            json: { pullRequestId: 17, title: 'Vertical auth', description: 'Desc', status: 'active', sourceRefName: 'refs/heads/feat/auth', targetRefName: 'refs/heads/develop' },
          };
        }
        if (c.url.includes('/repositories/ismHUB/items?path=%2Fhub.toml')) {
          return { status: 200, json: { content: ismHubToml } };
        }
        if (c.url.includes('/repositories/navis-api/pullrequests?searchCriteria.sourceRefName=refs%2Fheads%2Ffeat%2Fauth')) {
          return { status: 200, json: { value: [{ pullRequestId: 21 }] } };
        }
        if (c.url.includes('/repositories/navis-web/pullrequests?')) {
          return { status: 200, json: { value: [] } };
        }
        if (c.url.includes('/repositories/navis-web/refs?')) {
          return { status: 200, json: { value: [] } };
        }
        return { status: 404 };
      }));

      const resolved = await req('GET', `/api/v1/prs/resolve?url=${encodeURIComponent('https://dev.azure.com/veltechai/NAVIS/_git/ismHUB/pullrequest/17')}`);
      assert.strictEqual(resolved.status, 200);
      assert.strictEqual(resolved.body.is_hub, true);
      assert.strictEqual(resolved.body.hub.name, 'ismHUB');
      assert.deepStrictEqual(resolved.body.hub.repos, [
        {
          name: 'api',
          url: 'https://dev.azure.com/veltechai/NAVIS/_git/navis-api',
          base: 'develop',
          branch_exists: true,
          pr_url: 'https://dev.azure.com/veltechai/NAVIS/_git/navis-api/pullrequest/21',
        },
        {
          name: 'web',
          url: 'https://dev.azure.com/veltechai/NAVIS/_git/navis-web',
          base: 'develop',
          branch_exists: false,
          pr_url: null,
        },
      ]);

      const created = await req('POST', '/api/v1/tickets', {
        source_pr_url: 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB/pullrequest/17',
        agent: 'pi',
      });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      assert.strictEqual(created.body.mode, 'hub');
      assert.strictEqual(created.body.hub_url, 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB');
      assert.strictEqual(created.body.hub_base, 'develop');
      assert.strictEqual(created.body.target_branch, 'feat/auth');
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('(B) PR de un repo en un hub (Azure y GitHub): descubre hubs con caché, resuelve con ?hub_url y crea hub o repo único', async () => {
    const h = harness();
    const server = createServer(h.orch);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const req = (method: string, p: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Authorization: 'Bearer tok-123456789012345678', 'Content-Type': 'application/json' } }, (res) => {
        let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, body: raw ? JSON.parse(raw) : null }));
      });
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });

    try {
      // Azure: org has 2 hubs (ismHUB and otherHUB) that list navis-api via relative URL.
      const azCalls: Call[] = [];
      const ismToml = 'name = "ismHUB"\nbase = "develop"\n[repos.api]\nurl = "../navis-api"\npath = "repos/api"\nbase = "develop"\n';
      const otherToml = 'name = "otherHUB"\nbase = "main"\n[repos.api]\nurl = "../navis-api"\npath = "repos/api"\nbase = "main"\n[repos.worker]\nurl = "../navis-worker"\npath = "repos/worker"\nbase = "main"\n';

      h.settings.setAzureDevOpsCredential('https://dev.azure.com/veltechai', PAT, 'Ana', true);
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.url.includes('/_apis/git/repositories?')) {
          return {
            status: 200,
            json: {
              value: [
                { name: 'ismHUB', project: { name: 'NAVIS' }, defaultBranch: 'refs/heads/develop' },
                { name: 'otherHUB', project: { name: 'NAVIS' }, defaultBranch: 'refs/heads/main' },
                { name: 'navis-api', project: { name: 'NAVIS' }, defaultBranch: 'refs/heads/develop' },
                { name: 'navis-worker', project: { name: 'NAVIS' }, defaultBranch: 'refs/heads/main' },
              ],
            },
          };
        }
        if (c.url.includes('/repositories/navis-api/pullrequests/30?')) {
          return { status: 200, json: { pullRequestId: 30, title: 'Fix api', status: 'active', sourceRefName: 'refs/heads/feat/v1', targetRefName: 'refs/heads/develop' } };
        }
        if (c.url.includes('/repositories/ismHUB/items?path=%2Fhub.toml')) return { status: 200, json: { content: ismToml } };
        if (c.url.includes('/repositories/otherHUB/items?path=%2Fhub.toml')) return { status: 200, json: { content: otherToml } };
        if (c.url.includes('/repositories/navis-worker/pullrequests?')) return { status: 200, json: { value: [] } };
        if (c.url.includes('/repositories/navis-worker/refs?')) return { status: 200, json: { value: [{ name: 'refs/heads/feat/v1', objectId: 'a'.repeat(40) }] } };
        return { status: 404 };
      }, azCalls));

      const r1 = await req('GET', `/api/v1/prs/resolve?url=${encodeURIComponent('https://dev.azure.com/veltechai/NAVIS/_git/navis-api/pullrequest/30')}`);
      assert.strictEqual(r1.status, 200);
      assert.strictEqual(r1.body.is_hub, false);
      assert.deepStrictEqual(r1.body.hubs, [
        { url: 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB', name: 'ismHUB' },
        { url: 'https://dev.azure.com/veltechai/NAVIS/_git/otherHUB', name: 'otherHUB' },
      ]);
      assert.strictEqual(r1.body.hub.name, 'ismHUB');

      // Second resolve with ?hub_url=...otherHUB uses cached listRepositories & cached hub.toml!
      const callsBefore = azCalls.length;
      const r2 = await req('GET', `/api/v1/prs/resolve?url=${encodeURIComponent('https://dev.azure.com/veltechai/NAVIS/_git/navis-api/pullrequest/30')}&hub_url=${encodeURIComponent('https://dev.azure.com/veltechai/NAVIS/_git/otherHUB')}`);
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(r2.body.hub.name, 'otherHUB');
      assert.strictEqual(r2.body.hub.repos[1].branch_exists, true);
      const newCalls = azCalls.slice(callsBefore);
      assert.ok(!newCalls.some((c) => c.url.includes('/_apis/git/repositories?')), 'listRepositories cacheado');
      assert.ok(!newCalls.some((c) => c.url.includes('includeContent=true')), 'hub.toml cacheado');

      // Create hub ticket choosing otherHUB -> hub_base comes from otherHUB's hub.toml ('main')
      const createdHub = await req('POST', '/api/v1/tickets', {
        source_pr_url: 'https://dev.azure.com/veltechai/NAVIS/_git/navis-api/pullrequest/30',
        hub_url: 'https://dev.azure.com/veltechai/NAVIS/_git/otherHUB',
      });
      assert.strictEqual(createdHub.status, 201, JSON.stringify(createdHub.body));
      assert.strictEqual(createdHub.body.mode, 'hub');
      assert.strictEqual(createdHub.body.hub_url, 'https://dev.azure.com/veltechai/NAVIS/_git/otherHUB');
      assert.strictEqual(createdHub.body.hub_base, 'main');
      assert.strictEqual(createdHub.body.target_branch, 'feat/v1');

      // GitHub: favorite hub lists octo/api -> proposed in hubs; without hub_url -> single-repo ticket
      h.settings.setGitHubCredential(GH, 'ana');
      h.settings.setFavoriteRepos(['https://github.com/octo/gh-hub']);
      const ghHubToml = Buffer.from('name = "gh-hub"\nbase = "main"\n[repos.api]\nurl = "../api"\npath = "repos/api"\nbase = "main"\n').toString('base64');
      h.orch.github = new GitHubClient(fakeFetch((c) => {
        const p = new URL(c.url).pathname;
        if (p === '/repos/octo/api/pulls/5') {
          return { status: 200, json: { number: 5, html_url: 'https://github.com/octo/api/pull/5', title: 'GH PR', body: '', state: 'open', draft: false, head: { ref: 'feat/gh', repo: { full_name: 'octo/api' } }, base: { ref: 'main', repo: { full_name: 'octo/api' } } } };
        }
        if (p === '/repos/octo/gh-hub/contents/hub.toml') return { status: 200, json: { content: ghHubToml } };
        return { status: 404 };
      }));
      const ghRes = await req('GET', `/api/v1/prs/resolve?url=${encodeURIComponent('https://github.com/octo/api/pull/5')}`);
      assert.strictEqual(ghRes.status, 200);
      assert.deepStrictEqual(ghRes.body.hubs, [{ url: 'https://github.com/octo/gh-hub', name: 'gh-hub' }]);
      const single = await req('POST', '/api/v1/tickets', { source_pr_url: 'https://github.com/octo/api/pull/5' });
      assert.strictEqual(single.status, 201);
      assert.strictEqual(single.body.mode, 'single');
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('(C) HubSession.mountExisting con targetBranch crea rama local desde origin/<rama> en hub y repos que la tienen, sin moverse de la base', async () => {
    const execs: string[][] = [];
    const hubToml = [
      'name = "h"',
      'base = "develop"',
      '[repos.with-branch]',
      'url = "https://github.com/o/with-branch.git"',
      'path = "repos/with-branch"',
      'base = "develop"',
      '[repos.without-branch]',
      'url = "https://github.com/o/without-branch.git"',
      'path = "repos/without-branch"',
      'base = "main"',
    ].join('\n');

    const fakeDocker = {
      exec: async (_ctr: string, cmd: string[]) => {
        execs.push(cmd);
        const joined = cmd.join(' ');
        if (joined.includes('cat /workspace/hub/hub.toml')) return { stdout: hubToml, stderr: '', exitCode: 0 };
        if (joined.includes('rev-parse --verify --quiet refs/remotes/origin/feat/pr-1')) {
          if (joined.includes('/workspace/repos/without-branch')) return { stdout: '', stderr: '', exitCode: 1 };
          return { stdout: 'abc\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      injectStdin: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    } as unknown as DockerClient;

    const session = new HubSession(fakeDocker, 'ctr-1');
    await session.mountExisting('https://github.com/o/hub.git', 'develop', GH, 'feat/pr-1');

    const joinedExecs = execs.map((c) => c.join(' '));
    assert.ok(joinedExecs.some((s) => s.includes('git -C /workspace/hub checkout -q -B develop origin/develop')));
    assert.ok(joinedExecs.some((s) => s.includes('git -C /workspace/hub branch -f feat/pr-1 origin/feat/pr-1')));
    assert.ok(joinedExecs.some((s) => s.includes('git -C /workspace/repos/with-branch checkout -q -B develop origin/develop')));
    assert.ok(joinedExecs.some((s) => s.includes('git -C /workspace/repos/with-branch branch -f feat/pr-1 origin/feat/pr-1')));
    assert.ok(!joinedExecs.some((s) => s.includes('/workspace/repos/without-branch branch -f')));
  });

  it('(D) deliverHub: enlaza PR existente (created:false), abre PR nueva (created:true) y enlaza URLs hermanas en pullRequestBody', async () => {
    const h = harness();
    try {
      h.settings.setGitHubCredential(GH, 'ana');
      const t = h.tickets.create({
        id: 'gh-octo-hub-pr-7',
        title: 'Vertical feature',
        hub_url: 'https://github.com/octo/hub.git',
        hub_base: 'main',
        target_branch: 'feat/v',
        source_pr_url: 'https://github.com/octo/hub/pull/7',
      });
      const run = h.orch.createRun(t.id);
      const apiUrl = 'https://github.com/octo/api.git';
      const webUrl = 'https://github.com/octo/web.git';
      h.orch.runRepo.update(run.id, {
        state: 'running',
        container_name: 'ctr-1',
        hub_analysis: {
          status: 'ready',
          hub: 'h',
          created: false,
          repos: [
            { name: 'api', path: 'repos/api', url: apiUrl, base: 'main', link: 'submodule' },
            { name: 'web', path: 'repos/web', url: webUrl, base: 'main', link: 'submodule' },
          ],
          gaps: [],
          warnings: [],
          agent_summary: null,
          checked_at: new Date().toISOString(),
        },
      });

      const anyDocker = h.orch.dockerClient as unknown as {
        exec: (c: string, cmd: string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
        injectStdin: (c: string, cmd: string[], input: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
      };
      anyDocker.exec = async (_c, cmd) => {
        if (cmd.join(' ').includes('bond-commit')) return { stdout: `head=${'a'.repeat(40)}\n`, stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      };
      anyDocker.injectStdin = async () => ({ stdout: '', stderr: '', exitCode: 0 });
      (h.orch as unknown as Record<string, unknown>).hubSessionOf = () => ({
        worktreeOf: async (dir: string) => `/wt/${dir.split('/').pop()}`,
        hasBranch: async (dir: string) => dir !== '/workspace/hub',
        bundleBranch: async () => 'b'.repeat(40),
        runner: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      });

      const bodies: Record<string, string> = {};
      h.orch.github = new GitHubClient(fakeFetch((c) => {
        const u = new URL(c.url);
        if (c.method === 'GET' && u.pathname === '/repos/octo/api/pulls') {
          return { status: 200, json: [{ number: 12, html_url: 'https://github.com/octo/api/pull/12' }] };
        }
        if (c.method === 'GET' && u.pathname === '/repos/octo/web/pulls') {
          return { status: 200, json: [] };
        }
        if (c.method === 'POST' && u.pathname === '/repos/octo/api/pulls') {
          bodies.api = JSON.parse(c.body!).body;
          return { status: 422, json: { message: 'Validation Failed' } };
        }
        if (c.method === 'POST' && u.pathname === '/repos/octo/web/pulls') {
          bodies.web = JSON.parse(c.body!).body;
          return { status: 201, json: { number: 34, html_url: 'https://github.com/octo/web/pull/34' } };
        }
        return { status: 404 };
      }));

      const delivered = await h.orch.deliverRun(run.id);
      assert.strictEqual(delivered.state, 'finished');
      assert.strictEqual(delivered.repo_states!.api.pr_url, 'https://github.com/octo/api/pull/12');
      assert.strictEqual(delivered.repo_states!.web.pr_url, 'https://github.com/octo/web/pull/34');
      assert.match(bodies.web, /\[api\]\(https:\/\/github\.com\/octo\/api\/pull\/12\)/, 'el cuerpo enlaza la PR hermana');

      const bodyDirect = pullRequestBody(t, run, [], {
        base: 'main',
        others: [{ name: 'api', url: 'https://github.com/octo/api/pull/12' }, { name: 'web', url: null }],
      });
      assert.match(bodyDirect, /Mismo ticket en: \[api\]\(https:\/\/github\.com\/octo\/api\/pull\/12\), web/);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});
