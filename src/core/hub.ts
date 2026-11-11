/**
 * P5: a run's hub, the pure part (no Docker): reading hub.toml, writing the container's
 * .bond/hub.local.toml, the fixed checks of the hub analysis, the hub agent's prompt and
 * answer, and the text edits «Aprobar arreglos» makes. The orchestrator does the I/O.
 */
import { validateBranchName, validateGitHubUrl, isValidAgent } from '../types.ts';
export { NAME_RE as REPO_NAME_RE };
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
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && /^[A-Za-z0-9_.-]+$/.test(part));
}

function unquote(raw: string): string | null {
  const v = raw.trim();
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v) || /^'([^']*)'$/.exec(v);
  if (!m) return null;
  return m[1].replace(/\\(["\\])/g, '$1');
}

/**
 * Read the subset of TOML that `bond hub` writes: top-level `name`/`base` and one
 * `[repos.<name>]` table per repo with string keys (url, path, base, link, agent,
 * description). Anything else is ignored; an unsafe name or path is an error, since the
 * orchestrator builds paths from them.
 */
export function parseHubToml(text: string): HubToml {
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
      url: current.url ? current.url : null,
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
        if (!NAME_RE.test(currentName)) throw new HubTomlError(`hub.toml: invalid repo name '${currentName}'`);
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

/** A hub repo name from a GitHub URL, safe for paths. */
export function repoNameFromUrl(url: string): string {
  const name = githubParts(url)?.repo ?? '';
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
    if (!validateGitHubUrl(r.url)) {
      gaps.push({
        id: id(),
        kind: 'unsupported_url',
        repo: r.name,
        message: `'${r.name}' apunta a '${r.url}': bond-app solo monta repos de https://github.com (el token no sale a otros hosts)`,
        fix: null,
      });
      continue;
    }
    if (probe.inaccessible[r.name]) {
      gaps.push({
        id: id(),
        kind: 'repo_inaccessible',
        repo: r.name,
        message: `'${r.name}' (${r.url}) no se pudo montar con tu credencial de GitHub: ${probe.inaccessible[r.name]}`,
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
export function analysisPrompt(ticket: Ticket, hub: HubToml): string {
  const repos = hub.repos.map((r) => `- ${r.name} (${r.path}): ${r.url ?? 'sin url'}`).join('\n') || '- (ninguno)';
  const story = [ticket.title, ticket.description ?? '', ticket.prompt ?? ''].filter((s) => s.trim()).join('\n\n');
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
    'Di qué repos nombra o necesita la historia y no están en el hub. No inventes repos: solo los que la historia o los docs nombran.',
    'Termina con UNA línea que sea solo un objeto JSON, sin nada más en esa línea:',
    '{"ready": true|false, "missing": [{"name": "<repo>", "url": "https://github.com/<owner>/<repo>.git o null", "why": "<motivo corto>"}], "summary": "<una frase>"}',
  ].join('\n');
}

export interface AgentAnswer {
  ready: boolean;
  missing: Array<{ name: string; url: string | null; why: string }>;
  summary: string;
}

/** The last JSON object line of the agent's output, validated; null if there is none. */
export function parseAgentAnswer(output: string): AgentAnswer | null {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    const start = line.indexOf('{');
    const end = line.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.slice(start, end + 1));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const p = parsed as { ready?: unknown; missing?: unknown; summary?: unknown };
    if (typeof p.ready !== 'boolean') continue;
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
  return null;
}

/**
 * The agent's missing repos as gaps. A GitHub URL becomes a `hub_add` fix (on the base the
 * ticket gives, or main); a repo already in the hub (by name or url) is not missing.
 */
export function agentGaps(answer: AgentAnswer, hub: HubToml, startId: number): HubGap[] {
  const gaps: HubGap[] = [];
  const names = new Set(hub.repos.map((r) => r.name.toLowerCase()));
  const urls = new Set(hub.repos.map((r) => (r.url ?? '').toLowerCase().replace(/\.git$/, '')));
  let n = startId;
  for (const m of answer.missing) {
    let url = m.url && validateGitHubUrl(m.url) ? m.url : null;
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
        : `La historia necesita '${name}' y no está en el hub (${m.why || 'sin motivo'}); falta su url de GitHub`,
      fix: url ? { action: 'hub_add', name, url, base_branch: 'main' } : null,
    });
  }
  return gaps;
}

/** Put `url = "<url>"` in the `[repos.<name>]` table of hub.toml (replacing one there). */
export function setRepoUrlInHubToml(text: string, name: string, url: string): string {
  if (!validateGitHubUrl(url)) throw new HubTomlError(`Invalid url '${url}'`);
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

/**
 * The agents a team on this hub starts: `bond team --agent <ticket agent>` for every repo
 * (bond takes one agent per branch; review M4).
 */
export function teamAgents(ticket: Ticket, _hub: HubToml): string[] {
  return isValidAgent(ticket.agent) ? [ticket.agent] : [];
}
