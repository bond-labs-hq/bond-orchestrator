/**
 * P5: a run's hub, the pure part (no Docker): reading hub.toml, writing the container's
 * .bond/hub.local.toml, the fixed checks of the hub analysis, the hub agent's prompt and
 * answer, and the text edits «Aprobar arreglos» makes. The orchestrator does the I/O.
 */
import { validateBranchName, validateGitHubUrl, isValidAgent } from '../types.ts';
import { azureRepoUrl, parseAzureRepoUrl, repoHostOf, validateRepoUrl } from './repo-host.ts';
export { NAME_RE, NAME_RE as REPO_NAME_RE };
import type { HubAnalysis, HubAnalysisRepo, HubGap, Ticket } from '../types.ts';

/** Where the hub and the clones of its symlinked repos live in the container. */
export const HUB_DIR = '/workspace/hub';
export const CLONES_DIR = '/workspace/repos';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export class HubTomlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HubTomlError';
  }
}

export interface HubToml {
  name: string;
  base: string;
  repos: HubAnalysisRepo[];
}

/** A relative path inside the hub: no absolute path, no `..`, no odd characters. */
export function isSafeRepoPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.includes('\\')) return false;
  const parts = p.split('/');
  // Review L-1: never over the hub's own files (.git, .bond, hub.toml...).
  if (parts[0].startsWith('.') || ['hub.toml', 'AGENTS.md', 'CLAUDE.md', 'docs'].includes(parts[0])) return false;
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && /^[A-Za-z0-9_.-]+$/.test(part));
}

