/**
 * P4: the GitHub REST calls of the delivery, made by the orchestrator on the host with the
 * run's token (D20) in the Authorization header: never in argv, env or logs. Only the pull
 * request of the ticket's own repo and branch; the push itself happens in the container.
 */

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class GitHubApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

/** `https://github.com/<owner>/<repo>(.git)` -> { owner, repo }. */
export function parseGitHubRepo(url: string): { owner: string; repo: string } {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(String(url).trim());
  if (!m) throw new GitHubApiError(`Not a GitHub repository URL: '${url}'`, 400);
  return { owner: m[1], repo: m[2] };
}

export interface PullRequest {
  number: number;
  url: string;
  created: boolean;
}

/** Plan bond-app-nuevo-ticket (P1): una issue asignada al dueño del token, para el diálogo. */
export interface AssignedIssue {
  url: string;
  number: number;
  owner: string;
  repo: string;
  title: string;
  labels: string[];
  ready: boolean;
  updated_at: string;
}

export class GitHubClient {
  private fetchImpl: FetchLike;
  private apiBase: string;

  constructor(fetchImpl: FetchLike = fetch as unknown as FetchLike, apiBase = 'https://api.github.com') {
    this.fetchImpl = fetchImpl;
    this.apiBase = apiBase;
  }

  private async call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'bond-app',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  /**
   * Open the PR `head` -> `base` in the ticket's repo, or return the open one that already
   * exists for that branch (a delivery retried after a crash must not fail on it).
   */
  async openPullRequest(
    token: string,
    repoUrl: string,
    opts: { head: string; base: string; title: string; body: string }
  ): Promise<PullRequest> {
    const { owner, repo } = parseGitHubRepo(repoUrl);
    const created = await this.call(token, 'POST', `/repos/${owner}/${repo}/pulls`, {
      title: opts.title,
      head: opts.head,
      base: opts.base,
      body: opts.body,
    });
    if (created.status === 201) {
      const pr = created.data as { number: number; html_url: string };
      return { number: pr.number, url: pr.html_url, created: true };
    }
    if (created.status === 422) {
      const q = `?head=${encodeURIComponent(`${owner}:${opts.head}`)}&base=${encodeURIComponent(opts.base)}&state=open`;
      let existing = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls${q}`);
      let list = (existing.data as Array<{ number: number; html_url: string }>) ?? [];
      if (!Array.isArray(list) || list.length === 0) {
        const q2 = `?head=${encodeURIComponent(opts.head)}&base=${encodeURIComponent(opts.base)}&state=open`;
        existing = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls${q2}`);
        list = (existing.data as Array<{ number: number; html_url: string }>) ?? [];
      }
      if (existing.status === 200 && Array.isArray(list) && list.length > 0) {
        return { number: list[0].number, url: list[0].html_url, created: false };
      }
    }
    const message = (created.data as { message?: string } | null)?.message || `HTTP ${created.status}`;
    throw new GitHubApiError(`GitHub refused the pull request: ${message}`, created.status);
  }

  /** P5: whether the token can read `owner/repo` (to propose a url for a hub repo without one). */
  async canReadRepo(token: string, owner: string, repo: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return false;
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}`);
    return res.status === 200;
  }

  /** P7: fetch a GitHub issue (title and body for user story registration). */
  async getIssue(token: string, owner: string, repo: string, issueNumber: number): Promise<{ title: string; body: string; html_url: string }> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/issues/${issueNumber}`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to fetch GitHub issue ${owner}/${repo}#${issueNumber}: ${msg}`, res.status);
    }
    const data = res.data as { title?: string; body?: string; html_url?: string };
    return {
      title: data.title || '',
      body: data.body || '',
      html_url: data.html_url || '',
    };
  }

  /** P7: check if a remote branch exists on GitHub. */
  async remoteBranchExists(token: string, owner: string, repo: string, branch: string): Promise<boolean> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`);
    return res.status === 200;
  }

  /**
   * Plan bond-app-nuevo-ticket (P1, D2): open issues assigned to the token's owner, across
   * repos. Pull requests ride the /issues endpoints and are dropped here; `ready` is the
   * label and sorts first, then most recently updated. 401/403 read as a credential problem.
   */
  async listAssigned(token: string): Promise<AssignedIssue[]> {
    const res = await this.call(token, 'GET', '/issues/assigned?state=open&per_page=100');
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to list assigned GitHub issues: ${msg}`, res.status);
    }
    const rows = Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [];
    const issues: AssignedIssue[] = [];
    for (const row of rows) {
      const url = String(row?.html_url ?? '');
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/.exec(url);
      if (!m) continue; // pull requests and anything not a plain issue URL
      const labels = Array.isArray(row?.labels)
        ? (row.labels as Array<unknown>).map((l) => String((l as { name?: string })?.name ?? l ?? '')).filter(Boolean)
        : [];
      issues.push({
        url,
        number: parseInt(m[3], 10),
        owner: m[1],
        repo: m[2],
        title: String(row?.title ?? ''),
        labels,
        ready: labels.some((l) => l.toLowerCase() === 'ready'),
        updated_at: String(row?.updated_at ?? ''),
      });
    }
    issues.sort((a, b) => (Number(b.ready) - Number(a.ready)) || String(b.updated_at).localeCompare(String(a.updated_at)));
    return issues;
  }

  /**
   * P7: whether `branch` is merged into `base` in `owner/repo`.
   * Checks compare endpoint: status 'identical' or 'behind' (ahead_by === 0) means all commits in branch are in base.
   */
  async isBranchMerged(token: string, owner: string, repo: string, branch: string, base: string): Promise<boolean> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`);
    if (res.status === 200) {
      const data = res.data as { status?: string; ahead_by?: number };
      return data.status === 'identical' || data.status === 'behind' || data.ahead_by === 0;
    }
    return false;
  }

  /** P7: delete a remote branch from GitHub. */
  async deleteRemoteBranch(token: string, owner: string, repo: string, branch: string): Promise<boolean> {
    const res = await this.call(token, 'DELETE', `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`);
    return res.status === 204 || res.status === 200;
  }
}
