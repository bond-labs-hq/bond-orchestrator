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
  /** Cuerpo de la issue (la US); recortado. El alta de ticket lo lleva como historia. */
  body?: string;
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

  /**
   * Plan bond-app-ajustes-imagen P4: whether the repo carries a devcontainer
   * (`.devcontainer/` or `.devcontainer.json`) at `ref` (default branch when omitted), so
   * the new-ticket dialog can pre-tick «Docker en el run». Unreadable reads as false.
   */
  async hasDevcontainer(token: string, owner: string, repo: string, ref?: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return false;
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    for (const p of ['.devcontainer', '.devcontainer.json']) {
      const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/contents/${p}${q}`);
      if (res.status === 200) return true;
    }
    return false;
  }

  /**
   * Alta de ticket: whether the repo is a bond hub (`hub.toml` at its root, as `bond hub
   * init` leaves it), so the dialog can switch the ticket to hub mode by itself.
   */
  async isHub(token: string, owner: string, repo: string, ref?: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return false;
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/contents/hub.toml${q}`);
    return res.status === 200;
  }

  /** P5: read hub.toml at `ref` (or default branch), or null if absent/unreadable. */
  async getHubToml(token: string, owner: string, repo: string, ref?: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/contents/hub.toml${q}`);
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') return null;
    const content = (res.data as { content?: unknown }).content;
    if (typeof content !== 'string') return null;
    return Buffer.from(content.replace(/\n/g, ''), 'base64').toString('utf8');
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
    // REST root /issues: "issues assigned to the authenticated user" across repos
    // (there is no /issues/assigned path on api.github.com; 404). PRs come mixed in
    // and are filtered out below by the html_url shape.
    const res = await this.call(token, 'GET', '/issues?state=open&per_page=100');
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
        body: String(row?.body ?? '').slice(0, 8000),
      });
    }
    issues.sort((a, b) => (Number(b.ready) - Number(a.ready)) || String(b.updated_at).localeCompare(String(a.updated_at)));
    return issues;
  }

  /**
   * Plan bond-app-nuevo-ticket (P2, búsqueda combinada): repos por nombre (los públicos y
   * los privados accesibles con el token). La búsqueda es el buscador de GitHub sobre el
   * nombre/descripción; orden tal cual los devuelve GitHub (best match).
   */
  async searchRepos(token: string, term: string): Promise<Array<{ full_name: string; url: string; default_branch?: string }>> {
    const res = await this.call(token, 'GET', `/search/repositories?q=${encodeURIComponent(term)}&per_page=20`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to search GitHub repositories: ${msg}`, res.status);
    }
    const items = Array.isArray((res.data as { items?: unknown })?.items)
      ? ((res.data as { items: Array<Record<string, unknown>> }).items)
      : [];
    const repos: Array<{ full_name: string; url: string; default_branch?: string }> = [];
    for (const row of items) {
      const full = String(row?.full_name ?? '');
      if (!full || !String(row?.html_url ?? '').startsWith('https://github.com/')) continue;
      const branch = typeof row?.default_branch === 'string' ? row.default_branch : undefined;
      repos.push({ full_name: full, url: String(row.html_url), ...(branch ? { default_branch: branch } : {}) });
    }
    return repos;
  }

  /**
   * Open issues of one repo (the second step of the combined search): all open issues,
   * not only assigned ones — `ready` first, the ones assigned to `myLogin` next.
   */
  async listRepoIssues(token: string, owner: string, repo: string, myLogin?: string | null) {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/issues?state=open&per_page=100`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to list repo issues: ${msg}`, res.status);
    }
    const rows = Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [];
    const login = String(myLogin ?? '').toLowerCase();
    const issues: Array<AssignedIssue & { assigned_to_me: boolean }> = [];
    for (const row of rows) {
      const url = String(row?.html_url ?? '');
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/.exec(url);
      if (!m) continue; // pull requests ride /repos/.../issues too
      const labels = Array.isArray(row?.labels)
        ? (row.labels as Array<unknown>).map((l) => String((l as { name?: string })?.name ?? l ?? '')).filter(Boolean)
        : [];
      const assignees = Array.isArray(row?.assignees)
        ? (row.assignees as Array<Record<string, unknown>>).map((a) => String(a?.login ?? '').toLowerCase())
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
        body: String(row?.body ?? '').slice(0, 8000),
        assigned_to_me: Boolean(login) && assignees.includes(login),
      });
    }
    issues.sort((a, b) =>
      (Number(b.ready) - Number(a.ready))
      || (Number(b.assigned_to_me) - Number(a.assigned_to_me))
      || String(b.updated_at).localeCompare(String(a.updated_at)));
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

  /**
   * Plan bond-app-ticket-desde-pr P1: one pull request, for a ticket that starts from it —
   * its branches, state, whether it comes from a fork, and its title and description.
   */
  async getPullRequest(token: string, owner: string, repo: string, number: number): Promise<{
    number: number; url: string; title: string; body: string; head: string; base: string;
    state: 'open' | 'closed' | 'merged'; draft: boolean; is_fork: boolean; author?: string;
  }> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls/${number}`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to fetch GitHub pull request ${owner}/${repo}#${number}: ${msg}`, res.status);
    }
    const d = res.data as {
      number: number; html_url: string; title?: string; body?: string | null; state?: string; merged?: boolean; merged_at?: string | null; draft?: boolean;
      user?: { login?: string };
      head?: { ref?: string; repo?: { full_name?: string } | null };
      base?: { ref?: string; repo?: { full_name?: string } | null };
    };
    const headRepo = String(d.head?.repo?.full_name ?? '').toLowerCase();
    const baseRepo = String(d.base?.repo?.full_name ?? `${owner}/${repo}`).toLowerCase();
    return {
      number: d.number,
      url: d.html_url,
      title: d.title || '',
      body: String(d.body ?? '').slice(0, 8000),
      head: String(d.head?.ref ?? ''),
      base: String(d.base?.ref ?? ''),
      state: d.merged || d.merged_at ? 'merged' : d.state === 'open' ? 'open' : 'closed',
      draft: Boolean(d.draft),
      // A deleted fork leaves head.repo null: still not a branch of this repo.
      is_fork: headRepo !== baseRepo,
      ...(d.user?.login ? { author: d.user.login } : {}),
    };
  }

  /**
   * P1: open pull requests — the ones that involve the token's owner (author, assignee,
   * reviewer, mentioned) or, with `repo` (`owner/repo`), all open ones of that repo —
   * narrowed by `q` (GitHub's search over title and body). Most recently updated first.
   */
  async searchPullRequests(token: string, q: string, repo?: { owner: string; repo: string }, mine?: 'assigned' | 'author'): Promise<Array<{
    url: string; number: number; title: string; owner: string; repo: string; author?: string; updated_at?: string; draft: boolean;
  }>> {
    // «Asignadas a mí» = revisor pedido o asignado (dos búsquedas: GitHub no hace OR de
    // calificadores); «Mías» = autor. Sin filtro: las que te implican, o todas las del repo.
    if (mine === 'assigned') {
      const [review, assignee] = await Promise.all([
        this.searchPullRequestsWith(token, q, repo, 'review-requested:@me'),
        this.searchPullRequestsWith(token, q, repo, 'assignee:@me'),
      ]);
      const seen = new Set<string>();
      return [...review, ...assignee]
        .filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)))
        .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
    }
    return this.searchPullRequestsWith(token, q, repo, mine === 'author' ? 'author:@me' : repo ? null : 'involves:@me');
  }

  private async searchPullRequestsWith(token: string, q: string, repo: { owner: string; repo: string } | undefined, who: string | null): Promise<Array<{
    url: string; number: number; title: string; owner: string; repo: string; author?: string; updated_at?: string; draft: boolean;
  }>> {
    const terms = ['is:pr', 'is:open', ...(repo ? [`repo:${repo.owner}/${repo.repo}`] : []), ...(who ? [who] : []), ...q.trim().split(/\s+/).filter(Boolean).slice(0, 10)];
    const res = await this.call(token, 'GET', `/search/issues?q=${encodeURIComponent(terms.join(' '))}&sort=updated&order=desc&per_page=30`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to search GitHub pull requests: ${msg}`, res.status);
    }
    const items = Array.isArray((res.data as { items?: unknown })?.items) ? (res.data as { items: Array<Record<string, unknown>> }).items : [];
    const out: Array<{ url: string; number: number; title: string; owner: string; repo: string; author?: string; updated_at?: string; draft: boolean }> = [];
    for (const row of items) {
      const url = String(row?.html_url ?? '');
      const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(url);
      if (!m) continue;
      const author = String((row?.user as { login?: string } | undefined)?.login ?? '');
      out.push({
        url,
        number: parseInt(m[3], 10),
        title: String(row?.title ?? ''),
        owner: m[1],
        repo: m[2],
        ...(author ? { author } : {}),
        ...(row?.updated_at ? { updated_at: String(row.updated_at) } : {}),
        draft: Boolean(row?.draft),
      });
    }
    return out;
  }

  /** P1: the open PR whose head is `branch` in that repo (a branch URL that already has one). */
  async findOpenPullRequestByHead(token: string, owner: string, repo: string, branch: string): Promise<number | null> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open&per_page=5`);
    if (res.status !== 200 || !Array.isArray(res.data)) return null;
    const first = (res.data as Array<{ number?: number }>)[0];
    return first?.number ?? null;
  }

  /** P1: the repo's default branch (the base of a ticket started from a bare branch). */
  async getDefaultBranch(token: string, owner: string, repo: string): Promise<string> {
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}`);
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`Failed to read GitHub repo ${owner}/${repo}: ${msg}`, res.status);
    }
    return String((res.data as { default_branch?: string }).default_branch || 'main');
  }

  /** «Nuevo hub»: the token's login and the organizations it belongs to (where a repo can go). */
  async listOwners(token: string): Promise<{ login: string; orgs: string[] }> {
    const me = await this.call(token, 'GET', '/user');
    const login = String((me.data as { login?: string } | null)?.login ?? '');
    if (me.status !== 200 || !login) throw new GitHubApiError(`GitHub /user: HTTP ${me.status}`, me.status);
    const orgs = await this.call(token, 'GET', '/user/orgs?per_page=100');
    const list = orgs.status === 200 && Array.isArray(orgs.data) ? (orgs.data as Array<{ login?: unknown }>) : [];
    return { login, orgs: list.map((o) => String(o?.login ?? '')).filter((o) => /^[A-Za-z0-9-]{1,39}$/.test(o)) };
  }

  /**
   * «Nuevo hub»: whether an organization typed by hand exists and the token's user is a
   * member (null when the token cannot tell: no read:org).
   */
  async orgInfo(token: string, org: string): Promise<{ exists: boolean; member: boolean | null }> {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(org)) return { exists: false, member: null };
    const o = await this.call(token, 'GET', `/orgs/${org}`);
    if (o.status === 404) return { exists: false, member: null };
    if (o.status !== 200) throw new GitHubApiError(`GitHub /orgs/${org}: HTTP ${o.status}`, o.status);
    const m = await this.call(token, 'GET', `/user/memberships/orgs/${org}`);
    const state = (m.data as { state?: string } | null)?.state;
    return { exists: true, member: m.status === 200 ? state === 'active' : m.status === 404 ? false : null };
  }

  /**
   * «Nuevo hub»: create an empty repo (no README, so the hub's first commit is bond's) under
   * the token's user (`owner` = its login) or an organization. Returns its clone URL.
   */
  async createRepo(token: string, opts: { owner: string; login: string; name: string; private: boolean; description?: string }): Promise<{ url: string; full_name: string }> {
    if (!/^[A-Za-z0-9-]{1,39}$/.test(opts.owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(opts.name)) {
      throw new GitHubApiError('Invalid GitHub owner or repo name', 400);
    }
    const path = opts.owner.toLowerCase() === opts.login.toLowerCase() ? '/user/repos' : `/orgs/${opts.owner}/repos`;
    const res = await this.call(token, 'POST', path, {
      name: opts.name,
      private: opts.private,
      auto_init: false,
      ...(opts.description ? { description: opts.description } : {}),
    });
    if (res.status !== 201) {
      const data = res.data as { message?: string; errors?: Array<{ message?: string }> } | null;
      const msg = data?.errors?.[0]?.message || data?.message || `HTTP ${res.status}`;
      throw new GitHubApiError(`GitHub no ha creado el repo: ${msg}`, res.status);
    }
    const full = String((res.data as { full_name?: string }).full_name ?? `${opts.owner}/${opts.name}`);
    return { url: `https://github.com/${full}.git`, full_name: full };
  }

  /** «Nuevo hub»: whether the repo has no commits yet (GitHub answers 409 on its commits). */
  async isRepoEmpty(token: string, owner: string, repo: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new GitHubApiError('Invalid GitHub repo', 400);
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/commits?per_page=1`);
    if (res.status === 409) return true;
    if (res.status === 200) return Array.isArray(res.data) && res.data.length === 0;
    const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
    throw new GitHubApiError(`GitHub ${owner}/${repo}: ${msg}`, res.status);
  }

  /** «Nuevo hub»: the repo's branches (up to 300) and its default one, for the base branch combo. */
  async listBranches(token: string, owner: string, repo: string): Promise<{ default_branch: string; branches: string[] }> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new GitHubApiError('Invalid GitHub repo', 400);
    const default_branch = await this.getDefaultBranch(token, owner, repo);
    const branches: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/branches?per_page=100&page=${page}`);
      if (res.status !== 200 || !Array.isArray(res.data)) break;
      for (const b of res.data as Array<{ name?: unknown }>) if (typeof b?.name === 'string') branches.push(b.name);
      if ((res.data as unknown[]).length < 100) break;
    }
    return { default_branch, branches };
  }

  /** «Nuevo hub»: an open PR whose branch starts with `prefix` (another hub's bond config PR), or null. */
  async findOpenPullRequestByHeadPrefix(token: string, owner: string, repo: string, prefix: string): Promise<{ url: string; head: string } | null> {
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new GitHubApiError('Invalid GitHub repo', 400);
    const res = await this.call(token, 'GET', `/repos/${owner}/${repo}/pulls?state=open&per_page=100`);
    if (res.status !== 200 || !Array.isArray(res.data)) throw new GitHubApiError(`GitHub pulls of ${owner}/${repo}: HTTP ${res.status}`, res.status);
    for (const pr of res.data as Array<{ html_url?: string; head?: { ref?: string; repo?: { full_name?: string } } }>) {
      const ref = pr?.head?.ref ?? '';
      // Only branches of the repo itself (a fork's branch with that name is not ours).
      if (ref.startsWith(prefix) && pr.head?.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase() && pr.html_url) return { url: pr.html_url, head: ref };
    }
    return null;
  }

  /** P7: delete a remote branch from GitHub. */
  async deleteRemoteBranch(token: string, owner: string, repo: string, branch: string): Promise<boolean> {
    const res = await this.call(token, 'DELETE', `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`);
    return res.status === 204 || res.status === 200;
  }
}