function unquote(raw: string): string | null {
  const v = raw.trim();
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v) || /^'([^']*)'$/.exec(v);
  if (!m) return null;
  return m[1].replace(/\\(["\\])/g, '$1');
}

/**
 * Resolve a `hub.toml` repo URL against the hub's remote URL when it is relative (`./` or
 * `../`), the way `git submodule` resolves relative URLs.
 */
export function resolveHubRepoUrl(url: string, hubRemoteUrl?: string | null): string {
  const raw = url.trim();
  if (!raw.startsWith('./') && !raw.startsWith('../')) {
    const az = parseAzureRepoUrl(raw);
    return az ? azureRepoUrl(az) : raw;
  }
  if (!hubRemoteUrl) return raw;
  const azBase = parseAzureRepoUrl(hubRemoteUrl);
  const base = azBase ? azureRepoUrl(azBase) : hubRemoteUrl.trim();
  if (!validateRepoUrl(base)) return raw;
  try {
    const baseWithSlash = base.replace(/\/+$/, '') + '/';
    const resolvedUrl = new URL(raw, baseWithSlash);
    if (resolvedUrl.origin !== new URL(baseWithSlash).origin) return raw;
    let resolved = resolvedUrl.toString().replace(/\/+$/, '');
    const azResolved = parseAzureRepoUrl(resolved);
    if (azResolved) return azureRepoUrl(azResolved);
    if (validateGitHubUrl(base) && base.endsWith('.git') && !resolved.endsWith('.git') && validateGitHubUrl(`${resolved}.git`)) {
      resolved = `${resolved}.git`;
    }
    return resolved;
  } catch {
    return raw;
  }
}

/**
 * Read the subset of TOML that `bond hub` writes: top-level `name`/`base` and one
 * `[repos.<name>]` table per repo with string keys (url, path, base, link, agent,
 * description). Anything else is ignored; an unsafe name or path is an error, since the
 * orchestrator builds paths from them.
 */
export function parseHubToml(text: string, hubRemoteUrl?: string | null): HubToml {
  let name = '';
  let base = 'main';
  const repos: HubAnalysisRepo[] = [];
  let current: Record<string, string> | null = null;
  let currentName = '';
  const flush = () => {
    if (!current) return;
    const path = current.path || `repos/${currentName}`;
    if (!isSafeRepoPath(path)) throw new HubTomlError(`hub.toml: repo '${currentName}' has an unsafe path '${path}'`);
    const repoBase = current.base || 'main';
    if (!validateBranchName(repoBase)) throw new HubTomlError(`hub.toml: repo '${currentName}' has an invalid base '${repoBase}'`);
    const repo: HubAnalysisRepo = {
      name: currentName,
      path,
      url: current.url ? resolveHubRepoUrl(current.url, hubRemoteUrl) : null,
      base: repoBase,
      link: current.link || 'submodule',
    };
    if (current.agent) repo.agent = current.agent;
    repos.push(repo);
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const table = /^\[([^\]]+)\]$/.exec(line);
    if (table) {
      flush();
      const m = /^repos\.(?:"([^"]+)"|([A-Za-z0-9_.-]+))$/.exec(table[1].trim());
      if (m) {
        currentName = m[1] ?? m[2];
        if (!NAME_RE.test(currentName) || currentName === '_hub_') throw new HubTomlError(`hub.toml: invalid repo name '${currentName}'`);
        current = {};
      } else {
        current = null;
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const value = unquote(kv[2]);
    if (value === null) continue;
    if (current) {
      current[kv[1]] = value;
    } else if (kv[1] === 'name') {
      name = value;
    } else if (kv[1] === 'base') {
      base = value;
    }
  }
  flush();
  if (!validateBranchName(base)) throw new HubTomlError(`hub.toml: invalid base '${base}'`);
  const seen = new Set<string>();
  for (const r of repos) {
    if (seen.has(r.path)) throw new HubTomlError(`hub.toml: two repos use the path '${r.path}'`);
    seen.add(r.path);
  }
  return { name, base, repos };
}

/** The container's own .bond/hub.local.toml: where each symlinked repo's clone is. */
export function buildHubLocalToml(sources: Array<{ name: string; source: string }>): string {
  const lines = ['# bond-app (P5): clones of the symlinked repos inside this run\'s container.'];
  for (const s of sources) {
    lines.push('', `[repos.${s.name}]`, `source = "${s.source}"`);
  }
  return `${lines.join('\n')}\n`;
}

/** `https://github.com/org/repo(.git)` -> `{ owner, repo }`. */
export function githubParts(url: string): { owner: string; repo: string } | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** A hub repo name from a GitHub or Azure Repos URL, safe for paths. */
export function repoNameFromUrl(url: string): string {
  const name = githubParts(url)?.repo ?? parseAzureRepoUrl(url)?.repo ?? '';
  if (!NAME_RE.test(name)) throw new HubTomlError(`Cannot name a repo from '${url}'`);
  return name;
}

/** What the orchestrator found in the container, for the fixed checks. */
export interface HubProbe {
  hub: HubToml;
  /** Repos whose clone or submodule failed (name -> short reason). */
  inaccessible: Record<string, string>;
  /** Repos whose base branch is not on their origin. */
  missingBases: string[];
  /** Agents the team would start that are not installed in the image. */
  missingAgents: string[];
  /** `bond hub check --json` failures (level fail), as `repo: message`. */
  checkFailures: string[];
  /** A proposed URL for each repo without one, if GitHub says the token can read it. */
  proposedUrls: Record<string, string>;
}

/**
 * The fixed checks of the analysis (P5): repos without url or with a non-GitHub url,
 * repos the token cannot read, bases that do not exist, agents that are missing and
 * `bond hub check` failures. Each gap says what «Aprobar arreglos» would do, if anything.
 */
export function fixedGaps(probe: HubProbe): HubGap[] {
  const gaps: HubGap[] = [];
  let n = 0;
  const id = () => `g${++n}`;
  for (const r of probe.hub.repos) {
    if (!r.url) {
      const url = probe.proposedUrls[r.name];
      gaps.push({
        id: id(),
        kind: 'repo_without_url',
        repo: r.name,
        message: url
          ? `'${r.name}' no tiene url en hub.toml: no se puede montar fuera de su máquina. Propuesta: ${url}`
          : `'${r.name}' no tiene url en hub.toml: no se puede montar fuera de su máquina; añade su url en hub.toml`,
        fix: url ? { action: 'set_url', name: r.name, url } : null,
      });
      continue;
    }
    if (!validateRepoUrl(r.url)) {
      gaps.push({
        id: id(),
        kind: 'unsupported_url',
        repo: r.name,
        message: `'${r.name}' apunta a '${r.url}': bond-app solo monta repos de GitHub o Azure Repos (el token no sale a otros hosts)`,
        fix: null,
      });
      continue;
    }
    if (probe.inaccessible[r.name]) {
      const hostName = repoHostOf(r.url) === 'azure' ? 'Azure DevOps' : 'GitHub';
      gaps.push({
        id: id(),
        kind: 'repo_inaccessible',
        repo: r.name,
        message: `'${r.name}' (${r.url}) no se pudo montar con tu credencial de ${hostName}: ${probe.inaccessible[r.name]}`,
        fix: null,
      });
      continue;
    }
    if (probe.missingBases.includes(r.name)) {
      gaps.push({
        id: id(),
        kind: 'base_missing',
        repo: r.name,
        message: `La base '${r.base}' de '${r.name}' no existe en su remoto`,
        fix: null,
      });
    }
  }
  for (const agent of probe.missingAgents) {
    gaps.push({
      id: id(),
      kind: 'agent_missing',
      message: `El agente '${agent}' no está en la imagen del runner (Rebuild con él, o cambia el agente del repo)`,
      fix: null,
    });
  }
  for (const f of probe.checkFailures) {
    gaps.push({ id: id(), kind: 'hub_check', message: `bond hub check: ${f}`, fix: null });
  }
  return gaps;
}

/**
 * The hub agent's task: read the ticket (the user story), AGENTS.md and docs/ of the hub,
 * and say which repos the story needs that the hub lacks. Read-only; the answer is a JSON
 * object on the last line so the orchestrator can parse it.
 */
export function analysisPrompt(ticket: Ticket, hub: HubToml, instructions?: string): string {
  const repos = hub.repos.map((r) => `- ${r.name} (${r.path}): ${r.url ?? 'sin url'}`).join('\n') || '- (ninguno)';
  const story = [ticket.title, ticket.story ?? '', ticket.description ?? '', ticket.prompt ?? ''].filter((s) => s.trim()).join('\n\n');
  return [
    'Eres el agente de hub de bond-app. Antes de lanzar a un agente por repo, revisa si a este hub le falta algo para cubrir la historia de usuario.',
    'Lee AGENTS.md, hub.toml y docs/ del hub (solo lectura: no cambies nada ni ejecutes comandos que escriban).',
    '',
    `Repos del hub '${hub.name}':`,
    repos,
    '',
    'Historia de usuario:',
    story,
    '',
    ...(instructions && instructions.trim()
      ? ['Instrucciones de la persona que revisa el hub (tienen prioridad sobre tu análisis anterior):', instructions.trim(), '']
      : []),
    'Di qué repos nombra o necesita la historia y no están en el hub. No inventes repos: solo los que la historia o los docs nombran.',
    'Pon "ready": false sin repos que falten solo si sin otra cosa del hub la historia NO se puede hacer (di cuál en "summary"). Que falten un plan, docs o secciones de AGENTS.md por rellenar no impide empezar: eso es "ready": true.',
    'Termina con UNA línea que sea solo un objeto JSON, sin nada más en esa línea:',
    '{"ready": true|false, "missing": [{"name": "<repo>", "url": "<url git del repo: https://github.com/<owner>/<repo>.git o https://dev.azure.com/<org>/<proyecto>/_git/<repo>> o null", "why": "<motivo corto>"}], "summary": "<una frase>"}',
  ].join('\n');
}

export interface AgentAnswer {
  ready: boolean;
  missing: Array<{ name: string; url: string | null; why: string }>;
  summary: string;
}

function validateParsedAnswer(parsed: unknown): AgentAnswer | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as { ready?: unknown; missing?: unknown; summary?: unknown };
  if (typeof p.ready !== 'boolean') return null;
  const missing = Array.isArray(p.missing)
    ? p.missing
        .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === 'object')
        .map((m) => ({
          name: String(m.name ?? '').slice(0, 64),
          url: typeof m.url === 'string' && m.url ? m.url.trim() : null,
          why: String(m.why ?? '').slice(0, 300),
        }))
        .filter((m) => m.name || m.url)
        .slice(0, 10)
    : [];
  return { ready: p.ready && missing.length === 0, missing, summary: String(p.summary ?? '').slice(0, 500) };
}

