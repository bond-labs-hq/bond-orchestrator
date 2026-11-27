// Plan bond-app-azure-jira P1: Azure Repos as the code host of a single-repo ticket. URL
// parsing, the REST client (fake fetch), the credential API (the PAT never comes back),
// the token per host and organization, deletion of branches and the agents' variables.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAzureRepoUrl, azureRepoUrl, repoHostOf, validateRepoUrl, repoLabel } from '../../src/core/repo-host.ts';
import { AzureDevOpsClient, normalizeAzureOrgUrl } from '../../src/runner/azure-devops-client.ts';
import type { FetchLike } from '../../src/runner/github-client.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator, AzureDevOpsCredentialMissingError } from '../../src/core/orchestrator.ts';
import { assertPushTarget } from '../../src/core/delivery.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

const PAT = 'a'.repeat(52);

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function fakeFetch(routes: (c: Call) => { status: number; json?: unknown }, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    const c = { url, method: init.method, headers: init.headers, body: init.body };
    calls.push(c);
    const r = routes(c);
    return { ok: r.status < 400, status: r.status, text: async () => (r.json === undefined ? '' : JSON.stringify(r.json)) };
  };
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-azure-test-'));
  const db = initDatabase(':memory:');
  const settingsRepo = new SettingsRepository(db);
  const tickets = new TicketRepository(db);
  const orch = new Orchestrator(tickets, new RunRepository(db), settingsRepo, new EventBus(new EventRepository(db)),
    new DockerClient(), loadConfig({ dbPath: ':memory:', dataDir: tempDir, authToken: 'tok-123456789012345678' }), async () => {}, new FakeHcClient() as any);
  return { tempDir, settingsRepo, tickets, orch };
}

