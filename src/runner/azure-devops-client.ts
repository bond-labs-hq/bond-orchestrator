/**
 * Plan bond-app-azure-jira P1: the Azure DevOps REST calls bond-app makes from the host
 * with the user's PAT (Basic auth, empty user): check the credential, open the pull
 * request of a delivered branch, and check or delete that branch when the ticket goes.
 * Never in argv, env or logs; the push itself happens in the container (delivery.ts).
 */
import type { FetchLike, PullRequest } from './github-client.ts';
import { parseAzureRepoUrl, type AzureRepoRef } from '../core/repo-host.ts';

const API = 'api-version=7.1';

export class AzureDevOpsApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AzureDevOpsApiError';
    this.status = status;
  }
}

/** https://dev.azure.com/<org> (trailing slash and the older visualstudio.com form accepted). */
export function normalizeAzureOrgUrl(raw: string): string | null {
  const u = String(raw ?? '').trim().replace(/\/+$/, '');
  const dev = /^https:\/\/dev\.azure\.com\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/.exec(u);
  if (dev) return `https://dev.azure.com/${dev[1]}`;
  const vs = /^https:\/\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\.visualstudio\.com$/.exec(u);
  if (vs) return `https://dev.azure.com/${vs[1]}`;
  return null;
}

export class AzureDevOpsClient {
  private fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch as unknown as FetchLike) {
    this.fetchImpl = fetchImpl;
  }

  private async call(pat: string, method: string, url: string, body?: unknown): Promise<{ status: number; data: unknown }> {
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${Buffer.from(`:${pat}`).toString('base64')}`,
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

  private repoApi(ref: AzureRepoRef, tail: string): string {
    return `${ref.orgUrl}/${ref.project}/_apis/git/repositories/${ref.repo}${tail}`;
  }

  private ref(repoUrl: string): AzureRepoRef {
    const ref = parseAzureRepoUrl(repoUrl);
    if (!ref) throw new AzureDevOpsApiError(`Not an Azure Repos URL: '${repoUrl}'`, 400);
    return ref;
  }

  /**
   * Who the PAT belongs to in that organization (connectionData). Throws a clear error on
   * a wrong PAT or organization: the caller shows it in Ajustes.
   */
  async whoAmI(pat: string, orgUrl: string): Promise<{ name: string; email?: string; id?: string }> {
    const res = await this.call(pat, 'GET', `${orgUrl}/_apis/connectionData?${API}-preview`);
    const user = (res.data as { authenticatedUser?: { id?: string; providerDisplayName?: string; properties?: { Account?: { $value?: string } } } } | null)?.authenticatedUser;
    if (res.status !== 200 || !user || !user.providerDisplayName || user.providerDisplayName === 'Anonymous') {
      throw new AzureDevOpsApiError(
        res.status === 401 || res.status === 203 || !user || user?.providerDisplayName === 'Anonymous'
          ? 'Azure DevOps no acepta ese PAT en esa organización'
          : `Azure DevOps respondió ${res.status}`,
        res.status === 200 ? 401 : res.status
      );
    }
    const email = user.properties?.Account?.$value;
    return { name: user.providerDisplayName, ...(email ? { email } : {}), ...(user.id ? { id: user.id } : {}) };
  }

  /**
   * Open the PR `head` -> `base`, or return the active one that already exists for that
   * branch (a delivery retried after a crash must not fail on it).
   */
  async openPullRequest(pat: string, repoUrl: string, pr: { head: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const ref = this.ref(repoUrl);
    const created = await this.call(pat, 'POST', this.repoApi(ref, `/pullrequests?${API}`), {
      sourceRefName: `refs/heads/${pr.head}`,
      targetRefName: `refs/heads/${pr.base}`,
      title: pr.title,
      // Azure caps the description at 4000 characters.
      description: pr.body.length > 4000 ? `${pr.body.slice(0, 3990)}\n…` : pr.body,
    });
    const web = (id: number) => `${ref.orgUrl}/${ref.project}/_git/${ref.repo}/pullrequest/${id}`;
    if (created.status === 201 || created.status === 200) {
      const id = (created.data as { pullRequestId?: number }).pullRequestId!;
      return { number: id, url: web(id), created: true };
    }
    if (created.status === 409) {
      const q = `?searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${pr.head}`)}&searchCriteria.targetRefName=${encodeURIComponent(`refs/heads/${pr.base}`)}&searchCriteria.status=active&${API}`;
      const found = await this.call(pat, 'GET', this.repoApi(ref, `/pullrequests${q}`));
      const first = (found.data as { value?: Array<{ pullRequestId: number }> } | null)?.value?.[0];
      if (first) return { number: first.pullRequestId, url: web(first.pullRequestId), created: false };
    }
    const message = (created.data as { message?: string } | null)?.message || `HTTP ${created.status}`;
    throw new AzureDevOpsApiError(`Azure DevOps refused the pull request: ${message}`, created.status);
  }

  /**
   * The organization's repositories (all projects the PAT sees), for the new-ticket repo
   * search: canonical clone URL, «org / project / repo» and the default branch.
   */
  async listRepositories(pat: string, orgUrl: string): Promise<Array<{ url: string; project: string; name: string; default_branch?: string }>> {
    const res = await this.call(pat, 'GET', `${orgUrl}/_apis/git/repositories?${API}`);
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps repositories: HTTP ${res.status}`, res.status);
    const rows = (res.data as { value?: Array<{ name?: string; isDisabled?: boolean; defaultBranch?: string; project?: { name?: string } }> } | null)?.value ?? [];
    const out: Array<{ url: string; project: string; name: string; default_branch?: string }> = [];
    for (const r of rows) {
      if (!r?.name || !r.project?.name || r.isDisabled) continue;
      const url = `${orgUrl}/${encodeURIComponent(r.project.name)}/_git/${encodeURIComponent(r.name)}`;
      const branch = typeof r.defaultBranch === 'string' ? r.defaultBranch.replace(/^refs\/heads\//, '') : undefined;
      out.push({ url, project: r.project.name, name: r.name, ...(branch ? { default_branch: branch } : {}) });
    }
    return out.sort((a, b) => `${a.project}/${a.name}`.localeCompare(`${b.project}/${b.name}`));
  }

  /** «Nuevo hub»: the organization's projects the PAT sees (where a repo can go). */
  async listProjects(pat: string, orgUrl: string): Promise<string[]> {
    const res = await this.call(pat, 'GET', `${orgUrl}/_apis/projects?$top=500&${API}`);
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps projects: HTTP ${res.status}`, res.status);
    const rows = (res.data as { value?: Array<{ name?: unknown }> } | null)?.value ?? [];
    return rows.map((r) => String(r?.name ?? '')).filter(Boolean).sort((a, b) => a.localeCompare(b));
  }

  /**
   * «Nuevo hub»: create an empty repo in a project (needs «Code: Read, write & manage»).
   * Returns its canonical clone URL.
   */
  async createRepository(pat: string, orgUrl: string, project: string, name: string): Promise<{ url: string }> {
    if (!/^[^/\\?#%*:|"<>]{1,64}$/.test(project) || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
      throw new AzureDevOpsApiError('Invalid Azure DevOps project or repo name', 400);
    }
    const proj = await this.call(pat, 'GET', `${orgUrl}/_apis/projects/${encodeURIComponent(project)}?${API}`);
    const projectId = (proj.data as { id?: string } | null)?.id;
    if (proj.status !== 200 || !projectId) throw new AzureDevOpsApiError(`No encuentro el proyecto '${project}' en ${orgUrl} (HTTP ${proj.status})`, proj.status === 200 ? 404 : proj.status);
    const res = await this.call(pat, 'POST', `${orgUrl}/${encodeURIComponent(project)}/_apis/git/repositories?${API}`, { name, project: { id: projectId } });
    if (res.status !== 201 && res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new AzureDevOpsApiError(`Azure DevOps no ha creado el repo: ${msg}`, res.status);
    }
    return { url: `${orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}` };
  }

  /** «Nuevo hub»: an active PR whose branch starts with `prefix` (another hub's bond config PR), or null. */
  async findActivePullRequestByHeadPrefix(pat: string, repoUrl: string, prefix: string): Promise<{ url: string; head: string } | null> {
    const ref = this.ref(repoUrl);
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/pullrequests?searchCriteria.status=active&$top=100&${API}`));
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps pull requests: HTTP ${res.status}`, res.status);
    const rows = (res.data as { value?: Array<{ pullRequestId?: number; sourceRefName?: string }> } | null)?.value ?? [];
    for (const r of rows) {
      const head = String(r?.sourceRefName ?? '').replace(/^refs\/heads\//, '');
      if (r?.pullRequestId && head.startsWith(prefix)) return { url: this.pullRequestWebUrl(repoUrl, r.pullRequestId), head };
    }
    return null;
  }

  /** «Nuevo hub»: the repo's branches and its default one, for the base branch combo. */
  async listBranches(pat: string, repoUrl: string): Promise<{ default_branch: string; branches: string[] }> {
    const ref = this.ref(repoUrl);
    const default_branch = await this.getDefaultBranch(pat, repoUrl);
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/refs?filter=heads/&$top=300&${API}`));
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps branches: HTTP ${res.status}`, res.status);
    const rows = (res.data as { value?: Array<{ name?: unknown }> } | null)?.value ?? [];
    return { default_branch, branches: rows.map((r) => String(r?.name ?? '').replace(/^refs\/heads\//, '')).filter(Boolean) };
  }

  /** «Nuevo hub»: whether the repo has no branches yet (an empty repo). */
  async isRepoEmpty(pat: string, repoUrl: string): Promise<boolean> {
    const ref = this.ref(repoUrl);
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/refs?filter=heads/&$top=1&${API}`));
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps ${ref.project}/${ref.repo}: HTTP ${res.status}`, res.status);
    return ((res.data as { value?: unknown[] } | null)?.value ?? []).length === 0;
  }

  /** The web URL of a PR (what the user copies from the browser). */
  pullRequestWebUrl(repoUrl: string, id: number): string {
    const ref = this.ref(repoUrl);
    return `${ref.orgUrl}/${ref.project}/_git/${ref.repo}/pullrequest/${id}`;
  }

  /**
   * Plan bond-app-ticket-desde-pr P1: one pull request, for a ticket that starts from it —
   * its branches, state, whether it comes from a fork, and its title and description.
   */
  async getPullRequest(pat: string, repoUrl: string, id: number): Promise<{
    number: number; url: string; title: string; body: string; head: string; base: string;
    state: 'open' | 'closed' | 'merged'; draft: boolean; is_fork: boolean; author?: string;
  }> {
    const ref = this.ref(repoUrl);
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/pullrequests/${id}?${API}`));
    if (res.status !== 200) {
      const msg = (res.data as { message?: string } | null)?.message || `HTTP ${res.status}`;
      throw new AzureDevOpsApiError(`Azure DevOps pull request ${id}: ${msg}`, res.status);
    }
    const d = res.data as {
      pullRequestId: number; title?: string; description?: string; status?: string; isDraft?: boolean;
      sourceRefName?: string; targetRefName?: string; forkSource?: unknown; createdBy?: { displayName?: string };
    };
    const branch = (r?: string) => String(r ?? '').replace(/^refs\/heads\//, '');
    return {
      number: d.pullRequestId,
      url: this.pullRequestWebUrl(repoUrl, d.pullRequestId),
      title: d.title || '',
      body: String(d.description ?? '').slice(0, 8000),
      head: branch(d.sourceRefName),
      base: branch(d.targetRefName),
      state: d.status === 'active' ? 'open' : d.status === 'completed' ? 'merged' : 'closed',
      draft: Boolean(d.isDraft),
      is_fork: Boolean(d.forkSource),
      ...(d.createdBy?.displayName ? { author: d.createdBy.displayName } : {}),
    };
  }

  /**
   * P1: active pull requests of one project (`project` as it appears in the URLs) or, with
   * `repoUrl`, of one repo. Newest first, as Azure returns them.
   */
  async listActivePullRequests(pat: string, orgUrl: string, scope: { project?: string; repoUrl?: string; creatorId?: string; reviewerId?: string }): Promise<Array<{
    url: string; number: number; title: string; repo_url: string; author?: string; updated_at?: string; draft: boolean;
  }>> {
    const who = (scope.creatorId ? `&searchCriteria.creatorId=${encodeURIComponent(scope.creatorId)}` : '')
      + (scope.reviewerId ? `&searchCriteria.reviewerId=${encodeURIComponent(scope.reviewerId)}` : '');
    const q = `?searchCriteria.status=active${who}&$top=50&${API}`;
    const url = scope.repoUrl
      ? this.repoApi(this.ref(scope.repoUrl), `/pullrequests${q}`)
      : `${orgUrl}/${scope.project}/_apis/git/pullrequests${q}`;
    const res = await this.call(pat, 'GET', url);
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps pull requests: HTTP ${res.status}`, res.status);
    const rows = (res.data as { value?: Array<{
      pullRequestId?: number; title?: string; isDraft?: boolean; creationDate?: string;
      createdBy?: { displayName?: string }; repository?: { name?: string; project?: { name?: string } };
    }> } | null)?.value ?? [];
    const out: Array<{ url: string; number: number; title: string; repo_url: string; author?: string; updated_at?: string; draft: boolean }> = [];
    for (const r of rows) {
      if (!r?.pullRequestId || !r.repository?.name || !r.repository.project?.name) continue;
      const repoUrl = `${orgUrl}/${encodeURIComponent(r.repository.project.name)}/_git/${encodeURIComponent(r.repository.name)}`;
      out.push({
        url: this.pullRequestWebUrl(repoUrl, r.pullRequestId),
        number: r.pullRequestId,
        title: r.title || '',
        repo_url: repoUrl,
        ...(r.createdBy?.displayName ? { author: r.createdBy.displayName } : {}),
        ...(r.creationDate ? { updated_at: r.creationDate } : {}),
        draft: Boolean(r.isDraft),
      });
    }
    return out;
  }

  /** P1: the active PR whose source is `branch` in that repo (a branch URL that already has one). */
  async findActivePullRequestByHead(pat: string, repoUrl: string, branch: string): Promise<number | null> {
    const ref = this.ref(repoUrl);
    const q = `?searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${branch}`)}&searchCriteria.status=active&$top=5&${API}`;
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/pullrequests${q}`));
    if (res.status !== 200) return null;
    return (res.data as { value?: Array<{ pullRequestId?: number }> } | null)?.value?.[0]?.pullRequestId ?? null;
  }

  /** P1: the repo's default branch (the base of a ticket started from a bare branch). */
  async getDefaultBranch(pat: string, repoUrl: string): Promise<string> {
    const ref = this.ref(repoUrl);
    const res = await this.call(pat, 'GET', this.repoApi(ref, `?${API}`));
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps repository: HTTP ${res.status}`, res.status);
    return String((res.data as { defaultBranch?: string } | null)?.defaultBranch ?? 'refs/heads/main').replace(/^refs\/heads\//, '');
  }

  /** P1: whether the repo is a bond hub (`hub.toml` at its root) at `branch`. */
  async isHub(pat: string, repoUrl: string, branch?: string): Promise<boolean> {
    const ref = this.ref(repoUrl);
    const v = branch ? `&versionDescriptor.version=${encodeURIComponent(branch)}&versionDescriptor.versionType=branch` : '';
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/items?path=${encodeURIComponent('/hub.toml')}${v}&${API}`));
    return res.status === 200;
  }

  /** P5: read `hub.toml` at `branch` (or default branch), or null if absent/unreadable. */
  async getHubToml(pat: string, repoUrl: string, branch?: string): Promise<string | null> {
    const ref = this.ref(repoUrl);
    const v = branch ? `&versionDescriptor.version=${encodeURIComponent(branch)}&versionDescriptor.versionType=branch` : '';
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/items?path=${encodeURIComponent('/hub.toml')}&includeContent=true${v}&${API}`));
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') return null;
    const content = (res.data as { content?: unknown }).content;
    return typeof content === 'string' ? content : null;
  }

  private async branchSha(pat: string, ref: AzureRepoRef, branch: string): Promise<string | null> {
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/refs?filter=${encodeURIComponent(`heads/${branch}`)}&${API}`));
    if (res.status !== 200) throw new AzureDevOpsApiError(`Azure DevOps refs: HTTP ${res.status}`, res.status);
    const hit = (res.data as { value?: Array<{ name: string; objectId: string }> } | null)?.value?.find((r) => r.name === `refs/heads/${branch}`);
    return hit ? hit.objectId : null;
  }

  async remoteBranchExists(pat: string, repoUrl: string, branch: string): Promise<boolean> {
    return (await this.branchSha(pat, this.ref(repoUrl), branch)) !== null;
  }

  /** Whether every commit of `branch` is already in `base` (aheadCount 0). */
  async isBranchMerged(pat: string, repoUrl: string, branch: string, base: string): Promise<boolean> {
    const ref = this.ref(repoUrl);
    const q = `?baseVersion=${encodeURIComponent(base)}&baseVersionType=branch&targetVersion=${encodeURIComponent(branch)}&targetVersionType=branch&$top=1&${API}`;
    const res = await this.call(pat, 'GET', this.repoApi(ref, `/diffs/commits${q}`));
    if (res.status !== 200) return false;
    return (res.data as { aheadCount?: number } | null)?.aheadCount === 0;
  }

  async deleteRemoteBranch(pat: string, repoUrl: string, branch: string): Promise<boolean> {
    const ref = this.ref(repoUrl);
    const sha = await this.branchSha(pat, ref, branch);
    if (!sha) return false;
    const res = await this.call(pat, 'POST', this.repoApi(ref, `/refs?${API}`), [
      { name: `refs/heads/${branch}`, oldObjectId: sha, newObjectId: '0000000000000000000000000000000000000000' },
    ]);
    return res.status === 200 && Boolean((res.data as { value?: Array<{ success?: boolean }> } | null)?.value?.[0]?.success);
  }
}
