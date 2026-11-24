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
  async whoAmI(pat: string, orgUrl: string): Promise<{ name: string; email?: string }> {
    const res = await this.call(pat, 'GET', `${orgUrl}/_apis/connectionData?${API}-preview`);
    const user = (res.data as { authenticatedUser?: { providerDisplayName?: string; properties?: { Account?: { $value?: string } } } } | null)?.authenticatedUser;
    if (res.status !== 200 || !user || !user.providerDisplayName || user.providerDisplayName === 'Anonymous') {
      throw new AzureDevOpsApiError(
        res.status === 401 || res.status === 203 || !user || user?.providerDisplayName === 'Anonymous'
          ? 'Azure DevOps no acepta ese PAT en esa organización'
          : `Azure DevOps respondió ${res.status}`,
        res.status === 200 ? 401 : res.status
      );
    }
    const email = user.properties?.Account?.$value;
    return { name: user.providerDisplayName, ...(email ? { email } : {}) };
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
