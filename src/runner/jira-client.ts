import { normalizeJiraSite } from '../types.ts';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string }
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class JiraApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'JiraApiError';
    this.status = status;
  }
}

export interface JiraIssueItem {
  key: string;
  summary: string;
  description: string;
  url: string;
  project?: string;
  project_name?: string;
  status?: string;
  updated_at?: string;
  labels?: string[];
  ready?: boolean;
}

/**
 * Converts Atlassian Document Format (ADF) tree into clean readable plain text.
 * Handles paragraphs, headings, bullet/ordered lists, code blocks, blockquotes, breaks.
 */
export function adfToPlainText(doc: unknown): string {
  if (!doc) return '';
  if (typeof doc === 'string') return doc.trim();
  if (typeof doc !== 'object') return String(doc);

  function renderInline(node: unknown): string {
    if (!node || typeof node !== 'object') return '';
    const n = node as Record<string, unknown>;
    if (n.type === 'text') return String(n.text ?? '');
    if (n.type === 'hardBreak') return '\n';
    if (n.type === 'mention') {
      const attrs = n.attrs as Record<string, unknown> | undefined;
      return String(attrs?.text ?? attrs?.id ?? '@user');
    }
    if (n.type === 'inlineCard') {
      const attrs = n.attrs as Record<string, unknown> | undefined;
      return String(attrs?.url ?? '');
    }
    if (n.type === 'emoji') {
      const attrs = n.attrs as Record<string, unknown> | undefined;
      return String(attrs?.text ?? attrs?.shortName ?? '');
    }
    if (Array.isArray(n.content)) {
      return n.content.map(renderInline).join('');
    }
    return '';
  }

  function renderBlock(node: unknown, indent = ''): string {
    if (!node || typeof node !== 'object') return '';
    const n = node as Record<string, unknown>;
    const type = String(n.type ?? '');

    if (type === 'paragraph') {
      const inner = Array.isArray(n.content) ? n.content.map(renderInline).join('') : '';
      return `${indent}${inner}\n\n`;
    }

    if (type === 'heading') {
      const attrs = n.attrs as Record<string, unknown> | undefined;
      const level = Math.min(6, Math.max(1, Number(attrs?.level) || 1));
      const prefix = '#'.repeat(level);
      const inner = Array.isArray(n.content) ? n.content.map(renderInline).join('') : '';
      return `${indent}${prefix} ${inner}\n\n`;
    }

    if (type === 'codeBlock') {
      const attrs = n.attrs as Record<string, unknown> | undefined;
      const lang = attrs?.language ? String(attrs.language) : '';
      const code = Array.isArray(n.content) ? n.content.map(renderInline).join('') : '';
      return `${indent}\`\`\`${lang}\n${code}\n${indent}\`\`\`\n\n`;
    }

    if (type === 'blockquote') {
      const inner = Array.isArray(n.content) ? n.content.map((c) => renderBlock(c, '')).join('') : '';
      const lines = inner.trim().split('\n').map((l) => `${indent}> ${l}`).join('\n');
      return `${lines}\n\n`;
    }

    if (type === 'bulletList') {
      if (!Array.isArray(n.content)) return '';
      const items = n.content.map((item) => {
        const itemObj = item as Record<string, unknown>;
        const content = Array.isArray(itemObj.content)
          ? itemObj.content.map((c) => renderBlock(c, '').trim()).filter(Boolean).join('\n')
          : '';
        return `${indent}- ${content}`;
      });
      return items.join('\n') + '\n\n';
    }

    if (type === 'orderedList') {
      if (!Array.isArray(n.content)) return '';
      const items = n.content.map((item, index) => {
        const itemObj = item as Record<string, unknown>;
        const content = Array.isArray(itemObj.content)
          ? itemObj.content.map((c) => renderBlock(c, '').trim()).filter(Boolean).join('\n')
          : '';
        return `${indent}${index + 1}. ${content}`;
      });
      return items.join('\n') + '\n\n';
    }

    if (type === 'rule') {
      return `${indent}---\n\n`;
    }

    if (Array.isArray(n.content)) {
      return n.content.map((c) => renderBlock(c, indent)).join('');
    }

    return '';
  }

  const raw = renderBlock(doc);
  return raw.replace(/\n{3,}/g, '\n\n').trim();
}

