import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http, { Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository, issueTicketId } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { GitHubClient, GitHubApiError, type FetchLike } from '../../src/runner/github-client.ts';
import { createServer } from '../../src/server/app.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';

/**
 * Plan bond-app-nuevo-ticket (P1): issue search backend (GitHubClient.listAssigned,
 * GET /api/v1/issues/assigned) and ticket id/branch derived from the linked issue (D1).
 */

describe('GitHubClient.listAssigned', () => {
  function clientWith(rows: unknown, status = 200): { client: GitHubClient; urls: string[] } {
    const urls: string[] = [];
    const f: FetchLike = async (url) => {
      urls.push(String(url));
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(rows),
      };
    };
    return { client: new GitHubClient(f, 'https://api.example.test'), urls };
  }

  it('maps issues, drops pull requests, marks ready and sorts ready first', async () => {
    const { client, urls } = clientWith([
      { html_url: 'https://github.com/org/repo/issues/2', title: 'B', labels: [], updated_at: '2026-11-19T00:00:00Z' },
      { html_url: 'https://github.com/org/repo/pull/9', title: 'not an issue', labels: [] },
      { html_url: 'https://github.com/org/other/issues/5', title: 'A', labels: [{ name: 'ready' }, { name: 'bug' }], updated_at: '2026-11-18T00:00:00Z' },
      { html_url: 'https://github.com/org/repo/issues/3', title: 'C', labels: [], updated_at: '2026-11-20T00:00:00Z' },
    ]);
    const issues = await client.listAssigned('t');
    assert.match(urls[0], /\/issues\?state=open&per_page=100$/);
    assert.deepStrictEqual(issues.map((i) => `${i.owner}/${i.repo}#${i.number}`), [
      'org/other#5',
      'org/repo#3',
      'org/repo#2',
    ]);
    const ready = issues[0];
    assert.strictEqual(ready.ready, true);
    assert.deepStrictEqual(ready.labels, ['ready', 'bug']);
    assert.strictEqual(ready.owner, 'org');
    assert.strictEqual(ready.repo, 'other');
    assert.strictEqual(ready.number, 5);
    assert.strictEqual(issues[1].ready, false);
  });

  it('raises GitHubApiError with the status when GitHub refuses', async () => {
    const { client } = clientWith({ message: 'Bad credentials' }, 401);
    await assert.rejects(client.listAssigned('bad'), (err: unknown) => {
      assert.ok(err instanceof GitHubApiError);
      assert.strictEqual((err as GitHubApiError).status, 401);
      assert.match((err as Error).message, /Bad credentials/);
      return true;
    });
  });
});

describe('ticket id derived from the linked issue (D1)', () => {
  const repo = () => new TicketRepository(initDatabase(':memory:'));

  it('issueTicketId maps issue URLs and refuses odd ones', () => {
    assert.strictEqual(issueTicketId('https://github.com/org/repo/issues/255'), 'gh-org-repo-255');
    assert.strictEqual(issueTicketId('https://github.com/Me.My_Org/Re.po/issues/7#issuecomment'), 'gh-Me.My_Org-Re.po-7');
    assert.strictEqual(issueTicketId('https://jira.example.test/browse/BOND-12'), null);
    assert.strictEqual(issueTicketId(undefined), null);
  });

  it('creates gh-<owner>-<repo>-<n> with branch feat/<id>, and layout from the issue', () => {
    const r = repo();
    const t = r.create({
      title: 'from issue',
      issue_url: 'https://github.com/org/repo/issues/42',
    } as never);
    assert.strictEqual(t.id, 'gh-org-repo-42');
    assert.strictEqual(t.target_branch, 'feat/gh-org-repo-42');
    assert.match(String(t.repo_url), /org\/repo/);
  });

  it('the same issue cannot back two tickets; an explicit id still wins; odd urls keep uuid ids', () => {
    const r = repo();
    r.create({ title: 'first', issue_url: 'https://github.com/org/repo/issues/42' } as never);
    assert.throws(
      () => r.create({ title: 'again', issue_url: 'https://github.com/org/repo/issues/42' } as never),
      /already a ticket for this issue: gh-org-repo-42/
    );
    const explicit = r.create({ title: 'mine', id: 'custom-1', issue_url: 'https://github.com/org/repo/issues/42' } as never);
    assert.strictEqual(explicit.id, 'custom-1');
    const loose = r.create({ title: 'no issue', repo_url: 'https://github.com/org/repo' } as never);
    assert.match(loose.id, /^ticket-[0-9a-f-]{8}/);
    assert.strictEqual(issueTicketId(loose.issue_url ?? null), null);
  });
});

