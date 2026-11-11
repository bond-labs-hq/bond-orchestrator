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
      const existing = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls${q}`);
      const list = (existing.data as Array<{ number: number; html_url: string }>) ?? [];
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
}