export class JiraClient {
  private fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch as unknown as FetchLike) {
    this.fetchImpl = fetchImpl;
  }

  private async call(
    site: string,
    email: string,
    token: string,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; data: unknown }> {
    const normSite = normalizeJiraSite(site);
    const auth = Buffer.from(`${email}:${token}`).toString('base64');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Basic ${auth}`,
      'User-Agent': 'bond-app',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await this.fetchImpl(`${normSite}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const errorData = data as { errorMessages?: string[]; message?: string; errors?: Record<string, string> } | null;
      const msg =
        errorData?.errorMessages?.[0] ||
        errorData?.message ||
        (errorData?.errors ? Object.values(errorData.errors)[0] : undefined) ||
        `Jira API request failed with status ${res.status}`;
      throw new JiraApiError(msg, res.status);
    }

    return { status: res.status, data };
  }

  /**
   * Check connection and credentials using GET {site}/rest/api/3/myself
   */
  async myself(
    site: string,
    email: string,
    token: string
  ): Promise<{ displayName: string; emailAddress?: string; accountId?: string }> {
    const { data } = await this.call(site, email, token, 'GET', '/rest/api/3/myself');
    const user = data as { displayName?: string; emailAddress?: string; accountId?: string } | null;
    if (!user || typeof user.displayName !== 'string') {
      throw new JiraApiError('Invalid user profile response from Jira', 502);
    }
    return {
      displayName: user.displayName,
      emailAddress: user.emailAddress,
      accountId: user.accountId,
    };
  }

  /**
   * List open assigned issues via POST /rest/api/3/search/jql
   * with JQL «assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC»
   */
  async listAssigned(site: string, email: string, token: string): Promise<JiraIssueItem[]> {
    const normSite = normalizeJiraSite(site);
    const jql = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';
    const { data } = await this.call(site, email, token, 'POST', '/rest/api/3/search/jql', {
      jql,
      fields: ['summary', 'description', 'status', 'updated', 'labels', 'project'],
    });

    const resp = data as { issues?: Array<Record<string, unknown>> } | null;
    const issues = Array.isArray(resp?.issues) ? resp!.issues : [];

    return issues.map((raw) => {
      const key = String(raw.key ?? '');
      const fields = (raw.fields as Record<string, unknown>) ?? {};
      const summary = String(fields.summary ?? '');
      const description = adfToPlainText(fields.description);
      const statusObj = fields.status as { name?: string; statusCategory?: { name?: string; key?: string } } | undefined;
      const projectObj = fields.project as { key?: string; name?: string } | undefined;
      const labels = Array.isArray(fields.labels) ? fields.labels.map(String) : [];
      const statusName = statusObj?.name ? String(statusObj.name) : undefined;
      const ready = labels.includes('ready') || statusName?.toLowerCase() === 'ready';

      return {
        key,
        summary,
        description,
        url: `${normSite}/browse/${key}`,
        project: projectObj?.key,
        project_name: projectObj?.name,
        status: statusName,
        updated_at: fields.updated ? String(fields.updated) : undefined,
        labels,
        ready,
      };
    });
  }

  /**
   * Search Jira issues by text query and/or project key.
   */
  async search(
    site: string,
    email: string,
    token: string,
    opts: { q?: string; project?: string } = {}
  ): Promise<JiraIssueItem[]> {
    const normSite = normalizeJiraSite(site);
    const clauses: string[] = [];

    if (opts.project?.trim()) {
      clauses.push(`project = "${opts.project.trim().replace(/"/g, '\\"')}"`);
    }
    if (opts.q?.trim()) {
      clauses.push(`text ~ "${opts.q.trim().replace(/"/g, '\\"')}"`);
    }

    const where = clauses.length > 0 ? clauses.join(' AND ') : 'statusCategory != Done';
    const jql = `${where} ORDER BY updated DESC`;

    const { data } = await this.call(site, email, token, 'POST', '/rest/api/3/search/jql', {
      jql,
      fields: ['summary', 'description', 'status', 'updated', 'labels', 'project'],
    });

    const resp = data as { issues?: Array<Record<string, unknown>> } | null;
    const issues = Array.isArray(resp?.issues) ? resp!.issues : [];

    return issues.map((raw) => {
      const key = String(raw.key ?? '');
      const fields = (raw.fields as Record<string, unknown>) ?? {};
      const summary = String(fields.summary ?? '');
      const description = adfToPlainText(fields.description);
      const statusObj = fields.status as { name?: string } | undefined;
      const projectObj = fields.project as { key?: string; name?: string } | undefined;
      const labels = Array.isArray(fields.labels) ? fields.labels.map(String) : [];
      const statusName = statusObj?.name ? String(statusObj.name) : undefined;
      const ready = labels.includes('ready') || statusName?.toLowerCase() === 'ready';

      return {
        key,
        summary,
        description,
        url: `${normSite}/browse/${key}`,
        project: projectObj?.key,
        project_name: projectObj?.name,
        status: statusName,
        updated_at: fields.updated ? String(fields.updated) : undefined,
        labels,
        ready,
      };
    });
  }

  /**
   * Get single Jira issue with summary and description converted to plain text.
   */
  async getIssue(
    site: string,
    email: string,
    token: string,
    key: string
  ): Promise<{ key: string; summary: string; description: string; url: string }> {
    const normSite = normalizeJiraSite(site);
    const { data } = await this.call(
      site,
      email,
      token,
      'GET',
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description`
    );

    const doc = data as { key?: string; fields?: { summary?: string; description?: unknown } } | null;
    if (!doc || !doc.fields) {
      throw new JiraApiError(`Issue '${key}' not found`, 404);
    }

    const summary = String(doc.fields.summary ?? '');
    const description = adfToPlainText(doc.fields.description);
    const issueKey = doc.key || key;

    return {
      key: issueKey,
      summary,
      description,
      url: `${normSite}/browse/${issueKey}`,
    };
  }
}
