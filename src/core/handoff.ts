/**
 * Issue #3 («Relanzar con resumen») P1: the handoff a relaunched agent starts from.
 *
 * Everything comes from outside the stuck agent: its session files (`bond summary`, and pi's
 * last compaction summary), git, and the decisions recorded in the run. Nothing is asked of the
 * agent, and nothing is written into its window. A Claude that hit its usage limit, or a pi with
 * a full context, can still be replaced. No LLM, and no secrets: the text is redacted before it
 * is written or shown.
 */

/** Sections the gather script prints, in order, each after an `@@<name>` line. */
export const GATHER_SECTIONS = ['summary', 'branch', 'base', 'log', 'status', 'diffstat', 'compaction', 'decisions'] as const;
export type GatherSection = (typeof GATHER_SECTIONS)[number];

/**
 * Runs in the container as runner: `sh -c <script> bond-handoff <cwd> <kind> <base>`. Every
 * part is best effort (an older bond without `summary`, a cwd that is not a repo…) and capped,
 * so the handoff never grows without bound.
 */
export const HANDOFF_GATHER_SCRIPT = [
  'cd "$1" 2>/dev/null || exit 3',
  'k="$2"; base="$3"',
  'echo "@@summary"',
  'if command -v bond >/dev/null 2>&1 && bond summary --help >/dev/null 2>&1; then bond summary "$k" -n 8 </dev/null 2>/dev/null | head -c 12000; fi',
  'echo; echo "@@branch"; git rev-parse --abbrev-ref HEAD 2>/dev/null',
  'b=$(git config bondapp.base 2>/dev/null || true); [ -n "$b" ] || b="$base"',
  'ref=""; for r in "origin/$b" "$b"; do if [ -n "$b" ] && git rev-parse --verify -q "$r" >/dev/null 2>&1; then ref="$r"; break; fi; done',
  'echo "@@base"; echo "$ref"',
  'echo "@@log"; [ -n "$ref" ] && git log --oneline "$ref"..HEAD 2>/dev/null | head -40',
  'echo "@@status"; git status --short 2>/dev/null | head -60',
  'echo "@@diffstat"; git diff --stat HEAD 2>/dev/null | tail -40',
  'echo "@@compaction"',
  // pi keeps its sessions in ~/.pi/agent/sessions/--<cwd with / as ->--/; the last compaction
  // entry of the newest one is the summary pi itself made (when compaction still worked).
  `[ "$k" = pi ] && node -e 'const fs=require("fs"),p=require("path");const d=p.join(process.env.HOME||"/home/runner",".pi/agent/sessions","--"+process.argv[1].replace(/^\\//,"").replace(/\\//g,"-")+"--");let f;try{f=fs.readdirSync(d).filter(x=>x.endsWith(".jsonl")).map(x=>p.join(d,x)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0]}catch{}if(f){let s="";for(const l of fs.readFileSync(f,"utf8").split("\\n")){try{const e=JSON.parse(l);if(e.type==="compaction"&&typeof e.summary==="string")s=e.summary}catch{}}process.stdout.write(s.slice(0,8000))}' "$1" 2>/dev/null`,
  'echo; echo "@@decisions"; if command -v bond >/dev/null 2>&1; then bond decisions --json </dev/null 2>/dev/null | head -c 40000; fi',
  'exit 0',
].join('\n');

/** The gather output split by section (missing sections are ''). */
export function parseGather(output: string): Record<GatherSection, string> {
  const out = Object.fromEntries(GATHER_SECTIONS.map((s) => [s, ''])) as Record<GatherSection, string>;
  let current: GatherSection | null = null;
  const buf: string[] = [];
  const flush = () => {
    // Only blank lines and the end are trimmed: `git status --short` lines start with a space.
    if (current) out[current] = buf.join('\n').replace(/^(\s*\n)+/, '').trimEnd();
    buf.length = 0;
  };
  for (const line of output.split('\n')) {
    const m = /^@@([a-z]+)$/.exec(line.trim());
    if (m && (GATHER_SECTIONS as readonly string[]).includes(m[1])) {
      flush();
      current = m[1] as GatherSection;
    } else if (current) buf.push(line);
  }
  flush();
  return out;
}