describe('Azure Repos (plan bond-app-azure-jira P1)', () => {
  it('parsea las URL de Azure Repos (dev.azure.com, user@, visualstudio.com) y rechaza el resto', () => {
    const want = { orgUrl: 'https://dev.azure.com/acme', org: 'acme', project: 'Web%20App', repo: 'front' };
    assert.deepStrictEqual(parseAzureRepoUrl('https://dev.azure.com/acme/Web%20App/_git/front'), want);
    assert.deepStrictEqual(parseAzureRepoUrl('https://acme@dev.azure.com/acme/Web%20App/_git/front'), want);
    assert.deepStrictEqual(parseAzureRepoUrl('https://acme.visualstudio.com/Web%20App/_git/front'), want);
    assert.deepStrictEqual(parseAzureRepoUrl('https://acme.visualstudio.com/DefaultCollection/Web%20App/_git/front.git'), want);
    assert.strictEqual(azureRepoUrl(want), 'https://dev.azure.com/acme/Web%20App/_git/front');
    for (const bad of ['http://dev.azure.com/acme/p/_git/r', 'https://dev.azure.com/acme/p/r', 'https://evil.com/acme/p/_git/r',
      'https://dev.azure.com/acme/../_git/r', 'https://dev.azure.com/acme/p/_git/r;rm', 'https://dev.azure.com/acme/p/_git/r x']) {
      assert.strictEqual(parseAzureRepoUrl(bad), null, bad);
    }
    assert.strictEqual(repoHostOf('https://github.com/o/r.git'), 'github');
    assert.strictEqual(repoHostOf('https://dev.azure.com/acme/p/_git/r'), 'azure');
    assert.strictEqual(validateRepoUrl('https://gitlab.com/o/r'), false);
    assert.strictEqual(repoLabel('https://dev.azure.com/acme/Web%20App/_git/front'), 'acme/Web App/front');
    assert.strictEqual(normalizeAzureOrgUrl('https://dev.azure.com/acme/'), 'https://dev.azure.com/acme');
    assert.strictEqual(normalizeAzureOrgUrl('https://acme.visualstudio.com'), 'https://dev.azure.com/acme');
    assert.strictEqual(normalizeAzureOrgUrl('https://dev.azure.com/acme/proj'), null);
  });

  it('cliente: Basic con el PAT, PR (o la que ya existe), ramas y borrado', async () => {
    const calls: Call[] = [];
    let prStatus = 201;
    const client = new AzureDevOpsClient(fakeFetch((c) => {
      if (c.url.includes('/connectionData')) return { status: 200, json: { authenticatedUser: { providerDisplayName: 'Ana', properties: { Account: { $value: 'ana@acme.com' } } } } };
      if (c.method === 'POST' && c.url.includes('/pullrequests?')) return prStatus === 201 ? { status: 201, json: { pullRequestId: 42 } } : { status: 409, json: { message: 'exists' } };
      if (c.method === 'GET' && c.url.includes('/pullrequests?')) return { status: 200, json: { value: [{ pullRequestId: 41 }] } };
      if (c.method === 'GET' && c.url.includes('/refs?filter=')) return { status: 200, json: { value: [{ name: 'refs/heads/feat/x', objectId: 'b'.repeat(40) }] } };
      if (c.url.includes('/diffs/commits')) return { status: 200, json: { aheadCount: 0, behindCount: 3 } };
      if (c.method === 'POST' && c.url.includes('/refs?')) return { status: 200, json: { value: [{ success: true }] } };
      return { status: 404 };
    }, calls));
    assert.deepStrictEqual(await client.whoAmI(PAT, 'https://dev.azure.com/acme'), { name: 'Ana', email: 'ana@acme.com' });
    assert.strictEqual(calls[0].headers.Authorization, `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`);
    const repo = 'https://dev.azure.com/acme/Web%20App/_git/front';
    const pr = await client.openPullRequest(PAT, repo, { head: 'feat/x', base: 'main', title: 'T', body: 'B' });
    assert.deepStrictEqual(pr, { number: 42, url: 'https://dev.azure.com/acme/Web%20App/_git/front/pullrequest/42', created: true });
    const sent = JSON.parse(calls.at(-1)!.body!);
    assert.deepStrictEqual([sent.sourceRefName, sent.targetRefName], ['refs/heads/feat/x', 'refs/heads/main']);
    assert.ok(calls.at(-1)!.url.startsWith('https://dev.azure.com/acme/Web%20App/_apis/git/repositories/front/pullrequests?api-version=7.1'));
    prStatus = 409;
    assert.deepStrictEqual(await client.openPullRequest(PAT, repo, { head: 'feat/x', base: 'main', title: 'T', body: 'B' }),
      { number: 41, url: 'https://dev.azure.com/acme/Web%20App/_git/front/pullrequest/41', created: false });
    assert.strictEqual(await client.remoteBranchExists(PAT, repo, 'feat/x'), true);
    assert.strictEqual(await client.isBranchMerged(PAT, repo, 'feat/x', 'main'), true);
    assert.strictEqual(await client.deleteRemoteBranch(PAT, repo, 'feat/x'), true);
    const del = JSON.parse(calls.at(-1)!.body!);
    assert.deepStrictEqual(del, [{ name: 'refs/heads/feat/x', oldObjectId: 'b'.repeat(40), newObjectId: '0'.repeat(40) }]);
    for (const c of calls) assert.ok(!c.url.includes(PAT), 'el PAT nunca va en la URL');
  });

  it('cliente: PAT rechazado (anónimo o 401) da un error claro', async () => {
    const anon = new AzureDevOpsClient(fakeFetch(() => ({ status: 200, json: { authenticatedUser: { providerDisplayName: 'Anonymous' } } })));
    await assert.rejects(() => anon.whoAmI(PAT, 'https://dev.azure.com/acme'), /no acepta ese PAT/);
    const unauth = new AzureDevOpsClient(fakeFetch(() => ({ status: 401 })));
    await assert.rejects(() => unauth.whoAmI(PAT, 'https://dev.azure.com/acme'), /no acepta ese PAT/);
  });

  it('API: guarda tras comprobar, nunca devuelve el PAT, cambia solo el interruptor y borra', async () => {
    const h = harness();
    h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => c.headers.Authorization.includes(Buffer.from(`:${PAT}`).toString('base64'))
      ? { status: 200, json: { authenticatedUser: { providerDisplayName: 'Ana', properties: { Account: { $value: 'ana@acme.com' } } } } }
      : { status: 401 }));
    const server = createServer(h.orch);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const req = (method: string, body?: unknown) => new Promise<{ status: number; raw: string; body: any }>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/api/v1/settings/azure-devops', method, headers: { Authorization: 'Bearer tok-123456789012345678', 'Content-Type': 'application/json' } }, (res) => {
        let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve({ status: res.statusCode || 0, raw, body: raw ? JSON.parse(raw) : null }));
      });
      r.on('error', reject);
      if (body) r.write(JSON.stringify(body));
      r.end();
    });
    try {
      assert.deepStrictEqual((await req('GET')).body, { configured: false });
      assert.strictEqual((await req('PUT', { org_url: 'https://gitlab.com/x', pat: PAT })).status, 400);
      assert.strictEqual((await req('PUT', { org_url: 'https://dev.azure.com/acme', pat: 'b'.repeat(52) })).status, 409, 'PAT rechazado por Azure');
      const ok = await req('PUT', { org_url: 'https://dev.azure.com/acme/', pat: PAT });
      assert.strictEqual(ok.status, 200);
      assert.deepStrictEqual([ok.body.configured, ok.body.org_url, ok.body.account, ok.body.agents_enabled], [true, 'https://dev.azure.com/acme', 'Ana <ana@acme.com>', true]);
      assert.ok(!ok.raw.includes(PAT));
      const off = await req('PUT', { agents_enabled: false });
      assert.strictEqual(off.body.agents_enabled, false);
      assert.strictEqual(h.settingsRepo.getAzureDevOpsCredential()!.pat, PAT, 'el interruptor no toca el PAT');
      assert.ok(!(await req('GET')).raw.includes(PAT));
      assert.deepStrictEqual((await req('DELETE')).body, { configured: false });
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('tickets: repo de Azure en forma canónica; hubs y listas siguen solo con GitHub; push solo al repo del ticket', () => {
    const h = harness();
    try {
      const t = h.tickets.create({ title: 'a', repo_url: 'https://acme@dev.azure.com/acme/Web%20App/_git/front' });
      assert.strictEqual(t.repo_url, 'https://dev.azure.com/acme/Web%20App/_git/front');
      assert.throws(() => h.tickets.create({ title: 'b', repos: [{ url: 'https://dev.azure.com/acme/p/_git/r' }, { url: 'https://github.com/o/r' }] }), /Only https:\/\/github\.com/);
      assertPushTarget(t, 'https://dev.azure.com/acme/Web%20App/_git/front', t.target_branch);
      assert.throws(() => assertPushTarget(t, 'https://dev.azure.com/acme/Web%20App/_git/other', t.target_branch), /not this ticket's repo/);
    } finally {
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('token por host y organización; variables para los agentes según el interruptor', async () => {
    const h = harness();
    try {
      const repo = 'https://dev.azure.com/acme/p/_git/r';
      assert.strictEqual(h.orch.repoAccessFor(repo).token, null);
      assert.ok(h.orch.repoAccessFor(repo).missing() instanceof AzureDevOpsCredentialMissingError);
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Ana', true);
      assert.strictEqual(h.orch.repoAccessFor(repo).token, PAT);
      assert.strictEqual(h.orch.repoAccessFor('https://dev.azure.com/otra/p/_git/r').token, null, 'el PAT de una organización no va a otra');
      h.settingsRepo.setGitHubCredential('ghp_' + 'x'.repeat(36), 'octo');
      assert.strictEqual(h.orch.repoAccessFor('https://github.com/o/r.git').token, 'ghp_' + 'x'.repeat(36));
      assert.deepStrictEqual(h.orch.agentEnvSources(), [{ name: 'azure-devops', vars: { AZURE_DEVOPS_ORG_URL: 'https://dev.azure.com/acme', AZURE_DEVOPS_PAT: PAT, AZURE_DEVOPS_EXT_PAT: PAT } }]);
      h.settingsRepo.setAzureDevOpsAgentsEnabled(false);
      assert.deepStrictEqual(h.orch.agentEnvSources(), []);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('lanzar un ticket de Azure sin PAT se niega con el aviso; borrar el ticket usa Azure para la rama', async () => {
    const h = harness();
    try {
      const t = h.tickets.create({ title: 'az', repo_url: 'https://dev.azure.com/acme/p/_git/r' });
      const run = h.orch.createRun(t.id);
      await assert.rejects(() => h.orch.startRun(run.id, {}), AzureDevOpsCredentialMissingError);

      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Ana', true);
      const calls: Call[] = [];
      h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => {
        if (c.method === 'GET' && c.url.includes('/refs?filter=')) return { status: 200, json: { value: [{ name: `refs/heads/${t.target_branch}`, objectId: 'c'.repeat(40) }] } };
        if (c.url.includes('/diffs/commits')) return { status: 200, json: { aheadCount: 2 } };
        if (c.method === 'POST' && c.url.includes('/refs?')) return { status: 200, json: { value: [{ success: true }] } };
        return { status: 404 };
      }, calls));
      h.orch.runRepo.update(run.id, { state: 'pr_ready' } as never);
      const preview = await h.orch.getDeletePreview(t.id);
      assert.deepStrictEqual(preview.remote_branches, [{ repo: 'acme/p/r', branch: t.target_branch, base: 'main', exists: true, merged: false }]);
      assert.strictEqual(preview.requires_force, true);
      await assert.rejects(() => h.orch.deleteTicket(t.id, {}), /acme\/p\/r/);
      await h.orch.deleteTicket(t.id, { force: true });
      assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/refs?')), 'borró la rama en Azure');
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('alta en tres bloques: repos de la organización, favoritos, recientes y búsqueda de GitHub (con sus errores)', async () => {
    const h = harness();
    const calls: Call[] = [];
    h.orch.azure = new AzureDevOpsClient(fakeFetch((c) => c.url.includes('/_apis/git/repositories')
      ? { status: 200, json: { value: [
        { name: 'front end', project: { name: 'Web App' }, defaultBranch: 'refs/heads/develop' },
        { name: 'api', project: { name: 'Core' }, defaultBranch: 'refs/heads/main' },
        { name: 'old', project: { name: 'Core' }, isDisabled: true },
      ] } }
      : { status: 404 }, calls));
    try {
      // Cliente: URL canónica (codificada), rama sin refs/heads/, deshabilitados fuera, ordenados.
      const listed = await h.orch.azure.listRepositories(PAT, 'https://dev.azure.com/acme');
      assert.deepStrictEqual(listed, [
        { url: 'https://dev.azure.com/acme/Core/_git/api', project: 'Core', name: 'api', default_branch: 'main' },
        { url: 'https://dev.azure.com/acme/Web%20App/_git/front%20end', project: 'Web App', name: 'front end', default_branch: 'develop' },
      ]);
      assert.ok(calls[0].headers.Authorization.startsWith('Basic '));
      await assert.rejects(new AzureDevOpsClient(fakeFetch(() => ({ status: 401 }))).listRepositories(PAT, 'https://dev.azure.com/acme'), /HTTP 401/);

      // Sin credenciales ni tickets: nada.
      assert.deepStrictEqual(await h.orch.suggestRepos(''), { repos: [], errors: {} });

      // Favoritos primero, luego recientes (sin hubs, sin repetir), luego la organización (en caché).
      h.settingsRepo.setFavoriteRepos(['https://github.com/org/fav', 'https://github.com/org/fav.git', 'nope']);
      h.tickets.create({ title: 'viejo', repo_url: 'https://github.com/org/old' });
      await new Promise((r) => setTimeout(r, 5));
      h.tickets.create({ title: 'nuevo', repo_url: 'https://dev.azure.com/acme/Core/_git/api' });
      h.settingsRepo.setAzureDevOpsCredential('https://dev.azure.com/acme', PAT, 'Ana', true);
      calls.length = 0;
      const all = await h.orch.suggestRepos('');
      assert.deepStrictEqual(all.repos.map((r) => [r.label, r.source, r.favorite, r.recent, r.base ?? null]), [
        ['org/fav', 'favorite', true, false, null],
        ['acme/Core/api', 'recent', false, true, 'main'],
        ['org/old', 'recent', false, true, null],
        ['acme/Web App/front end', 'azure', false, false, 'develop'],
      ]);
      assert.ok(new Set(all.repos.map((r) => r.host)).size === 2);
      await h.orch.suggestRepos('front');
      assert.strictEqual(calls.length, 1, 'la lista de la organización se pide una vez (caché)');

      // Filtro por palabras en cualquier orden.
      assert.deepStrictEqual((await h.orch.suggestRepos('end web')).repos.map((r) => r.label), ['acme/Web App/front end']);

      // GitHub solo con 2+ caracteres; su fallo se reporta sin tumbar lo demás.
      h.settingsRepo.setGitHubCredential('ghp_' + 'x'.repeat(36), 'octo');
      let searched = 0;
      h.orch.github.searchRepos = async () => { searched++; return [{ full_name: 'octo/api-gw', url: 'https://github.com/octo/api-gw', default_branch: 'trunk' }]; };
      await h.orch.suggestRepos('a');
      assert.strictEqual(searched, 0);
      const gh = await h.orch.suggestRepos('api');
      assert.deepStrictEqual(gh.repos.map((r) => [r.label, r.source, r.base ?? null]), [['acme/Core/api', 'recent', 'main'], ['octo/api-gw', 'github', 'trunk']]);
      h.orch.github.searchRepos = async () => { throw new Error('rate limited'); };
      const failed = await h.orch.suggestRepos('api');
      assert.deepStrictEqual([failed.errors, failed.repos.length], [{ github: 'rate limited' }, 1]);
    } finally {
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('API de favoritos: lista, valida y guarda sin duplicados', async () => {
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
      assert.deepStrictEqual((await req('GET', '/api/v1/repos/favorites')).body, { favorites: [] });
      assert.strictEqual((await req('PUT', '/api/v1/repos/favorites', { favorites: ['https://gitlab.com/a/b'] })).status, 400);
      assert.strictEqual((await req('PUT', '/api/v1/repos/favorites', { favorites: 'x' })).status, 400);
      const ok = await req('PUT', '/api/v1/repos/favorites', { favorites: ['https://github.com/o/r', 'https://github.com/o/r', 'https://dev.azure.com/acme/p/_git/r'] });
      assert.deepStrictEqual(ok.body, { favorites: ['https://github.com/o/r', 'https://dev.azure.com/acme/p/_git/r'] });
      const sug = await req('GET', '/api/v1/repos/suggest?q=acme');
      assert.deepStrictEqual(sug.body.repos.map((r: any) => [r.label, r.favorite]), [['acme/p/r', true]]);
    } finally {
      server.close();
      await h.orch.stop();
      fs.rmSync(h.tempDir, { recursive: true, force: true });
    }
  });

  it('el alta acepta URL de Azure Repos', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    const form = { title: 't', agent: 'pi', base: 'main', budget: '1', timeout: '20', mode: 'repo' };
    assert.strictEqual(board.validateNewTicket({ ...form, repo: 'https://dev.azure.com/acme/Web%20App/_git/front' }).ok, true);
    assert.strictEqual(board.validateNewTicket({ ...form, repo: 'https://dev.azure.com/acme/front' }).ok, false);
    const hub = { ...form, mode: 'hub', hub: 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB', loop: true, loop_max: '5' };
    const ok = board.validateNewTicket(hub);
    assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors));
    assert.strictEqual(ok.body.hub_url, hub.hub);
    assert.deepStrictEqual(ok.body.loop, { enabled: true, max_iterations: 5 });
    assert.ok(board.validateNewTicket({ ...hub, hub: 'https://dev.azure.com/acme/hub' }).errors.hub);
  });
});

describe('«Nuevo ticket» checks Azure repos for a hub too (fix 2026-11-26)', () => {
  it('builds the devcontainer/hub query for GitHub (owner/repo) and Azure Repos (url)', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    assert.deepStrictEqual(board.repoCheckQuery('https://github.com/o/hub.git', 'dev'), { key: 'o/hub@dev', label: 'o/hub', query: 'owner=o&repo=hub&ref=dev' });
    const az = board.repoCheckQuery('https://dev.azure.com/veltechai/NAVIS/_git/ismHUB');
    assert.deepStrictEqual(az, { key: 'https://dev.azure.com/veltechai/NAVIS/_git/ismHUB@', label: 'ismHUB', query: 'url=https%3A%2F%2Fdev.azure.com%2Fveltechai%2FNAVIS%2F_git%2FismHUB' });
    assert.match(board.repoCheckQuery('https://org.visualstudio.com/Proj/_git/repo', 'main').query, /^url=.*&ref=main$/);
    assert.strictEqual(board.repoCheckQuery('https://gitlab.com/o/r'), null);
    assert.strictEqual(board.repoCheckQuery(''), null);
  });
});