/** The last JSON object of the agent's output, validated (single-line or block); null if there is none. */
export function parseAgentAnswer(output: string): AgentAnswer | null {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    const start = line.indexOf('{');
    const end = line.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      const parsed = JSON.parse(line.slice(start, end + 1));
      const res = validateParsedAnswer(parsed);
      if (res) return res;
    } catch {
      continue;
    }
  }

  // Fallback: extract markdown code blocks ```json ... ``` or ``` ... ```
  const blockRegex = /```(?:json)?\s*([\s\S]*?)\s*```/g;
  let match: RegExpExecArray | null;
  const blocks: string[] = [];
  while ((match = blockRegex.exec(output)) !== null) {
    blocks.push(match[1].trim());
  }
  for (const block of blocks.reverse()) {
    try {
      const parsed = JSON.parse(block);
      const res = validateParsedAnswer(parsed);
      if (res) return res;
    } catch {
      continue;
    }
  }

  // Fallback: outermost balanced or slice JSON object
  const firstBrace = output.indexOf('{');
  const lastBrace = output.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(output.slice(firstBrace, lastBrace + 1));
      const res = validateParsedAnswer(parsed);
      if (res) return res;
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * The agent's missing repos as gaps. A GitHub URL becomes a `hub_add` fix (on the base the
 * ticket gives, or main); a repo already in the hub (by name or url) is not missing.
 */