export interface HandoffDecision {
  id: string;
  title: string;
  status: string;
}

/** The run's decisions taken by `agentName` (`decided_by` ends in `/<name>`) since `since`. */
export function decisionsBy(decisionsJson: string, agentName: string, since: string | null): HandoffDecision[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decisionsJson);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { decisions?: unknown })?.decisions) ? (parsed as { decisions: unknown[] }).decisions : [];
  const day = since ? since.slice(0, 10) : '';
  const out: HandoffDecision[] = [];
  for (const d of list as Array<Record<string, unknown>>) {
    const by = String(d.decided_by ?? '');
    const date = String(d.date ?? '');
    if (!by.endsWith(`/${agentName}`)) continue;
    if (day && date && date < day) continue;
    out.push({ id: String(d.id ?? ''), title: String(d.title ?? ''), status: String(d.status ?? '') });
  }
  return out.slice(0, 30);
}

/** Token shapes that must never reach a handoff, whatever printed them. */
const TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g,
];

/** Replaces the run's known secrets and common token shapes with `***`. */
export function redactSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join('***');
  }
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, (m, p1) => (typeof p1 === 'string' && p1.startsWith('http') ? `${p1}***@` : '***'));
  }
  return out;
}

export interface HandoffInput {
  ticketTitle: string;
  task: string;
  agentName: string;
  fromKind: string;
  toKind: string;
  reason: string;
  cwd: string;
  /** The hub leader, when the relaunched agent is a team member. */
  leader?: string | null;
  gather: Record<GatherSection, string>;
  decisions: HandoffDecision[];
}

/** Headings of embedded text two levels down, so they nest under the handoff's own `##`. */
const demote = (s: string) => s.replace(/^(#{1,4})(?=\s)/gm, '##$1');

const fence = (s: string) => '```\n' + s.replace(/```/g, '``​`') + '\n```';

/** The handoff as Markdown (sections with nothing in them are left out). */
export function buildHandoff(input: HandoffInput): string {
  const g = input.gather;
  const parts: string[] = [];
  parts.push(`# Traspaso: retomas el trabajo de ${input.agentName}`);
  parts.push(
    [
      `Otro agente (${input.fromKind}) trabajaba en este run como **${input.agentName}** y se ha relanzado con ${input.toKind}.`,
      `Motivo: ${input.reason}.`,
      `Carpeta: \`${input.cwd}\`.`,
      input.leader ? `Eres un miembro del equipo; el líder del hub es **${input.leader}**: pregúntale a él.` : null,
      'Su último paso pudo quedar a medias (el corte pudo llegar en mitad de una herramienta): revisa el estado de git de abajo antes de seguir, y no repitas lo que ya está commiteado.',
    ]
      .filter(Boolean)
      .join('\n'),
  );
  parts.push(`## La tarea del ticket\n\n**${input.ticketTitle}**\n\n${input.task.trim().slice(0, 6000)}`);
  if (g.compaction) parts.push(`## Último resumen de su sesión (compactación de pi)\n\n${demote(g.compaction)}`);
  if (g.summary) parts.push(`## Lo último de su sesión (bond summary)\n\n${demote(g.summary)}`);
  const git: string[] = [];
  if (g.branch) git.push(`Rama: \`${g.branch}\`${g.base ? ` (base \`${g.base}\`)` : ''}`);
  if (g.log) git.push(`Commits sobre la base:\n${fence(g.log)}`);
  git.push(g.status ? `Cambios sin commitear:\n${fence(g.status)}` : 'Sin cambios sin commitear.');
  if (g.diffstat) git.push(`Diff sin commitear (resumen):\n${fence(g.diffstat)}`);
  parts.push(`## Estado de git\n\n${git.join('\n\n')}`);
  if (input.decisions.length) {
    parts.push(`## Decisiones que registró en el run\n\n${input.decisions.map((d) => `- \`${d.id}\` (${d.status}): ${d.title}`).join('\n')}`);
  }
  parts.push('## Qué hacer ahora\n\nLee lo anterior, comprueba el estado real del repo y continúa la tarea desde donde se quedó. Si algo no cuadra, pregunta.');
  return `${parts.join('\n\n')}\n`;
}
