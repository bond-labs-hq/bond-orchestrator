import { validateGitHubUrl } from '../types.ts';

/**
 * Plan bond-app-azure-jira P1: where a ticket's repo lives. GitHub (as always) or Azure
 * Repos (Azure DevOps). Hubs and repo lists stay GitHub only; a single-repo ticket may be
 * either.
 */
export type RepoHost = 'github' | 'azure';

export interface AzureRepoRef {
  /** https://dev.azure.com/<org> (the API and git root). */
  orgUrl: string;
  org: string;
  project: string;
  repo: string;
}

const NAME = '[A-Za-z0-9][A-Za-z0-9_.-]{0,99}';
// Projects and repos may carry spaces (URL-encoded as %20) and a few other characters.
const SEG = "[A-Za-z0-9_.~%'()+-]{1,200}";
const DEV_AZURE = new RegExp(`^https://(?:${NAME}@)?dev\\.azure\\.com/(${NAME})/(${SEG})/_git/(${SEG}?)/?$`);
const VISUALSTUDIO = new RegExp(`^https://(?:${NAME}@)?(${NAME})\\.visualstudio\\.com/(?:DefaultCollection/)?(${SEG})/_git/(${SEG}?)/?$`);

/**
 * An Azure Repos clone URL, in either the dev.azure.com form or the older
 * <org>.visualstudio.com one, with or without the `<user>@` git adds. Null otherwise.
 */
export function parseAzureRepoUrl(url: string): AzureRepoRef | null {
  const u = String(url ?? '').trim();
  const m = DEV_AZURE.exec(u) ?? VISUALSTUDIO.exec(u);
  if (!m) return null;
  const [, org, project, repoRaw] = m;
  const repo = repoRaw.replace(/\.git$/, '');
  if (!repo || project.includes('..') || repo.includes('..')) return null;
  return { orgUrl: `https://dev.azure.com/${org}`, org, project, repo };
}

/** The canonical clone URL of an Azure repo (dev.azure.com, no user part). */
export function azureRepoUrl(ref: AzureRepoRef): string {
  return `${ref.orgUrl}/${ref.project}/_git/${ref.repo}`;
}

export function repoHostOf(url: string): RepoHost | null {
  if (validateGitHubUrl(url)) return 'github';
  if (parseAzureRepoUrl(url)) return 'azure';
  return null;
}

/** A repo a single-repo ticket can work on: GitHub or Azure Repos. */
export function validateRepoUrl(url: string): boolean {
  return repoHostOf(url) !== null;
}

/** «owner/repo» or «org/project/repo», for messages and the delete preview. */
export function repoLabel(url: string): string {
  const az = parseAzureRepoUrl(url);
  if (az) return `${az.org}/${decodeURIComponent(az.project)}/${decodeURIComponent(az.repo)}`;
  const gh = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  return gh ? `${gh[1]}/${gh[2]}` : url;
}
