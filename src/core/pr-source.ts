/**
 * Plan bond-app-ticket-desde-pr P1: a ticket can start from existing remote work — an open
 * pull request or a remote branch, on GitHub or Azure Repos — instead of a new branch.
 * This module only reads URLs (no network): which host, repo, PR number or branch they name,
 * and the ticket id a PR gives (D3).
 */
import { azureRepoUrl, parseAzureRepoUrl, type AzureRepoRef } from './repo-host.ts';
import { validateBranchName } from '../types.ts';

export type SourceHost = 'github' | 'azure';

/** What a source URL names: a PR (by number) or a branch, in one repo. */
export interface SourceRef {
  host: SourceHost;
  kind: 'pr' | 'branch';
  /** The repo's canonical clone URL (GitHub `https://github.com/o/r.git`, Azure dev.azure.com). */
  repo_url: string;
  number?: number;
  branch?: string;
  github?: { owner: string; repo: string };
  azure?: AzureRepoRef;
}

export interface SourceHubRef {
  url: string;
  name: string;
}

export interface SourceHubRepoStatus {
  name: string;
  url: string | null;
  base: string;
  branch_exists: boolean;
  pr_url: string | null;
}

export interface SourceHubInfo {
  url: string;
  name: string;
  base: string;
  repos: SourceHubRepoStatus[];
}

/** What bond-app resolved from a source URL (P1 `GET /prs/resolve`). */
export interface SourceInfo {
  kind: 'pr' | 'branch';
  host: SourceHost;
  /** The PR's web URL, or the branch URL as given (normalised). */
  url: string;
  repo_url: string;
  repo_label: string;
  number?: number;
  title: string;
  body: string;
  /** The PR's source branch (or the branch itself): the ticket's target_branch. */
  head: string;
  /** The PR's target branch (or the repo's default one): the ticket's base_branch. */
  base: string;
  /** 'open' for an active PR or an existing branch; 'closed'/'merged' cannot back a ticket. */
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  /** The PR comes from a fork: no push to its branch, so it cannot back a ticket. */
  is_fork: boolean;
  /** The repo is a bond hub (hub.toml at the head branch). */
  is_hub: boolean;
  author?: string;
  /** P5 (D8): known hubs that list this repo (when the PR is of a regular repo). */
  hubs?: SourceHubRef[];
  /** P5 (D8): the hub's repos and their branch/PR status for `head`. */
  hub?: SourceHubInfo;
}

/** One row of the PR search (P1 `GET /prs/search`). */
export interface PullRequestHit {
  url: string;
  host: SourceHost;
  number: number;
  title: string;
  repo_label: string;
  author?: string;
  updated_at?: string;
  draft: boolean;
}

const GH_NAME = '[A-Za-z0-9_.-]+';
const GH_PR = new RegExp(`^https://github\\.com/(${GH_NAME})/(${GH_NAME})/pull/([1-9][0-9]*)(?:/[A-Za-z0-9/_-]*)?(?:[?#].*)?$`);
const GH_TREE = new RegExp(`^https://github\\.com/(${GH_NAME})/(${GH_NAME})/tree/([^?#]+?)/?(?:[?#].*)?$`);

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * A PR or branch URL of GitHub or Azure Repos, or null:
 * - `https://github.com/<o>/<r>/pull/<n>[/files…]`, `https://github.com/<o>/<r>/tree/<branch>`;
 * - `…/_git/<repo>/pullrequest/<n>`, `…/_git/<repo>?version=GB<branch>` (dev.azure.com or
 *   visualstudio.com).
 */
export function parseSourceUrl(raw: string): SourceRef | null {
  const url = String(raw ?? '').trim();
  if (!url || url.length > 2000) return null;
  let m = GH_PR.exec(url);
  if (m) {
    const repo = m[2].replace(/\.git$/, '');
    return { host: 'github', kind: 'pr', repo_url: `https://github.com/${m[1]}/${repo}.git`, number: parseInt(m[3], 10), github: { owner: m[1], repo } };
  }
  m = GH_TREE.exec(url);
  if (m) {
    const branch = decode(m[3]);
    const repo = m[2].replace(/\.git$/, '');
    if (!branch || !validateBranchName(branch)) return null;
    return { host: 'github', kind: 'branch', repo_url: `https://github.com/${m[1]}/${repo}.git`, branch, github: { owner: m[1], repo } };
  }
  // Azure: split the repo part from the PR suffix or the ?version= query.
  const [beforeQuery, query = ''] = url.split('#')[0].split('?', 2);
  const pr = /^(.*\/_git\/[^/]+)\/pullrequest\/([1-9][0-9]*)\/?$/.exec(beforeQuery);
  const repoPart = pr ? pr[1] : beforeQuery;
  const az = parseAzureRepoUrl(repoPart);
  if (!az) return null;
  const repoUrl = azureRepoUrl(az);
  if (pr) return { host: 'azure', kind: 'pr', repo_url: repoUrl, number: parseInt(pr[2], 10), azure: az };
  const version = new URLSearchParams(query).get('version') ?? '';
  if (!version.startsWith('GB')) return null;
  const branch = version.slice(2);
  if (!branch || !validateBranchName(branch)) return null;
  return { host: 'azure', kind: 'branch', repo_url: repoUrl, branch, azure: az };
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[-.]+|[-.]+$/g, '');

/**
 * D3: the id of a ticket that comes from a PR — `gh-<owner>-<repo>-pr-<n>` (GitHub numbers
 * PRs per repo, like the issue ids) or `az-<org>-pr-<n>` (Azure numbers them per
 * organization). Null for a branch (the ticket keeps a uuid id) or an id over 80 chars.
 */
export function prTicketId(ref: SourceRef | null): string | null {
  if (!ref || ref.kind !== 'pr' || !ref.number) return null;
  const id = ref.host === 'github'
    ? `gh-${slug(ref.github!.owner)}-${slug(ref.github!.repo)}-pr-${ref.number}`
    : `az-${slug(ref.azure!.org.toLowerCase())}-pr-${ref.number}`;
  const clean = id.replace(/\.{2,}/g, '-');
  return clean.length <= 80 ? clean : null;
}