export function agentGaps(answer: AgentAnswer, hub: HubToml, startId: number): HubGap[] {
  const gaps: HubGap[] = [];
  // Review M-3: "not ready" with no repo named still stops the run, with the agent's reason.
  if (!answer.ready && answer.missing.length === 0) {
    return [{
      id: `g${startId + 1}`,
      kind: 'agent_not_ready',
      message: `El agente de hub dice que el hub no cubre la historia: ${answer.summary || 'sin motivo'}`,
      fix: null,
    }];
  }
  const names = new Set(hub.repos.map((r) => r.name.toLowerCase()));
  const urls = new Set(hub.repos.map((r) => (r.url ?? '').toLowerCase().replace(/\.git$/, '')));
  let n = startId;
  for (const m of answer.missing) {
    let url = m.url && validateRepoUrl(m.url) ? m.url : null;
    let name = m.name;
    if (url) {
      try {
        name = repoNameFromUrl(url);
      } catch {
        // Review M3: a url bond-app cannot name a repo from: a gap without a fix.
        url = null;
      }
    }
    if (names.has(name.toLowerCase()) || (url && urls.has(url.toLowerCase().replace(/\.git$/, '')))) continue;
    gaps.push({
      id: `g${++n}`,
      kind: 'missing_repo',
      repo: name,
      message: url
        ? `La historia necesita '${name}' y no está en el hub (${m.why || 'sin motivo'}). Propuesta: bond hub add ${url}`
        : `La historia necesita '${name}' y no está en el hub (${m.why || 'sin motivo'}); falta su url`,
      fix: url ? { action: 'hub_add', name, url, base_branch: 'main' } : null,
    });
  }
  return gaps;
}

/** Put `url = "<url>"` in the `[repos.<name>]` table of hub.toml (replacing one there). */
export function setRepoUrlInHubToml(text: string, name: string, url: string): string {
  if (!validateRepoUrl(url)) throw new HubTomlError(`Invalid url '${url}'`);
  const lines = text.split('\n');
  const header = lines.findIndex((l) => l.trim() === `[repos.${name}]` || l.trim() === `[repos."${name}"]`);
  if (header < 0) throw new HubTomlError(`hub.toml has no [repos.${name}]`);
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const urlLine = lines.slice(header + 1, end).findIndex((l) => /^\s*url\s*=/.test(l));
  if (urlLine >= 0) {
    lines[header + 1 + urlLine] = `url   = "${url}"`;
  } else {
    lines.splice(header + 1, 0, `url   = "${url}"`);
  }
  return lines.join('\n');
}

/** The analysis object stored on the run and shown on the card. */
export function buildAnalysis(args: {
  hub: HubToml;
  created: boolean;
  gaps: HubGap[];
  warnings: string[];
  agentSummary: string | null;
}): HubAnalysis {
  return {
    status: args.gaps.length === 0 ? 'ready' : 'gaps',
    hub: args.hub.name,
    created: args.created,
    repos: args.hub.repos,
    gaps: args.gaps,
    warnings: args.warnings,
    agent_summary: args.agentSummary,
    checked_at: new Date().toISOString(),
  };
}

/** Name of a ticket repo in its hub (the GitHub repo name); null if it has none. */
function nameOf(url: string): string | null {
  try {
    return repoNameFromUrl(url);
  } catch {
    return null;
  }
}

/**
 * P5 (user, 2026-11-11): the agent of each repo of the team: the one the ticket gives it
 * (`repos[].agent` of a list, `repo_agents` of an existing hub), else the ticket's agent.
 * bond team, launched without --agent, takes it from the repo's bond.toml default_agent,
 * which the run sets to this in the container.
 */
export function teamAgentFor(ticket: Ticket, repoName: string): string {
  const fromList = ticket.repos.find((r) => nameOf(r.url) === repoName)?.agent;
  const agent = fromList || ticket.repo_agents?.[repoName] || ticket.agent;
  return isValidAgent(agent) ? agent : ticket.agent;
}

/** The agents a team on this hub starts (one per repo). */
export function teamAgents(ticket: Ticket, hub: HubToml): string[] {
  const agents = new Set<string>();
  for (const r of hub.repos) agents.add(teamAgentFor(ticket, r.name));
  if (hub.repos.length === 0 && isValidAgent(ticket.agent)) agents.add(ticket.agent);
  return [...agents].filter((a) => isValidAgent(a));
}

/**
 * Review M-4: bond hub check's `agentes` check lists every agent of a repo's bond.toml that
 * is not installed. It is a gap only if the team's agent for that repo is among them.
 * Unparseable detail: a gap (fail closed).
 */
export function agentesFailureMatters(detail: string | undefined, teamAgent: string): boolean {
  const m = /:\s*([a-z0-9_, -]+)$/i.exec(detail ?? '');
  if (!m) return true;
  const missing = m[1].split(',').map((a) => a.trim()).filter(Boolean);
  return missing.includes(teamAgent);
}
