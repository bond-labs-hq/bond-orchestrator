// Plan bond-app-ticket-desde-pr P1: a ticket from an existing PR or remote branch (GitHub or
// Azure Repos). URL parsing and ids, the REST clients (fake fetch), resolution and search in
// the orchestrator, and the API: POST /tickets with source_pr_url, /prs/resolve, /prs/search.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSourceUrl, prTicketId } from '../../src/core/pr-source.ts';
import { GitHubClient, type FetchLike } from '../../src/runner/github-client.ts';
import { AzureDevOpsClient } from '../../src/runner/azure-devops-client.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, SourceError } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const PAT = 'a'.repeat(52);
const GH = 'ghp_' + 'x'.repeat(36);

type Call = { url: string; method: string; headers: Record<string, string> };
function fakeFetch(routes: (c: Call) => { status: number; json?: unknown }, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    const c = { url, method: init.method, headers: init.headers };
    calls.push(c);
    const r = routes(c);
    return { ok: r.status < 400, status: r.status, text: async () => (r.json === undefined ? '' : JSON.stringify(r.json)) };
  };
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-prsource-test-'));
  const db = initDatabase(':memory:');
  const settingsRepo = new SettingsRepository(db);
  const tickets = new TicketRepository(db);
  const orch = new Orchestrator(tickets, new RunRepository(db), settingsRepo, new EventBus(new EventRepository(db)),
    new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: 'tok-123456789012345678' }), async () => {}, new FakeHcClient() as any);
  return { tempDir, settingsRepo, tickets, orch };
}

/** A GitHub API double: PR 7 of octo/api (feat/x -> main), PR 8 from a fork, PR 9 merged. */
function githubDouble(opts: { hub?: boolean } = {}) {
  return (c: Call) => {
    const u = new URL(c.url);
    const p = u.pathname;
    const pr = (n: number, extra: Record<string, unknown> = {}) => ({
      number: n, html_url: `https://github.com/octo/api/pull/${n}`, title: `PR ${n}`, body: 'Cuerpo de la PR', state: 'open', draft: false,
      user: { login: 'ana' }, head: { ref: 'feat/x', repo: { full_name: 'octo/api' } }, base: { ref: 'main', repo: { full_name: 'octo/api' } }, ...extra,
    });
    if (p === '/repos/octo/api/pulls/7') return { status: 200, json: pr(7) };
    if (p === '/repos/octo/api/pulls/8') return { status: 200, json: pr(8, { head: { ref: 'main', repo: { full_name: 'eve/api' } } }) };
    if (p === '/repos/octo/api/pulls/9') return { status: 200, json: pr(9, { state: 'closed', merged: true }) };
    if (p === '/repos/octo/api/pulls') return { status: 200, json: u.searchParams.get('head') === 'octo:feat/x' ? [{ number: 7 }] : [] };
    if (p === '/repos/octo/api/contents/hub.toml') return { status: opts.hub ? 200 : 404 };
    if (p.startsWith('/repos/octo/api/branches/')) return { status: decodeURIComponent(p.slice('/repos/octo/api/branches/'.length)) === 'wip/y' || decodeURIComponent(p.slice('/repos/octo/api/branches/'.length)) === 'feat/x' ? 200 : 404 };
    if (p === '/repos/octo/api') return { status: 200, json: { default_branch: 'trunk' } };
    if (p === '/search/issues') {
      return { status: 200, json: { items: [
        { html_url: 'https://github.com/octo/api/pull/7', title: 'PR 7', user: { login: 'ana' }, updated_at: '2026-11-25T10:00:00Z', draft: false },
        { html_url: 'https://github.com/octo/api/issues/3', title: 'issue, no PR' },
      ] } };
    }
    return { status: 404 };
  };
}