describe('GET /api/v1/issues/assigned', () => {
  let server: Server;
  let baseUrl = '';
  let orchestrator: Orchestrator;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-issues-test-'));
    const db = initDatabase(':memory:');
    const settingsRepo = new SettingsRepository(db);
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });
    orchestrator = new Orchestrator(
      new TicketRepository(db),
      new RunRepository(db),
      settingsRepo,
      new EventBus(new EventRepository(db)),
      new DockerClient(),
      config,
      undefined,
      new FakeHcClient()
    );
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    }));
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const get = async (urlPath: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}`, Host: new URL(baseUrl).host },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  it('asks for a GitHub session when none is configured (409 github_not_configured)', async () => {
    orchestrator.settingsRepo.deleteGitHubCredential();
    const res = await get('/api/v1/issues/assigned?provider=github');
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error, 'github_not_configured');
  });

  it('rejects unknown providers with 400', async () => {
    orchestrator.settingsRepo.setGitHubCredential('ghp_test_token_0123456789', 'me');
    const res = await get('/api/v1/issues/assigned?provider=trello');
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /provider/);
  });

  it('lists the assigned issues with the stored session, and reports bad tokens as unconfigured', async () => {
    orchestrator.settingsRepo.setGitHubCredential('ghp_test_token_0123456789', 'me');
    orchestrator.github = {
      listAssigned: async () => [{
        url: 'https://github.com/org/repo/issues/1', number: 1, owner: 'org', repo: 'repo',
        title: 'Haz esto', labels: ['ready'], ready: true, updated_at: '2026-11-19T00:00:00Z',
      }],
    } as unknown as GitHubClient;
    const res = await get('/api/v1/issues/assigned');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.login, 'me');
    assert.strictEqual(res.body.issues[0].title, 'Haz esto');
    assert.strictEqual(res.body.issues[0].ready, true);

    orchestrator.github = {
      listAssigned: async () => { throw new GitHubApiError('Bad credentials', 401); },
    } as unknown as GitHubClient;
    const bad = await get('/api/v1/issues/assigned');
    assert.strictEqual(bad.status, 409);
    assert.strictEqual(bad.body.error, 'github_not_configured');

    orchestrator.github = {
      listAssigned: async () => { throw new GitHubApiError('Server error', 500); },
    } as unknown as GitHubClient;
    const down = await get('/api/v1/issues/assigned');
    assert.strictEqual(down.status, 502);
    assert.strictEqual(down.body.error, 'github_api_error');
  });
});

describe('GitHubClient.searchRepos and listRepoIssues (búsqueda combinada)', () => {
  function clientWith(rows: unknown, status = 200): { client: GitHubClient; urls: string[] } {
    const urls: string[] = [];
    const f: FetchLike = async (url) => {
      urls.push(String(url));
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(rows) };
    };
    return { client: new GitHubClient(f, 'https://api.example.test'), urls };
  }

  it('searchRepos maps full_name hits and escapes the term', async () => {
    const { client, urls } = clientWith({
      items: [
        { full_name: 'fluzo-labs/common-skills', html_url: 'https://github.com/fluzo-labs/common-skills' },
        { full_name: '', html_url: 'https://github.com/missing/name' },
        { full_name: 'x/y', html_url: 'http://not-github/x/y' },
      ],
    });
    const repos = await client.searchRepos('t', 'fluzo labs');
    assert.match(urls[0], /\/search\/repositories\?q=fluzo%20labs&per_page=20$/);
    assert.deepStrictEqual(repos, [{ full_name: 'fluzo-labs/common-skills', url: 'https://github.com/fluzo-labs/common-skills' }]);
  });

  it('listRepoIssues drops PRs, ready first, then mine assigned', async () => {
    const { client, urls } = clientWith([
      { html_url: 'https://github.com/org/repo/pull/9', title: 'pr', labels: [] },
      { html_url: 'https://github.com/org/repo/issues/2', title: 'plain', labels: [], assignees: [], updated_at: '2026-11-17T00:00:00Z' },
      { html_url: 'https://github.com/org/repo/issues/3', title: 'mine', labels: [], assignees: [{ login: 'Me' }], updated_at: '2026-11-16T00:00:00Z' },
      { html_url: 'https://github.com/org/repo/issues/4', title: 'ready', labels: ['ready'], assignees: [], updated_at: '2026-11-15T00:00:00Z' },
    ]);
    const issues = await client.listRepoIssues('t', 'org', 'repo', 'me');
    assert.match(urls[0], /\/repos\/org\/repo\/issues\?state=open&per_page=100$/);
    assert.deepStrictEqual(issues.map((i) => i.number), [4, 3, 2]);
    assert.strictEqual(issues[1].assigned_to_me, true);
    assert.strictEqual(issues[2].assigned_to_me, false);
  });
});

describe('GET /api/v1/repos/search and /api/v1/issues/repo', () => {
  let server: Server;
  let baseUrl = '';
  let orchestrator: Orchestrator;
  let tempDir: string;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-search-test-'));
    const db = initDatabase(':memory:');
    const settingsRepo = new SettingsRepository(db);
    const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });
    orchestrator = new Orchestrator(
      new TicketRepository(db), new RunRepository(db), settingsRepo,
      new EventBus(new EventRepository(db)), new DockerClient(), config, undefined, new FakeHcClient()
    );
    orchestrator.settingsRepo.setGitHubCredential('ghp_test_token_0123456789', 'me');
    server = createServer(orchestrator);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    }));
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const get = async (urlPath: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: { Authorization: `Bearer ${orchestrator.config.authToken}`, Host: new URL(baseUrl).host },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  it('repos/search needs a term', async () => {
    const res = await get('/api/v1/repos/search?provider=github');
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error, 'q_required');
  });

  it('repos/search returns the hits', async () => {
    orchestrator.github = {
      searchRepos: async (_t: string, q: string) => [{ full_name: `fluzo-labs/${q}`, url: 'https://github.com/fluzo-labs/x' }],
    } as unknown as GitHubClient;
    const res = await get('/api/v1/repos/search?provider=github&q=fluzo');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.repos[0].full_name, 'fluzo-labs/fluzo');
  });

  it('issues/repo validates owner/repo and returns the issues', async () => {
    const bad = await get('/api/v1/issues/repo?owner=..%2f..&repo=x');
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.error, 'repo_invalid');
    orchestrator.github = {
      listRepoIssues: async (_t: string, owner: string, repo: string, login: string | null) => [{
        url: `https://github.com/${owner}/${repo}/issues/1`, number: 1, owner, repo,
        title: 'Haz esto', labels: ['ready'], ready: true, updated_at: '2026-11-19T00:00:00Z', assigned_to_me: login === 'me',
      }],
    } as unknown as GitHubClient;
    const res = await get('/api/v1/issues/repo?owner=fluzo-labs&repo=common-skills');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.issues[0].ready, true);
    assert.strictEqual(res.body.issues[0].assigned_to_me, true);
  });

  it('a refused search reads as unconfigured (409) or upstream failure (502)', async () => {
    orchestrator.github = { searchRepos: async () => { throw new GitHubApiError('Bad credentials', 401); } } as unknown as GitHubClient;
    const bad = await get('/api/v1/repos/search?provider=github&q=x');
    assert.strictEqual(bad.status, 409);
    orchestrator.github = { searchRepos: async () => { throw new GitHubApiError('Boom', 500); } } as unknown as GitHubClient;
    const down = await get('/api/v1/repos/search?provider=github&q=x');
    assert.strictEqual(down.status, 502);
  });
});
