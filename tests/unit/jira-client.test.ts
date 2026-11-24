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