describe('Tickets desde una PR o rama (plan bond-app-ticket-desde-pr P1)', () => {
  it('lee URLs de PR y de rama de GitHub y Azure, y da el id de la PR', () => {
    const gh = parseSourceUrl('https://github.com/octo/api/pull/7/files');
    assert.deepStrictEqual(gh, { host: 'github', kind: 'pr', repo_url: 'https://github.com/octo/api.git', number: 7, github: { owner: 'octo', repo: 'api' } });
    assert.strictEqual(parseSourceUrl('https://github.com/octo/api/tree/feat/x-1')?.branch, 'feat/x-1');
    const az = parseSourceUrl('https://dev.azure.com/acme/Web%20App/_git/front/pullrequest/17?_a=files');
    assert.deepStrictEqual([az?.host, az?.kind, az?.repo_url, az?.number], ['azure', 'pr', 'https://dev.azure.com/acme/Web%20App/_git/front', 17]);
    const azb = parseSourceUrl('https://acme.visualstudio.com/P/_git/r?version=GBfeat%2Fy');
    assert.deepStrictEqual([azb?.kind, azb?.branch, azb?.repo_url], ['branch', 'feat/y', 'https://dev.azure.com/acme/P/_git/r']);
    for (const bad of ['https://github.com/octo/api', 'https://github.com/octo/api/issues/3', 'https://gitlab.com/o/r/-/merge_requests/1',
      'https://github.com/octo/api/tree/..', 'https://dev.azure.com/acme/P/_git/r?version=GT1.0', 'https://dev.azure.com/acme/P/_git/r', 'nope']) {
      assert.strictEqual(parseSourceUrl(bad), null, bad);
    }
    assert.strictEqual(prTicketId(gh), 'gh-octo-api-pr-7');
    assert.strictEqual(prTicketId(az), 'az-acme-pr-17');
    assert.strictEqual(prTicketId(azb), null, 'una rama sin PR no da id');
  });

  it('cliente de GitHub: PR (fork, mergeada), búsqueda que me implica o de un repo, PR por rama, rama por defecto', async () => {
    const calls: Call[] = [];
    const c = new GitHubClient(fakeFetch(githubDouble(), calls));
    const pr = await c.getPullRequest(GH, 'octo', 'api', 7);
    assert.deepStrictEqual([pr.head, pr.base, pr.state, pr.is_fork, pr.author], ['feat/x', 'main', 'open', false, 'ana']);
    assert.strictEqual((await c.getPullRequest(GH, 'octo', 'api', 8)).is_fork, true);
    assert.strictEqual((await c.getPullRequest(GH, 'octo', 'api', 9)).state, 'merged');
    const hits = await c.searchPullRequests(GH, 'login roto');
    assert.deepStrictEqual(hits.map((h) => h.url), ['https://github.com/octo/api/pull/7'], 'sin issues');
    assert.strictEqual(new URL(calls.at(-1)!.url).searchParams.get('q'), 'is:pr is:open involves:@me login roto');
    await c.searchPullRequests(GH, '', { owner: 'octo', repo: 'api' });
    assert.strictEqual(new URL(calls.at(-1)!.url).searchParams.get('q'), 'is:pr is:open repo:octo/api');
    assert.strictEqual(await c.findOpenPullRequestByHead(GH, 'octo', 'api', 'feat/x'), 7);
    assert.strictEqual(await c.findOpenPullRequestByHead(GH, 'octo', 'api', 'otra'), null);
    assert.strictEqual(await c.getDefaultBranch(GH, 'octo', 'api'), 'trunk');
    assert.ok(calls.every((k) => k.headers.Authorization === `Bearer ${GH}`));
  });

  it('filtros de la búsqueda: host (GitHub/Azure) y de quién (asignadas a mí, mías)', async () => {
    const h = harness();
    try {
      h.settingsRepo.setGitHubCredential(GH, 'ana');
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Ana', true);
      const gh: Call[] = [];
      h.orch.github = new GitHubClient(fakeFetch((c) => {
        const q = new URL(c.url).searchParams.get('q') ?? '';
        const n = q.includes('review-requested') ? 7 : q.includes('assignee') ? 8 : 9;
        return { status: 200, json: { items: [{ html_url: `https://github.com/octo/api/pull/${n}`, title: `PR ${n}`, updated_at: `2026-11-2${n - 6}T00:00:00Z` },
          ...(n === 8 ? [{ html_url: 'https://github.com/octo/api/pull/7', title: 'PR 7 (también asignada)', updated_at: '2026-11-21T00:00:00Z' }] : [])] } };
      }, gh));
      const az: Call[] = [];
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.url.includes('/connectionData')) return { status: 200, json: { authenticatedUser: { id: 'me-123', providerDisplayName: 'Ana' } } };
        if (c.url.includes('/_apis/git/repositories?')) return { status: 200, json: { value: [{ name: 'api', project: { name: 'P' } }] } };
        if (c.url.includes('/pullrequests?')) return { status: 200, json: { value: [{ pullRequestId: 17, title: 'Azure PR', creationDate: '2026-11-20T00:00:00Z', repository: { name: 'api', project: { name: 'P' } } }] } };
        return { status: 404 };
      }, az));
      const qs = () => gh.map((c) => new URL(c.url).searchParams.get('q'));

      const onlyGh = await h.orch.searchPullRequests('', undefined, { host: 'github', mine: 'assigned' });
      assert.deepStrictEqual(onlyGh.items.map((i) => i.number), [8, 7], 'revisor + asignado, sin duplicar, más recientes primero');
      assert.deepStrictEqual(qs().sort(), ['is:pr is:open assignee:@me', 'is:pr is:open review-requested:@me']);
      assert.strictEqual(az.length, 0, 'host GitHub: Azure no se consulta');

      gh.length = 0;
      await h.orch.searchPullRequests('login', undefined, { host: 'github', mine: 'author' });
      assert.deepStrictEqual(qs(), ['is:pr is:open author:@me login']);

      const onlyAz = await h.orch.searchPullRequests('', undefined, { host: 'azure', mine: 'author' });
      assert.deepStrictEqual(onlyAz.items.map((i) => [i.host, i.number]), [['azure', 17]]);
      assert.ok(az.some((c) => c.url.includes('searchCriteria.creatorId=me-123')), 'mías = creador');
      az.length = 0;
      await h.orch.searchPullRequests('', undefined, { host: 'azure', mine: 'assigned' });
      assert.ok(az.some((c) => c.url.includes('searchCriteria.reviewerId=me-123')), 'asignadas = revisor');
      assert.ok(!az.some((c) => c.url.includes('/connectionData')), 'el id del usuario queda en caché');

      gh.length = 0; az.length = 0;
      const all = await h.orch.searchPullRequests('', undefined, {});
      assert.deepStrictEqual(all.items.map((i) => i.host).sort(), ['azure', 'github']);
      assert.deepStrictEqual(qs(), ['is:pr is:open involves:@me']);
      assert.ok(!az.some((c) => /creatorId|reviewerId/.test(c.url)), 'sin filtro de quién en Azure');
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('cliente de Azure: PR (estado, fork), PRs activas de repo o proyecto, PR por rama, rama por defecto y hub', async () => {
    const repo = 'https://dev.azure.com/acme/P/_git/api';
    const calls: Call[] = [];
    const c = new AzureDevOpsClient(fakeFetch((k) => {
      if (k.url.includes('/pullrequests/17?')) return { status: 200, json: { pullRequestId: 17, title: 'T', description: 'D', status: 'active', sourceRefName: 'refs/heads/feat/z', targetRefName: 'refs/heads/develop', createdBy: { displayName: 'Ana' } } };
      if (k.url.includes('/pullrequests/18?')) return { status: 200, json: { pullRequestId: 18, status: 'abandoned', sourceRefName: 'refs/heads/a', targetRefName: 'refs/heads/b', forkSource: { name: 'x' } } };
      if (k.url.includes('/pullrequests?') && k.url.includes('sourceRefName')) return { status: 200, json: { value: [{ pullRequestId: 17 }] } };
      if (k.url.includes('/pullrequests?')) return { status: 200, json: { value: [{ pullRequestId: 17, title: 'T', isDraft: true, creationDate: '2026-11-20T00:00:00Z', repository: { name: 'api', project: { name: 'P' } } }] } };
      if (k.url.includes('/items?')) return { status: k.url.includes('version=feat%2Fz') ? 200 : 404 };
      if (/\/_git\/repositories\/api\?api-version/.test(k.url) || k.url.endsWith('/repositories/api?api-version=7.1')) return { status: 200, json: { defaultBranch: 'refs/heads/develop' } };
      return { status: 404 };
    }, calls));
    const pr = await c.getPullRequest(PAT, repo, 17);
    assert.deepStrictEqual([pr.url, pr.head, pr.base, pr.state, pr.is_fork], [`${repo}/pullrequest/17`, 'feat/z', 'develop', 'open', false]);
    const other = await c.getPullRequest(PAT, repo, 18);
    assert.deepStrictEqual([other.state, other.is_fork], ['closed', true]);
    const listed = await c.listActivePullRequests(PAT, 'https://dev.azure.com/acme', { project: 'P' });
    assert.deepStrictEqual(listed, [{ url: `${repo}/pullrequest/17`, number: 17, title: 'T', repo_url: repo, updated_at: '2026-11-20T00:00:00Z', draft: true }]);
    assert.ok(calls.at(-1)!.url.startsWith('https://dev.azure.com/acme/P/_apis/git/pullrequests?searchCriteria.status=active'));
    await c.listActivePullRequests(PAT, 'https://dev.azure.com/acme', { repoUrl: repo });
    assert.ok(calls.at(-1)!.url.startsWith('https://dev.azure.com/acme/P/_apis/git/repositories/api/pullrequests?'));
    assert.strictEqual(await c.findActivePullRequestByHead(PAT, repo, 'feat/z'), 17);
    assert.strictEqual(await c.getDefaultBranch(PAT, repo), 'develop');
    assert.strictEqual(await c.isHub(PAT, repo, 'feat/z'), true);
    assert.strictEqual(await c.isHub(PAT, repo, 'main'), false);
  });

  it('resolver: PR, rama con PR (es la PR), rama sin PR (base = la por defecto), sin credencial y no encontrada', async () => {
    const h = harness();
    try {
      await assert.rejects(() => h.orch.resolveSource('https://github.com/octo/api/pull/7'), (e: unknown) => e instanceof SourceError && e.code === 'github_not_configured');
      await assert.rejects(() => h.orch.resolveSource('https://example.com/x'), (e: unknown) => e instanceof SourceError && e.code === 'source_invalid');
      await assert.rejects(() => h.orch.resolveSource('https://dev.azure.com/acme/P/_git/api/pullrequest/1'), (e: unknown) => e instanceof SourceError && e.code === 'azure_not_configured');
      h.settingsRepo.setGitHubCredential(GH, 'ana');
      h.orch.github = new GitHubClient(fakeFetch(githubDouble()));
      const pr = await h.orch.resolveSource('https://github.com/octo/api/pull/7');
      assert.deepStrictEqual([pr.kind, pr.head, pr.base, pr.repo_url, pr.is_hub, pr.number], ['pr', 'feat/x', 'main', 'https://github.com/octo/api.git', false, 7]);
      const viaBranch = await h.orch.resolveSource('https://github.com/octo/api/tree/feat/x');
      assert.deepStrictEqual([viaBranch.kind, viaBranch.url], ['pr', 'https://github.com/octo/api/pull/7']);
      const bare = await h.orch.resolveSource('https://github.com/octo/api/tree/wip/y');
      assert.deepStrictEqual([bare.kind, bare.head, bare.base, bare.title], ['branch', 'wip/y', 'trunk', 'wip/y']);
      await assert.rejects(() => h.orch.resolveSource('https://github.com/octo/api/tree/nada'), (e: unknown) => e instanceof SourceError && e.code === 'source_not_found');
      await assert.rejects(() => h.orch.resolveSource('https://github.com/octo/api/pull/99'), (e: unknown) => e instanceof SourceError && e.code === 'source_not_found');
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('API: crear desde una PR (id, ramas, historia), una sola vez; forks, cerradas y hubs de Azure se niegan; repo y ramas no se editan', async () => {
    const h = harness();
    h.settingsRepo.setGitHubCredential(GH, 'ana');
    h.orch.github = new GitHubClient(fakeFetch(githubDouble()));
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
      const created = await req('POST', '/api/v1/tickets', { title: '', source_pr_url: 'https://github.com/octo/api/pull/7', agent: 'pi', repo_url: 'https://github.com/otro/repo', target_branch: 'feat/ignorada' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.body));
      const t = created.body;
      assert.deepStrictEqual([t.id, t.repo_url, t.base_branch, t.target_branch, t.title, t.source_pr_url, t.mode],
        ['gh-octo-api-pr-7', 'https://github.com/octo/api.git', 'main', 'feat/x', 'PR 7', 'https://github.com/octo/api/pull/7', 'single']);
      assert.match(t.story, /^PR #7: PR 7\nhttps:\/\/github\.com\/octo\/api\/pull\/7\n\nCuerpo de la PR$/);
      const again = await req('POST', '/api/v1/tickets', { title: 'otra vez', source_pr_url: 'https://github.com/octo/api/tree/feat/x' });
      assert.strictEqual(again.status, 400);
      assert.match(again.body.error, /already a ticket for this pull request/);
      assert.strictEqual((await req('POST', '/api/v1/tickets', { title: 'f', source_pr_url: 'https://github.com/octo/api/pull/8' })).body.error, 'source_fork');
      assert.strictEqual((await req('POST', '/api/v1/tickets', { title: 'm', source_pr_url: 'https://github.com/octo/api/pull/9' })).body.error, 'source_closed');
      const bare = await req('POST', '/api/v1/tickets', { title: 'Rama', source_pr_url: 'https://github.com/octo/api/tree/wip/y' });
      assert.strictEqual(bare.status, 201);
      assert.deepStrictEqual([bare.body.target_branch, bare.body.base_branch, bare.body.story], ['wip/y', 'trunk', null]);
      assert.match(bare.body.id, /^ticket-/);
      // Ramas y repo vienen de la PR.
      const patched = await req('PATCH', `/api/v1/tickets/${t.id}`, { target_branch: 'feat/otra' });
      assert.strictEqual(patched.status, 400);
      assert.match(JSON.stringify(patched.body), /existing PR or branch/);
      assert.strictEqual((await req('PATCH', `/api/v1/tickets/${t.id}`, { title: 'Nuevo título' })).status, 200, 'el resto sí se edita');
      // Resolver y buscar.
      const resolved = await req('GET', `/api/v1/prs/resolve?url=${encodeURIComponent('https://github.com/octo/api/pull/7')}`);
      assert.deepStrictEqual([resolved.status, resolved.body.head, resolved.body.is_fork], [200, 'feat/x', false]);
      assert.strictEqual((await req('GET', '/api/v1/prs/resolve?url=nope')).body.error, 'source_invalid');
      const found = await req('GET', '/api/v1/prs/search?q=PR');
      assert.deepStrictEqual(found.body.items.map((i: { url: string; host: string }) => [i.url, i.host]), [['https://github.com/octo/api/pull/7', 'github']]);
      assert.deepStrictEqual(found.body.errors, {});
      // Un hub de GitHub y un hub de Azure pasan a ticket de hub (P4).
      h.orch.github = new GitHubClient(fakeFetch(githubDouble({ hub: true })));
      h.tickets['db'].prepare('DELETE FROM tickets').run();
      const hub = await req('POST', '/api/v1/tickets', { title: 'hub', source_pr_url: 'https://github.com/octo/api/pull/7' });
      assert.deepStrictEqual([hub.status, hub.body.mode, hub.body.hub_url, hub.body.hub_base, hub.body.target_branch], [201, 'hub', 'https://github.com/octo/api.git', 'main', 'feat/x']);
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Ana', true);
      h.orch.azure = new AzureDevOpsClient(fakeFetch((k) => {
        if (k.url.includes('/pullrequests/5?')) return { status: 200, json: { pullRequestId: 5, title: 'H', status: 'active', sourceRefName: 'refs/heads/feat/h', targetRefName: 'refs/heads/main' } };
        if (k.url.includes('/items?')) return { status: 200 };
        return { status: 404 };
      }));
      const azHub = await req('POST', '/api/v1/tickets', { title: 'azhub', source_pr_url: 'https://dev.azure.com/acme/P/_git/hub/pullrequest/5' });
      assert.deepStrictEqual([azHub.status, azHub.body.mode, azHub.body.hub_url, azHub.body.hub_base, azHub.body.target_branch], [201, 'hub', 'https://dev.azure.com/acme/P/_git/hub', 'main', 'feat/h']);
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('crear de cero sigue igual: sin source_pr_url ni rama dada, feat/<id>', () => {
    const h = harness();
    try {
      const t = h.tickets.create({ title: 'a', repo_url: 'https://github.com/o/r.git' });
      assert.strictEqual(t.target_branch, `feat/${t.id}`);
      assert.strictEqual(t.source_pr_url, null);
      assert.throws(() => h.tickets.create({ title: 'b', repo_url: 'https://github.com/o/r.git', source_pr_url: 'https://github.com/o/r/pull/1' }), /needs its 'target_branch'/);
    } finally {
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });
});
