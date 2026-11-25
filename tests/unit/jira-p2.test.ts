import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { TicketRepository, issueTicketId } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient } from '../../src/runner/docker-client.ts';

/**
 * A DockerClient that never reaches Docker: these tests stop a run at its container start
 * (the issue is fetched before), and a real client left one run container (and its network)
 * behind on every `npm test` until the host ran out of subnets.
 */
function offlineDocker(): DockerClient {
  return new Proxy(new DockerClient(), {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? () => Promise.reject(new Error('docker is not available in unit tests')) : value;
    },
  });
}
import { loadConfig } from '../../src/config.ts';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { createServer } from '../../src/server/app.ts';
import {
  validateJiraSite,
  normalizeJiraSite,
  validateJiraEmail,
  validateJiraToken,
  validateJiraIssueUrl,
  parseJiraIssueUrl,
} from '../../src/types.ts';
import { JiraClient, type FetchLike } from '../../src/runner/jira-client.ts';
// @ts-expect-error plain JS mod
import { resetIssueProviderState } from '../../app/mods/bond-board/model.js';

describe('Plan bond-app-azure-jira P2: Jira Cloud integration', () => {
  describe('Types and URL validation', () => {
    it('validateJiraSite and normalizeJiraSite', () => {
      assert.strictEqual(validateJiraSite('https://my-team.atlassian.net'), true);
      assert.strictEqual(validateJiraSite('https://my-team.atlassian.net/'), true);
      assert.strictEqual(validateJiraSite('https://abc_123.atlassian.net'), true);
      assert.strictEqual(validateJiraSite('http://my-team.atlassian.net'), false);
      assert.strictEqual(validateJiraSite('https://notatlassian.com'), false);
      assert.strictEqual(validateJiraSite(''), false);
      assert.strictEqual(validateJiraSite(null), false);

      assert.strictEqual(normalizeJiraSite('https://my-team.atlassian.net/'), 'https://my-team.atlassian.net');
      assert.strictEqual(normalizeJiraSite('  https://my-team.atlassian.net///  '), 'https://my-team.atlassian.net');
    });

    it('validateJiraEmail and validateJiraToken', () => {
      assert.strictEqual(validateJiraEmail('user@example.com'), true);
      assert.strictEqual(validateJiraEmail('user.name+tag@company.co.uk'), true);
      assert.strictEqual(validateJiraEmail('invalid'), false);
      assert.strictEqual(validateJiraEmail(''), false);

      assert.strictEqual(validateJiraToken('ATATT3xFfGF0...'), true);
      assert.strictEqual(validateJiraToken('   '), false);
      assert.strictEqual(validateJiraToken(''), false);
      assert.strictEqual(validateJiraToken(null), false);
    });

    it('validateJiraIssueUrl and parseJiraIssueUrl', () => {
      assert.strictEqual(validateJiraIssueUrl('https://my-team.atlassian.net/browse/KEY-123'), true);
      assert.strictEqual(validateJiraIssueUrl('https://my-team.atlassian.net/browse/PROJ_X-99#comment-1'), true);
      assert.strictEqual(validateJiraIssueUrl('https://github.com/org/repo/issues/123'), false);
      assert.strictEqual(validateJiraIssueUrl('http://my-team.atlassian.net/browse/KEY-1'), false);

      const parsed = parseJiraIssueUrl('https://corp.atlassian.net/browse/BOND-42#comment-9');
      assert.strictEqual(parsed.site, 'https://corp.atlassian.net');
      assert.strictEqual(parsed.issueKey, 'BOND-42');

      assert.throws(() => parseJiraIssueUrl('https://github.com/org/repo/issues/123'), /Not a Jira issue URL/);
    });

    it('issueTicketId generates jira-<site>-<key> and preserves GitHub gh-owner-repo-123', () => {
      assert.strictEqual(issueTicketId('https://corp.atlassian.net/browse/KEY-123'), 'jira-corp-key-123');
      assert.strictEqual(issueTicketId('https://corp.atlassian.net/browse/BOND-99#issuecomment'), 'jira-corp-bond-99');
      assert.strictEqual(issueTicketId('https://github.com/org/repo/issues/255'), 'gh-org-repo-255');
      assert.strictEqual(issueTicketId('https://jira.other-domain.test/browse/X-1'), null);
    });

    it('issueTicketId keeps the site in the id: same key on two sites, two tickets (review F6)', () => {
      const a = issueTicketId('https://corp.atlassian.net/browse/CORE-1');
      const b = issueTicketId('https://cliente.atlassian.net/browse/CORE-1');
      assert.strictEqual(a, 'jira-corp-core-1');
      assert.strictEqual(b, 'jira-cliente-core-1');
      assert.notStrictEqual(a, b);
    });
  });

  describe('Database and SettingsRepository', () => {
    it('stores, reads, summaries and deletes Jira credential without exposing token in summary', () => {
      const db = initDatabase(':memory:');
      const settings = new SettingsRepository(db);

      // Initially not configured
      assert.deepStrictEqual(settings.getJiraSummary(), { configured: false });
      assert.strictEqual(settings.getJiraCredential(), null);

      // Store credential
      const summary = settings.setJiraCredential(
        'https://my-site.atlassian.net/',
        'dev@company.com',
        'super-secret-token',
        true,
        'Jane Developer'
      );

      assert.strictEqual(summary.configured, true);
      assert.strictEqual(summary.site, 'https://my-site.atlassian.net');
      assert.strictEqual(summary.email, 'dev@company.com');
      assert.strictEqual(summary.account_name, 'Jane Developer');
      assert.strictEqual(summary.agents_enabled, true);
      assert.strictEqual((summary as unknown as Record<string, unknown>).token, undefined);

      // getJiraSummary also NEVER returns the token
      const currentSummary = settings.getJiraSummary();
      assert.strictEqual(currentSummary.configured, true);
      assert.strictEqual((currentSummary as unknown as Record<string, unknown>).token, undefined);

      // getJiraCredential returns token for internal orchestrator usage
      const cred = settings.getJiraCredential();
      assert.ok(cred);
      assert.strictEqual(cred.token, 'super-secret-token');
      assert.strictEqual(cred.agents_enabled, true);

      // Update with agents_enabled = false
      settings.setJiraCredential('https://my-site.atlassian.net', 'dev@company.com', 'new-token', false);
      const updatedCred = settings.getJiraCredential();
      assert.strictEqual(updatedCred?.agents_enabled, false);
      assert.strictEqual(updatedCred?.token, 'new-token');

      // Delete
      assert.strictEqual(settings.deleteJiraCredential(), true);
      assert.deepStrictEqual(settings.getJiraSummary(), { configured: false });
      assert.strictEqual(settings.getJiraCredential(), null);
    });
  });

  describe('REST API in src/server/app.ts', () => {
    let server: http.Server;
    let baseUrl: string;
    let tempDir: string;
    let orchestrator: Orchestrator;

    before(async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-jira-api-test-'));
      const db = initDatabase(':memory:');
      const settingsRepo = new SettingsRepository(db, tempDir);
      const config = loadConfig({ dbPath: ':memory:', dataDir: tempDir });

      const fakeFetch: FetchLike = async (url, init) => {
        if (url.includes('/rest/api/3/myself')) {
          const auth = init.headers.Authorization || '';
          const decoded = Buffer.from(auth.replace('Basic ', ''), 'base64').toString('utf8');
          if (decoded.includes('bad-token')) {
            return {
              ok: false,
              status: 401,
              text: async () => JSON.stringify({ errorMessages: ['Invalid credentials'] }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ displayName: 'Verified User', emailAddress: 'user@test.com' }),
          };
        }
        if (url.includes('/rest/api/3/search/jql')) {
          const body = JSON.parse(init.body || '{}');
          if (body.jql?.includes('currentUser()')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  issues: [
                    {
                      key: 'ASSIGNED-1',
                      fields: {
                        summary: 'My Assigned Issue',
                        description: 'Do this task',
                        status: { name: 'In Progress' },
                        updated: '2026-11-24T12:00:00Z',
                        labels: ['ready'],
                        project: { key: 'PROJ', name: 'Project Name' },
                      },
                    },
                  ],
                }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                issues: [
                  {
                    key: 'SEARCH-2',
                    fields: {
                      summary: 'Searched Issue',
                      description: 'Search details',
                      status: { name: 'To Do' },
                      updated: '2026-11-24T12:05:00Z',
                      labels: [],
                      project: { key: 'SRCH', name: 'Search Project' },
                    },
                  },
                ],
              }),
          };
        }
        return { ok: false, status: 404, text: async () => 'Not found' };
      };

      const jiraClient = new JiraClient(fakeFetch);

      orchestrator = new Orchestrator(
        new TicketRepository(db),
        new RunRepository(db),
        settingsRepo,
        new EventBus(new EventRepository(db)),
        offlineDocker(),
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        jiraClient
      );

      server = createServer(orchestrator);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number };
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const callApi = async (path: string, options: { method?: string; body?: unknown } = {}) => {
      const token = orchestrator.config.authToken;
      const res = await fetch(`${baseUrl}${path}`, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const data = (await res.json().catch(() => null)) as any;
      return { status: res.status, data };
    };

    it('GET /api/v1/settings/jira: returns summary when unconfigured', async () => {
      const res = await callApi('/api/v1/settings/jira');
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.data, { configured: false });
    });

    it('PUT /api/v1/settings/jira: rejects invalid site, email, and token', async () => {
      const badSite = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://badsite.com', email: 'test@example.com', token: 'tok' },
      });
      assert.strictEqual(badSite.status, 400);

      const badEmail = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://ok.atlassian.net', email: 'invalid-email', token: 'tok' },
      });
      assert.strictEqual(badEmail.status, 400);

      const badToken = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://ok.atlassian.net', email: 'test@example.com', token: '   ' },
      });
      assert.strictEqual(badToken.status, 400);
    });

    it('PUT /api/v1/settings/jira: returns 409 when authentication fails', async () => {
      const res = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://ok.atlassian.net', email: 'test@example.com', token: 'bad-token' },
      });
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.data?.error, 'jira_authentication_failed');
    });

    it('PUT /api/v1/settings/jira: verifies with myself, saves displayName, and summary never returns token', async () => {
      const res = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: {
          site: 'https://team.atlassian.net/',
          email: 'user@test.com',
          token: 'valid-secret-token',
          agents_enabled: true,
        },
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.configured, true);
      assert.strictEqual(res.data.site, 'https://team.atlassian.net');
      assert.strictEqual(res.data.email, 'user@test.com');
      assert.strictEqual(res.data.account_name, 'Verified User');
      assert.strictEqual(res.data.agents_enabled, true);
      assert.strictEqual(res.data.token, undefined);

      // Verify GET returns the same without token
      const getRes = await callApi('/api/v1/settings/jira');
      assert.strictEqual(getRes.status, 200);
      assert.strictEqual(getRes.data.configured, true);
      assert.strictEqual(getRes.data.token, undefined);
    });

    it('PUT /api/v1/settings/jira: empty token with a stored credential keeps the stored token (review F8)', async () => {
      // A credential is already stored from the previous test ('valid-secret-token').
      const res = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: {
          site: 'https://team.atlassian.net',
          email: 'new-email@test.com',
          token: '',
          agents_enabled: false,
        },
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.configured, true);
      assert.strictEqual(res.data.email, 'new-email@test.com');
      assert.strictEqual(res.data.agents_enabled, false);
      assert.strictEqual(res.data.token, undefined);

      // The stored token is the original one, untouched; the myself check ran with it.
      const cred = orchestrator.settingsRepo.getJiraCredential();
      assert.strictEqual(cred?.token, 'valid-secret-token');
      assert.strictEqual(cred?.email, 'new-email@test.com');
      assert.strictEqual(cred?.agents_enabled, false);
    });

    it('PUT /api/v1/settings/jira: empty token without any stored credential is rejected', async () => {
      // Remove first, then try an anonymous-ish PUT: there is nothing to keep.
      await callApi('/api/v1/settings/jira', { method: 'DELETE' });
      const res = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://team.atlassian.net', email: 'user@test.com', token: '' },
      });
      assert.strictEqual(res.status, 400);
      assert.match(String(res.data?.error), /token/);

      // Restore the credential for the endpoints tests that follow.
      const restore = await callApi('/api/v1/settings/jira', {
        method: 'PUT',
        body: { site: 'https://team.atlassian.net', email: 'user@test.com', token: 'valid-secret-token', agents_enabled: true },
      });
      assert.strictEqual(restore.status, 200);
    });

    it('GET /api/v1/issues/assigned?provider=jira: lists assigned Jira issues', async () => {
      const res = await callApi('/api/v1/issues/assigned?provider=jira');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.provider, 'jira');
      assert.strictEqual(res.data.issues.length, 1);
      assert.strictEqual(res.data.issues[0].key, 'ASSIGNED-1');
      assert.strictEqual(res.data.issues[0].summary, 'My Assigned Issue');
      assert.strictEqual(res.data.issues[0].description, 'Do this task');
      assert.strictEqual(res.data.issues[0].ready, true);
    });

    it('GET /api/v1/issues/jira/search: searches Jira issues by text and project', async () => {
      const res = await callApi('/api/v1/issues/jira/search?q=Searched&project=SRCH');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.ok, true);
      assert.strictEqual(res.data.issues.length, 1);
      assert.strictEqual(res.data.issues[0].key, 'SEARCH-2');
      assert.strictEqual(res.data.issues[0].summary, 'Searched Issue');

      // «Asignadas a mí» (mine=1): the search keeps only the user's issues (JQL currentUser()).
      const mine = await callApi('/api/v1/issues/jira/search?q=Searched&mine=1');
      assert.strictEqual(mine.status, 200);
      assert.deepStrictEqual(mine.data.issues.map((i: { key: string }) => i.key), ['ASSIGNED-1']);
    });

    it('DELETE /api/v1/settings/jira: removes credential, and issues endpoints return 409 jira_not_configured', async () => {
      const del = await callApi('/api/v1/settings/jira', { method: 'DELETE' });
      assert.strictEqual(del.status, 200);
      assert.deepStrictEqual(del.data, { configured: false });

      const assigned = await callApi('/api/v1/issues/assigned?provider=jira');
      assert.strictEqual(assigned.status, 409);
      assert.strictEqual(assigned.data.error, 'jira_not_configured');

      const search = await callApi('/api/v1/issues/jira/search?q=test');
      assert.strictEqual(search.status, 409);
      assert.strictEqual(search.data.error, 'jira_not_configured');
    });
  });

  describe('Ticket creation, agentEnvSources, and run start story injection', () => {
    it('creates ticket with Jira issue_url deriving id jira-key-123 and target branch', () => {
      const db = initDatabase(':memory:');
      const tickets = new TicketRepository(db);

      const ticket = tickets.create({
        title: 'Work on Jira issue',
        repo_url: 'https://github.com/my-org/my-repo',
        issue_url: 'https://my-site.atlassian.net/browse/CORE-456',
      });

      assert.strictEqual(ticket.id, 'jira-my-site-core-456');
      assert.strictEqual(ticket.target_branch, 'feat/jira-my-site-core-456');
      assert.strictEqual(ticket.issue_url, 'https://my-site.atlassian.net/browse/CORE-456');
    });

    it('Orchestrator.agentEnvSources: exports JIRA_URL, JIRA_USERNAME, JIRA_API_TOKEN only when configured and agents_enabled', () => {
      const db = initDatabase(':memory:');
      const settingsRepo = new SettingsRepository(db);
      const config = loadConfig({ dbPath: ':memory:' });
      const orch = new Orchestrator(
        new TicketRepository(db),
        new RunRepository(db),
        settingsRepo,
        new EventBus(new EventRepository(db)),
        offlineDocker(),
        config
      );

      // Initially no sources
      assert.deepStrictEqual(orch.agentEnvSources(), []);

      // Configured with agents_enabled: true
      settingsRepo.setJiraCredential('https://my-jira.atlassian.net', 'bot@corp.com', 'tok-123', true);
      assert.deepStrictEqual(orch.agentEnvSources(), [
        {
          name: 'jira',
          vars: {
            JIRA_URL: 'https://my-jira.atlassian.net',
            JIRA_USERNAME: 'bot@corp.com',
            JIRA_API_TOKEN: 'tok-123',
          },
        },
      ]);

      // Configured with agents_enabled: false
      settingsRepo.setJiraCredential('https://my-jira.atlassian.net', 'bot@corp.com', 'tok-123', false);
      assert.deepStrictEqual(orch.agentEnvSources(), []);

      // Deleted
      settingsRepo.deleteJiraCredential();
      assert.deepStrictEqual(orch.agentEnvSources(), []);
    });

    it('internalStartRun: fetches story from Jira when ticket.story is null/undefined', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const eventBus = new EventBus(new EventRepository(db));
      const config = loadConfig({ dbPath: ':memory:' });

      settingsRepo.setGitHubCredential('github_pat_12345678901234567890', 'octocat');
      settingsRepo.setJiraCredential('https://team.atlassian.net', 'dev@team.com', 'tok-secret');

      let fetchedKey = '';
      const fakeFetch: FetchLike = async (url) => {
        if (url.includes('/rest/api/3/issue/ISSUE-77')) {
          fetchedKey = 'ISSUE-77';
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                key: 'ISSUE-77',
                fields: {
                  summary: 'Fix performance bottle-neck',
                  description: {
                    type: 'doc',
                    content: [
                      { type: 'paragraph', content: [{ type: 'text', text: 'Detailed description of bottle-neck.' }] },
                    ],
                  },
                },
              }),
          };
        }
        return { ok: false, status: 404, text: async () => 'Not found' };
      };

      const jiraClient = new JiraClient(fakeFetch);
      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        offlineDocker(),
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        jiraClient
      );

      const ticket = ticketRepo.create({
        title: 'Initial title',
        repo_url: 'https://github.com/my-org/my-repo',
        issue_url: 'https://team.atlassian.net/browse/ISSUE-77',
      });
      assert.strictEqual(ticket.story, null);

      const run = orch.createRun(ticket.id);

      try {
        await orch.startRunForTest(run.id, { skipClone: true });
      } catch {
        // May stop at docker container start, but issue fetching happens before!
      }

      assert.strictEqual(fetchedKey, 'ISSUE-77');
      const updatedTicket = ticketRepo.get(ticket.id);
      assert.strictEqual(updatedTicket?.title, 'Initial title');
      assert.strictEqual(
        updatedTicket?.story,
        'Fix performance bottle-neck\n\nDetailed description of bottle-neck.'
      );
    });

    it('internalStartRun: blocks with invalid_issue_url if Jira URL is malformed', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const eventBus = new EventBus(new EventRepository(db));
      const config = loadConfig({ dbPath: ':memory:' });

      settingsRepo.setGitHubCredential('github_pat_12345678901234567890', 'octocat');
      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        offlineDocker(),
        config
      );

      const ticket = ticketRepo.create({
        title: 'Bad URL ticket',
        repo_url: 'https://github.com/my-org/my-repo',
        issue_url: 'https://not-jira.com/bad/url',
      });
      const run = orch.createRun(ticket.id);

      await orch.startRunForTest(run.id, { skipClone: true });
      const blockedRun = runRepo.get(run.id);
      assert.strictEqual(blockedRun?.state, 'blocked');
      assert.strictEqual(blockedRun?.failure_reason, 'invalid_issue_url');
    });

    it('internalStartRun: blocks with issue_inaccessible if Jira is not configured', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const eventBus = new EventBus(new EventRepository(db));
      const config = loadConfig({ dbPath: ':memory:' });

      settingsRepo.setGitHubCredential('github_pat_12345678901234567890', 'octocat');
      // No Jira credential stored!
      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        offlineDocker(),
        config
      );

      const ticket = ticketRepo.create({
        title: 'Jira without credential',
        repo_url: 'https://github.com/my-org/my-repo',
        issue_url: 'https://my-team.atlassian.net/browse/TASK-10',
      });
      const run = orch.createRun(ticket.id);

      await orch.startRunForTest(run.id, { skipClone: true });
      const blockedRun = runRepo.get(run.id);
      assert.strictEqual(blockedRun?.state, 'blocked');
      assert.match(String(blockedRun?.failure_reason), /issue_inaccessible: jira_not_configured/);
    });

    it('internalStartRun: blocks with jira_site_mismatch and never sends the token to another site (review F1)', async () => {
      const db = initDatabase(':memory:');
      const ticketRepo = new TicketRepository(db);
      const runRepo = new RunRepository(db);
      const settingsRepo = new SettingsRepository(db);
      const eventBus = new EventBus(new EventRepository(db));
      const config = loadConfig({ dbPath: ':memory:' });

      settingsRepo.setGitHubCredential('github_pat_12345678901234567890', 'octocat');
      settingsRepo.setJiraCredential('https://team.atlassian.net', 'dev@team.com', 'tok-secret');

      let anyFetch = false;
      const fakeFetch: FetchLike = async () => {
        anyFetch = true;
        return { ok: true, status: 200, text: async () => '{}' };
      };

      const orch = new Orchestrator(
        ticketRepo,
        runRepo,
        settingsRepo,
        eventBus,
        offlineDocker(),
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        new JiraClient(fakeFetch)
      );

      // Same tenant shape, different site: the linked issue is on another Atlassian site.
      const ticket = ticketRepo.create({
        title: 'Wrong-site ticket',
        repo_url: 'https://github.com/my-org/my-repo',
        issue_url: 'https://otro-sito.atlassian.net/browse/X-1',
      });
      const run = orch.createRun(ticket.id);

      await orch.startRunForTest(run.id, { skipClone: true });
      const blockedRun = runRepo.get(run.id);
      assert.strictEqual(blockedRun?.state, 'blocked');
      assert.match(String(blockedRun?.failure_reason), /issue_inaccessible: jira_site_mismatch/);
      assert.strictEqual(anyFetch, false, 'the API token must never travel to a non-configured site');
    });

    it('bond-board resetIssueProviderState clears stale Jira results on provider switch (review F7)', () => {
      const board = {
        assignedPool: [{ key: 'X-1' }],
        issuePanel: 'jira',
        issues: [1, 2],
        reposError: 'x',
        jiraResults: [{ key: 'STALE-1' }],
      };
      resetIssueProviderState(board);
      assert.strictEqual(board.assignedPool, null);
      assert.strictEqual(board.issuePanel, null);
      assert.strictEqual(board.issues, null);
      assert.strictEqual(board.reposError, null);
      assert.strictEqual(board.jiraResults, null, 'search results must not survive a provider switch');
    });
  });
});
