import { isValidAgent, type SupportedAgent } from '../types.ts';

export interface Role { agent: SupportedAgent | null; model: string | null }
export interface LoopTeam {
  lead: Role;
  developer: Role;
  reviewer: Role;
  max_reviews: number;
}

export function teamSettings(input: unknown, base?: LoopTeam): LoopTeam {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid loop team');
  const obj = input as Record<string, unknown>;
  if (Object.keys(obj).some(k => !['lead', 'developer', 'reviewer', 'max_reviews'].includes(k))) throw new Error('Unknown loop team field');
  const role = (name: 'lead' | 'developer' | 'reviewer'): Role => {
    const value = obj[name];
    if (value === undefined) return base?.[name] ?? { agent: null, model: null };
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid role: ' + name);
    if (Object.keys(value).some(k => k !== 'agent' && k !== 'model')) throw new Error('Unknown field: ' + name);
    const { agent = null, model = null } = value as Record<string, unknown>;
    if (agent !== null && (typeof agent !== 'string' || !isValidAgent(agent))) throw new Error('Invalid agent: ' + name);
    if (model !== null && (!agent || agent === 'agy' || typeof model !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/@-]{0,119}$/.test(model))) {
      throw new Error('Choose an agent and a valid model ID for ' + name);
    }
    return { agent, model };
  };
  const max = obj.max_reviews === undefined ? base?.max_reviews ?? 3 : obj.max_reviews;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 10) throw new Error('max_reviews must be 1–10');
  return { lead: role('lead'), developer: role('developer'), reviewer: role('reviewer'), max_reviews: max };
}

export interface Phase {
  id: string;
  title: string;
  dependencies: string[];
  owner?: string;
  human?: boolean;
  devName?: string;
  reviewName?: string;
  target?: string;
  integration?: string;
  status: 'pending' | 'developing' | 'reviewing' | 'approved' | 'verifying' | 'integrated';
  round: number;
  base?: string;
  sha?: string;
  merge?: string;
  development?: string;
  review?: string;
  developer?: string;
  reviewer?: string;
  evidence: string[];
}

export interface Supervised {
  id: string;
  team: LoopTeam;
  phases: Phase[];
  current: number;
  auto_integrate: boolean;
  publish: boolean;
  verify: string;
  branch: string;
  manual?: string;
  blocked?: string;
  acceptance?: 'pending' | 'accepted';
  planHash?: string;
}

export function parsePhases(markdown: string): Phase[] {
  const clean = markdown.replace(/\r/g, '').replace(/^```[^\n]*\n[\s\S]*?^```.*$/gm, '');
  // Older plans use "## Stage S46". Nested headings like "### Stage S46 gate"
  // are checks within that stage and must not become a second phase.
  const headers = [...clean.matchAll(/^(?:#{2,4}[ \t]+(?:(?:Phase|Fase)[ \t]+)?(?=P)|##[ \t]+(?:Stage|Etapa)[ \t]+(?=S))([PS]\d+)\b[ \t:·.\-–—]*(.*)$/gim)];
  if (!headers.length || headers.length > 100) throw new Error('El plan debe tener entre 1 y 100 fases con títulos como ### P1: Tarea');
  const phases: Phase[] = [];
  const lines = clean.split('\n');
  for (const [i, h] of headers.entries()) {
    const id = h[1].toUpperCase();
    if (phases.some(p => p.id === id)) throw new Error('Fase duplicada: ' + id);
    const body = clean.slice(h.index! + h[0].length, headers[i + 1]?.index).split(/^##\s/m)[0];
    const dep = (/^[-*]\s*(?:Dependencies|Dependencias)\s*:\s*(.*)$/im.exec(body)?.[1] ?? '')
      .replace(/\([^)]*\)|\*/g, '').split(/[.;]/)[0].trim();
    const dependencies = /^(none|ningun[ao]|sin dependencias|independ)/i.test(dep) ? []
      : /^(todas|all)\b/i.test(dep) ? phases.map(p => p.id) : [...new Set(dep.toUpperCase().match(/\b[PS]\d+\b/g) ?? [])];
    if (dep && !dependencies.length && !/^(?:none|ningun[ao]|sin dependencias|independ|n\/a|[-—])/i.test(dep)) throw new Error('Dependencias ambiguas en ' + id);
    const progress = lines.find(line => /^\|\s*([PS]\d+)\b/i.exec(line)?.[1].toUpperCase() === id) ?? '';
    const [, , implementation = '', verification = '', review = ''] = progress.split('|').map(cell => cell.trim());
    const approved = /^(accepted|aprobada|approved)\b/i;
    const compact = /^implemented\s*\+\s*passed\b/i.test(implementation);
    const done = /^done \(HUMAN/i.test(implementation) || (compact
      ? /(?<!\bnot |\bno )\b(?:aprobada|approved|accepted)\b/i.test(verification)
      : /^implemented\b/i.test(implementation) && /^passed\b/i.test(verification) && approved.test(review));
    const owner = /^[-*]\s*(?:Owning repository|Repositorio)\s*:\s*`?([\w.-]+)/im.exec(body)?.[1]?.replace(/\.$/, '');
    phases.push({ id, title: h[2].trim().slice(0, 150) || id, dependencies, owner, human: /^pending \(HUMAN/i.test(implementation), status: done ? 'integrated' : 'pending', round: 0, evidence: [] });
  }
  const seen = new Set<string>();
  while (seen.size < phases.length) {
    const p = phases.find(p => !seen.has(p.id) && p.dependencies.every(d => seen.has(d)));
    if (!p) throw new Error('El plan contiene un ciclo o una dependencia desconocida');
    seen.add(p.id);
  }
  return phases;
}

export function nextPhase(phases: Phase[]): number {
  return phases.findIndex(p => p.status === 'pending' && p.dependencies.every(id => phases.some(q => q.id === id && q.status === 'integrated')));
}
