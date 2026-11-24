import { describe, it } from 'node:test';
import assert from 'node:assert';
import { JiraClient, JiraApiError, adfToPlainText, type FetchLike } from '../../src/runner/jira-client.ts';

describe('JiraClient & adfToPlainText', () => {
  describe('adfToPlainText', () => {
    it('returns empty string for null, undefined, or empty doc', () => {
      assert.strictEqual(adfToPlainText(null), '');
      assert.strictEqual(adfToPlainText(undefined), '');
      assert.strictEqual(adfToPlainText(''), '');
      assert.strictEqual(adfToPlainText({}), '');
    });

    it('returns trimmed string for plain string description', () => {
      assert.strictEqual(adfToPlainText('  Hello world  '), 'Hello world');
    });

    it('converts paragraphs, text and hard breaks', () => {
      const doc = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'First paragraph with ' },
              { type: 'text', text: 'multiple spans.' },
            ],
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Second paragraph with' },
              { type: 'hardBreak' },
              { type: 'text', text: 'a break inside.' },
            ],
          },
        ],
      };
      const text = adfToPlainText(doc);
      assert.strictEqual(
        text,
        'First paragraph with multiple spans.\n\nSecond paragraph with\na break inside.'
      );
    });

    it('converts headings with correct markdown prefix', () => {
      const doc = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'heading',
            attrs: { level: 1 },
            content: [{ type: 'text', text: 'Main Title' }],
          },
          {
            type: 'heading',
            attrs: { level: 3 },
            content: [{ type: 'text', text: 'Sub heading' }],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Body content' }],
          },
        ],
      };
      const text = adfToPlainText(doc);
      assert.strictEqual(text, '# Main Title\n\n### Sub heading\n\nBody content');
    });

    it('converts bullet lists and ordered lists', () => {
      const doc = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item A' }] }],
              },
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item B' }] }],
              },
            ],
          },
          {
            type: 'orderedList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Step 1' }] }],
              },
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Step 2' }] }],
              },
            ],
          },
        ],
      };
      const text = adfToPlainText(doc);
      assert.strictEqual(text, '- Item A\n- Item B\n\n1. Step 1\n2. Step 2');
    });

    it('converts code blocks and blockquotes', () => {
      const doc = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'codeBlock',
            attrs: { language: 'typescript' },
            content: [{ type: 'text', text: 'const x = 42;' }],
          },
          {
            type: 'blockquote',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Important quote' }] }],
          },
        ],
      };
      const text = adfToPlainText(doc);
      assert.strictEqual(text, '```typescript\nconst x = 42;\n```\n\n> Important quote');
    });

    it('handles mentions, links, and rules', () => {
      const doc = {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Assigned to ' },
              { type: 'mention', attrs: { text: '@john.doe' } },
              { type: 'text', text: ' link: ' },
              { type: 'inlineCard', attrs: { url: 'https://example.com' } },
            ],
          },
          { type: 'rule' },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Footer' }],
          },
        ],
      };
      const text = adfToPlainText(doc);
      assert.strictEqual(text, 'Assigned to @john.doe link: https://example.com\n\n---\n\nFooter');
    });
  });

  describe('JiraClient methods', () => {
    it('myself: sends Basic auth header and returns displayName', async () => {
      let requestedUrl = '';
      let authHeader = '';

      const fakeFetch: FetchLike = async (url, init) => {
        requestedUrl = url;
        authHeader = init.headers.Authorization;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ displayName: 'Alice Smith', emailAddress: 'alice@example.com' }),
        };
      };

      const client = new JiraClient(fakeFetch);
      const res = await client.myself('https://my-org.atlassian.net', 'alice@example.com', 'secret-api-token');

      assert.strictEqual(requestedUrl, 'https://my-org.atlassian.net/rest/api/3/myself');
      const expectedAuth = `Basic ${Buffer.from('alice@example.com:secret-api-token').toString('base64')}`;
      assert.strictEqual(authHeader, expectedAuth);
      assert.strictEqual(res.displayName, 'Alice Smith');
      assert.strictEqual(res.emailAddress, 'alice@example.com');
    });

    it('myself: throws JiraApiError on 401 failure', async () => {
      const fakeFetch: FetchLike = async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ errorMessages: ['Unauthorized: invalid credentials'] }),
      });

      const client = new JiraClient(fakeFetch);
      await assert.rejects(
        async () => client.myself('https://my-org.atlassian.net', 'bad@example.com', 'bad-token'),
        (err: Error) => {
          assert.ok(err instanceof JiraApiError);
          assert.strictEqual((err as JiraApiError).status, 401);
          assert.strictEqual(err.message, 'Unauthorized: invalid credentials');
          return true;
        }
      );
    });

    it('listAssigned: searches open assigned issues via POST /rest/api/3/search/jql', async () => {
      let requestedUrl = '';
      let requestMethod = '';
      let requestBody: Record<string, unknown> = {};

      const fakeFetch: FetchLike = async (url, init) => {
        requestedUrl = url;
        requestMethod = init.method;
        requestBody = JSON.parse(init.body || '{}');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              issues: [
                {
                  key: 'PROJ-101',
                  fields: {
                    summary: 'Improve login flow',
                    description: {
                      type: 'doc',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'Description of the login issue' }] },
                      ],
                    },
                    status: { name: 'In Progress' },
                    updated: '2026-11-24T10:00:00.000Z',
                    labels: ['auth', 'ready'],
                    project: { key: 'PROJ', name: 'Core Project' },
                  },
                },
              ],
            }),
        };
      };

      const client = new JiraClient(fakeFetch);
      const issues = await client.listAssigned('https://test-site.atlassian.net', 'u@test.com', 'tok');

      assert.strictEqual(requestedUrl, 'https://test-site.atlassian.net/rest/api/3/search/jql');
      assert.strictEqual(requestMethod, 'POST');
      assert.strictEqual(
        requestBody.jql,
        'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
      );
      assert.strictEqual(issues.length, 1);
      assert.strictEqual(issues[0].key, 'PROJ-101');
      assert.strictEqual(issues[0].summary, 'Improve login flow');
      assert.strictEqual(issues[0].description, 'Description of the login issue');
      assert.strictEqual(issues[0].url, 'https://test-site.atlassian.net/browse/PROJ-101');
      assert.strictEqual(issues[0].project, 'PROJ');
      assert.strictEqual(issues[0].ready, true);
    });

    it('search: builds JQL with text and project and queries /rest/api/3/search/jql', async () => {
      let requestBody: Record<string, unknown> = {};

      const fakeFetch: FetchLike = async (_url, init) => {
        requestBody = JSON.parse(init.body || '{}');
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              issues: [
                {
                  key: 'API-42',
                  fields: {
                    summary: 'Add rate limiting',
                    description: 'Rate limit description',
                    status: { name: 'To Do' },
                    updated: '2026-11-24T11:00:00.000Z',
                    labels: [],
                    project: { key: 'API', name: 'API Service' },
                  },
                },
              ],
            }),
        };
      };

      const client = new JiraClient(fakeFetch);
      const issues = await client.search('https://test-site.atlassian.net', 'u@test.com', 'tok', {
        q: 'rate limiting',
        project: 'API',
      });

      assert.strictEqual(requestBody.jql, 'project = "API" AND text ~ "rate limiting" ORDER BY updated DESC');
      assert.strictEqual(issues.length, 1);
      assert.strictEqual(issues[0].key, 'API-42');
      assert.strictEqual(issues[0].summary, 'Add rate limiting');
      assert.strictEqual(issues[0].description, 'Rate limit description');
      assert.strictEqual(issues[0].url, 'https://test-site.atlassian.net/browse/API-42');
    });

    it('call: refuses to send credentials to a non-atlassian.net host (review F1, defense in depth)', async () => {
      let anyFetch = false;
      const client = new JiraClient(async () => {
        anyFetch = true;
        return { ok: true, status: 200, text: async () => '{}' };
      });

      for (const bad of ['https://evil.test', 'https://corp.atlassian.net.evil.com', 'http://corp.atlassian.net']) {
        await assert.rejects(
          () => client.myself(bad, 'u@x.com', 'tok'),
          (err: Error) => err instanceof JiraApiError && /atlassian\.net/.test(err.message)
        );
      }
      assert.strictEqual(anyFetch, false, 'no request must leave for a non-Jira-Cloud host');
    });

    it('call: redirect: manual and 3xx answers as a clear error, never followed (review F2)', async () => {
      let redirectMode = '';
      const client = new JiraClient(async (_url, init) => {
        redirectMode = init.redirect ?? '';
        return { ok: false, status: 302, text: async () => '' };
      });

      await assert.rejects(
        () => client.myself('https://team.atlassian.net', 'u@x.com', 'tok'),
        (err: Error) => err instanceof JiraApiError && /redirect/i.test(err.message) && err.status === 302
      );
      assert.strictEqual(redirectMode, 'manual', 'fetch must be told not to follow redirects (Authorization would travel)');
    });

    it('search: a query shaped like an issue key also searches by key (review F3)', async () => {
      const jbqls: string[] = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        jbqls.push(String(JSON.parse(init.body || '{}').jql));
        return { ok: true, status: 200, text: async () => JSON.stringify({ issues: [], isLast: true }) };
      };
      const client = new JiraClient(fakeFetch);

      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'PROJ-101' });
      assert.strictEqual(jbqls[0], '(key = PROJ-101 OR text ~ "PROJ-101") ORDER BY updated DESC');

      // Plain text queries keep the text ~ clause untouched.
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'fix login bug' });
      assert.strictEqual(jbqls[1], 'text ~ "fix login bug" ORDER BY updated DESC');

      // Lowercase or malformed keys are not treated as keys.
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'proj-101' });
      assert.strictEqual(jbqls[2], 'text ~ "proj-101" ORDER BY updated DESC');

      // «Asignadas a mí»: the same search, only the user's issues; with no text, the open ones.
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'login', mine: true });
      assert.strictEqual(jbqls[3], 'assignee = currentUser() AND text ~ "login" ORDER BY updated DESC');
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { mine: true });
      assert.strictEqual(jbqls[4], 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC');
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', {});
      assert.strictEqual(jbqls[5], 'statusCategory != Done ORDER BY updated DESC');
    });

    it('search: follows nextPageToken/isLast up to the 200-issue cap (review F4)', async () => {
      const bodies: Array<Record<string, unknown>> = [];
      const fakeFetch: FetchLike = async (_url, init) => {
        const body = JSON.parse(init.body || '{}') as Record<string, unknown>;
        bodies.push(body);
        const page = String(body.nextPageToken ?? 'p1');
        if (page === 'p1') {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                issues: [{ key: 'A-1', fields: {} }, { key: 'A-2', fields: {} }],
                isLast: false,
                nextPageToken: 'p2',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ issues: [{ key: 'B-1', fields: {} }], isLast: true }),
        };
      };

      const issues = await new JiraClient(fakeFetch).search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'x' });
      assert.strictEqual(bodies.length, 2, 'both pages requested');
      assert.strictEqual(bodies[0].maxResults, 50, 'explicit page size');
      assert.strictEqual(bodies[1].nextPageToken, 'p2', 'second page follows nextPageToken');
      assert.deepStrictEqual(issues.map((i) => i.key), ['A-1', 'A-2', 'B-1']);

      // Cap: an endless pagination stops at 200 issues (4 pages of 50).
      const many: string[] = [];
      const endless: FetchLike = async (_url, init) => {
        const body = JSON.parse(init.body || '{}') as Record<string, unknown>;
        many.push(String(body.nextPageToken ?? 'p1'));
        const issues50 = Array.from({ length: 50 }, (_, n) => ({ key: `X-${n}`, fields: {} }));
        return { ok: true, status: 200, text: async () => JSON.stringify({ issues: issues50, isLast: false, nextPageToken: 'p' + many.length }) };
      };
      const capped = await new JiraClient(endless).search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'y' });
      assert.strictEqual(capped.length, 200, 'cap of 200 issues');
      assert.strictEqual(many.length, 4, 'no further pages after the cap');
    });

    it('search: escapes backslashes before quotes in JQL string literals (review F5)', async () => {
      let jbql = '';
      const fakeFetch: FetchLike = async (_url, init) => {
        jbql = String(JSON.parse(init.body || '{}').jql);
        return { ok: true, status: 200, text: async () => JSON.stringify({ issues: [], isLast: true }) };
      };
      const client = new JiraClient(fakeFetch);

      // A trailing backslash would otherwise escape the closing quote and eat the ORDER BY.
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'ends with \\' });
      assert.strictEqual(jbql, 'text ~ "ends with \\\\" ORDER BY updated DESC');

      // Backslash first, then quote: `x\y"z` must become `x\\y\"z` inside the literal.
      await client.search('https://s.atlassian.net', 'u@x.com', 'tok', { q: 'x\\y"z' });
      assert.strictEqual(jbql, 'text ~ "x\\\\y\\"z" ORDER BY updated DESC');
    });

    it('getIssue: returns key, summary, description as plain text, and browse URL', async () => {
      let requestedUrl = '';

      const fakeFetch: FetchLike = async (url) => {
        requestedUrl = url;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              key: 'FRONT-99',
              fields: {
                summary: 'Refactor navbar',
                description: {
                  type: 'doc',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'New responsive navigation design' }] },
                  ],
                },
              },
            }),
        };
      };

      const client = new JiraClient(fakeFetch);
      const issue = await client.getIssue('https://org.atlassian.net', 'u@test.com', 'tok', 'FRONT-99');

      assert.strictEqual(requestedUrl, 'https://org.atlassian.net/rest/api/3/issue/FRONT-99?fields=summary,description');
      assert.strictEqual(issue.key, 'FRONT-99');
      assert.strictEqual(issue.summary, 'Refactor navbar');
      assert.strictEqual(issue.description, 'New responsive navigation design');
      assert.strictEqual(issue.url, 'https://org.atlassian.net/browse/FRONT-99');
    });

    it('getIssue: throws 404 when issue not found', async () => {
      const fakeFetch: FetchLike = async () => ({
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ errorMessages: ['Issue does not exist'] }),
      });

      const client = new JiraClient(fakeFetch);
      await assert.rejects(
        async () => client.getIssue('https://org.atlassian.net', 'u@test.com', 'tok', 'MISSING-1'),
        (err: Error) => {
          assert.ok(err instanceof JiraApiError);
          assert.strictEqual((err as JiraApiError).status, 404);
          return true;
        }
      );
    });
  });
});
