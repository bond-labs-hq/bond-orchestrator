/**
 * LOOP P3 (issue #2): the loop engine's pure parts. bond-app owns the loop's clock: it counts
 * iterations, applies the limits and can pause or stop it. gru (skill loop-lead, in bond) owns
 * the judgement. They talk through the run's `bond-app` command (the same FIFO channel as
 * `bond-app pr`):
 *
 * - a member asks gru: `bond-app ask "<q>"`, which reaches gru's terminal as
 *   `[bond-app ask #<n> de <agent>] …`; gru answers with `bond-app answer <n> "<text>"`;
 * - gru closes a review round with `bond-app loop next --progress yes|no "<summary>"`, asks the
 *   person with `bond-app loop needs-human "<why>"`, and ends with
 *   `bond-app loop finish --result pass|fail --report <path>`.
 *
 * Decisions: D1 (bond-app holds the clock), D2 (an iteration is one review round of gru), D3
 * (questions through bond-app ask), D5 (pass delivers, fail waits), D6 (start from the run),
 * Dockerless loops also run in a local checkout, with manual delivery for an existing folder; the environment variables instead of an AGENTS.md block (bond#91).
 */

export type LoopState = 'running' | 'paused' | 'finishing' | 'finished' | 'stopped';

/** Where gru keeps the loop log (in the hub), by default. */
export const loopLogPath = (runId: string) => `docs/loops/${runId}.md`;

/** The file the agents' environment loads (via agent-env.sh) while the loop runs. */
export const LOOP_ENV_FILE = '/home/runner/.config/bond-app/loop.env';

/**
 * The loop's environment: BOND_LOOP=1 for every agent of the run, and the role from BOND_AGENT
 * (`<kind>/gru` is the leader, the rest members). Loaded by every agent shell through
 * agent-env.sh, so agents already running see it from their next command on.
 */
export function loopEnv(runId: string): string {
  return [
    '# bond-app LOOP (issue #2): written when the loop starts, removed when it ends.',
    'export BOND_LOOP=1',
    'case "${BOND_AGENT:-}" in */gru) export BOND_LOOP_ROLE=lead ;; *) export BOND_LOOP_ROLE=member ;; esac',
    `export BOND_LOOP_LOG='${loopLogPath(runId)}'`,
    '',
  ].join('\n');
}

/**
 * As runner: write loop.env (on stdin) and make agent-env.sh load it (once). An agent-env.sh
 * from before the loop existed gets the line appended.
 */
export const LOOP_ENV_ON_COMMAND = [
  'sh', '-c',
  [
    'set -eu; umask 077',
    'd=/home/runner/.config/bond-app; mkdir -p "$d"',
    'cat > "$d/loop.env"',
    'line=\'[ -r /home/runner/.config/bond-app/loop.env ] && . /home/runner/.config/bond-app/loop.env\'',
    'touch "$d/agent-env.sh"',
    'grep -qF "$line" "$d/agent-env.sh" || printf \'%s\\n\' "$line" >> "$d/agent-env.sh"',
  ].join('\n'),
];

/** As runner: the loop is over; agents stop seeing BOND_LOOP from their next command. */
export const LOOP_ENV_OFF_COMMAND = ['sh', '-c', 'rm -f /home/runner/.config/bond-app/loop.env'];

/**
 * As runner, in the hub: make the loop skills available to the run's agents. They come with
 * bond (catalog, bond#91) and are copied from its runtime into the hub's `.agents/skills`,
 * linked from `.claude/skills` when that folder exists. A skill the hub already tracks in git
 * is the hub's own: left as it is. What bond-app adds goes to the clone's .git/info/exclude,
 * so it never ends up in the hub's commits or PR. Exit 4 when the image's bond does not carry
 * them (older than the loop).
 */
export const LOOP_SKILLS_SCRIPT = [
  'set -eu',
  'cd "$1"',
  'bond --version >/dev/null 2>&1 || true',
  'exclude=$(git rev-parse --git-path info/exclude 2>/dev/null || true)',
  'ignore() { [ -n "$exclude" ] || return 0; mkdir -p "$(dirname "$exclude")"; touch "$exclude"; grep -qxF "$1" "$exclude" || printf \'%s\\n\' "$1" >> "$exclude"; }',
  'for s in loop-lead loop-member; do',
  '  src=$(ls -d "$HOME"/.bond/runtime/*/catalog/skills/"$s" 2>/dev/null | sort -V | tail -1)',
  '  [ -n "$src" ] || { echo "missing $s" >&2; exit 4; }',
  '  if [ -n "$(git ls-files -- ".agents/skills/$s" 2>/dev/null)" ]; then echo "hub $s"; continue; fi',
  '  mkdir -p .agents/skills',
  '  rm -rf ".agents/skills/$s" && cp -R "$src" ".agents/skills/$s"',
  '  ignore "/.agents/skills/$s/"',
  '  if [ -d .claude/skills ] && [ ! -e ".claude/skills/$s" ]; then ln -s "../../.agents/skills/$s" ".claude/skills/$s"; ignore "/.claude/skills/$s"; fi',
  'done',
  'echo ok',
].join('\n');

export interface LoopRound {
  iteration: number;
  stalls: number;
  action: 'continue' | 'finish' | 'stall';
}

/**
 * gru closed a review round: count it, and count the rounds in a row without progress. At the
 * stall limit the loop stops (a person is needed); at the maximum, gru is told to finish with
 * its evaluation. `max` null = no limit.
 */
export function nextRound(cur: { iteration: number; stalls: number }, progress: boolean, max: number | null, stallLimit: number): LoopRound {
  const iteration = cur.iteration + 1;
  const stalls = progress ? 0 : cur.stalls + 1;
  if (stalls >= stallLimit) return { iteration, stalls, action: 'stall' };
  if (max !== null && iteration >= max) return { iteration, stalls, action: 'finish' };
  return { iteration, stalls, action: 'continue' };
}

/** A plan gru can carry out: a Markdown file right under the hub's docs/plans/. */
export const PLAN_PATH_RE = /^(?:project-)?docs\/plans\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$/;

/** The person's free text in one line (it is typed into gru's terminal). */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Instructions inline in the start message, at most; the full text is in the loop log. */
export const LOOP_INLINE_MAX = 1200;

/** The first message to gru when the loop starts (one line: it is typed into its terminal). */
export function loopStartMessage(runId: string, max: number | null, plan = '', instructions = '', scope: 'hub' | 'folder' | 'clone' = 'hub'): string {
  const limit = max === null ? 'sin límite de iteraciones' : `máximo ${max} iteraciones`;
  const log = loopLogPath(runId);
  const what = plan ? `el plan ${plan}` : 'el plan de la historia del ticket (si no está en docs/plans/, escríbelo ahí primero con plan-create)';
  const base = scope !== 'hub'
    ? `[bond-app loop] Arranca el loop local (${limit}). Eres gru. Lee la guía loop-lead en "$BOND_APP_RUN_DIR/../loop-lead.md" y ejecuta ${plan ? 'el plan ' + plan : 'la historia del ticket'}. Registro: ${log}. ${scope === 'folder' ? 'Carpeta compartida: entrega manual, sin push ni PR.' : 'Bond entrega el clon tras la evaluación positiva.'}`
    : `[bond-app loop] Arranca el modo loop (${limit}). Usa la skill loop-lead: ejecuta ${what} con el equipo, una vuelta de revisión por iteración; registro del loop en ${log}; cierra cada vuelta con bond-app loop next --progress yes|no "<resumen>" y termina con bond-app loop finish.`;
  const text = oneLine(instructions);
  if (!text) return base;
  const inline = text.length > LOOP_INLINE_MAX ? `${text.slice(0, LOOP_INLINE_MAX)}… (sigue en el registro)` : text;
  return `${base} Instrucciones de la persona para este loop (están al principio de ${log}; reléelas en cada vuelta y cúmplelas): ${inline}`;
}

/** A message from the person while the loop runs, as it reaches gru (one line). */
export function loopMessageText(runId: string, text: string): string {
  return `[bond-app loop] Nueva instrucción de la persona (queda en ${loopLogPath(runId)}; tenla en cuenta desde ahora y en las vueltas siguientes): ${oneLine(text)}`;
}

/** The block bond-app writes at the top of the loop log when the loop starts. */
export function loopLogStart(at: string, plan: string, max: number | null, instructions: string, reviews?: number): string {
  const text = instructions.trim();
  return [
    `## Inicio del loop (${at})`,
    '',
    plan ? `- Plan: \`${plan}\`` : '- Plan: el de la historia del ticket (sin fichero en docs/plans/ al empezar)',
    reviews ? `- Loop supervisado · máximo de revisiones por fase · ${reviews}`
      : `- Iteraciones: ${max === null ? 'sin límite' : `máximo ${max}`}`,
    '',
    '### Instrucciones de la persona',
    '',
    text || '(ninguna: sigue el plan tal cual)',
    '',
  ].join('\n');
}

/** A message of the person, appended to the loop log. */
export function loopLogMessage(at: string, text: string): string {
  return ['', `## Instrucción de la persona (${at})`, '', text.trim(), ''].join('\n');
}

/**
 * As runner: append stdin to the loop log in the hub ($1 hub dir, $2 log path, $3 run id),
 * with a title when the file is new.
 */
export const LOOP_LOG_APPEND_SCRIPT = [
  'set -eu',
  'cd "$1"',
  'mkdir -p "$(dirname "$2")"',
  'if [ -s "$2" ]; then printf \'\\n\' >> "$2"; else printf \'# Registro del loop %s\\n\\n\' "$3" > "$2"; fi',
  'cat >> "$2"',
].join('\n');

/** As runner, in the hub ($1): the plans gru can carry out, one path per line. */
export const LOOP_PLANS_SCRIPT = 'cd "$1" && for f in docs/plans/*.md project-docs/plans/*.md; do [ ! -L "${f%%/*}" ] && [ ! -L "${f%/*}" ] && [ ! -L "$f" ] && [ -f "$f" ] && printf \'%s\\n\' "$f"; done; true';

/** The plans, newest first (their names start with the date). */
export function sortPlans(lines: string): string[] {
  return [...new Set(lines.split('\n').map((l) => l.trim()).filter((l) => PLAN_PATH_RE.test(l)))].sort().reverse();
}

/** A member's question as it reaches gru (one line). */
export function askMessage(n: number, agent: string, question: string): string {
  const q = question.replace(/\s+/g, ' ').trim();
  return `[bond-app ask #${n} de ${agent}] ${q} (contesta con: bond-app answer ${n} "<tu respuesta>")`;
}

/** Texts going through the FIFO stay under PIPE_BUF once encoded (one atomic line). */
export const LOOP_TEXT_MAX = 2000;

/**
 * The in-container CLI for `bond-app ask|answer|loop` (node, installed next to the `bond-app`
 * shell script, which hands these commands to it). It writes one line
 * `<token> <reqId> <base64 json>` to the run's FIFO and waits for
 * /var/run/bond-app/pr-<reqId>.json.
 */
export const BOND_APP_LOOP_CLI = String.raw`#!/usr/bin/env node
// bond-app loop CLI (issue #2): ask, answer and loop, through the run's FIFO channel.
const fs = require('fs');
const crypto = require('crypto');
const MAX = ${LOOP_TEXT_MAX};
const [cmd, ...args] = process.argv.slice(2);
const die = (m, code = 1) => { process.stderr.write('bond-app: ' + m + '\n'); process.exit(code); };
const usage = 'uso: bond-app ask "<pregunta>" | bond-app answer <n> "<respuesta>" | bond-app loop submit <sha> "<pruebas>" | bond-app loop review approve|changes <sha> "<informe>" | bond-app loop next --progress yes|no "<resumen>" | bond-app loop needs-human "<motivo>" | bond-app loop finish --result pass|fail --report <ruta> | bond-app loop status';
const text = (s) => { const t = String(s || '').trim(); if (!t) die(usage); return t.slice(0, MAX); };
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const rest = () => args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--'))).slice(1).join(' ');
let req;
if (cmd === 'ask') req = { cmd: 'ask', agent: process.env.BOND_AGENT || 'agente', question: text(args.join(' ')) };
else if (cmd === 'answer') {
  const n = Number(args[0]);
  if (!Number.isInteger(n) || n < 1) die(usage);
  req = { cmd: 'answer', n, text: text(args.slice(1).join(' ')) };
} else if (cmd === 'loop') {
  const sub = args[0];
  if (sub === 'submit' || sub === 'review') {
    const verdict = sub === 'review' ? args[1] : 'submit';
    const offset = sub === 'review' ? 2 : 1;
    req = { cmd: 'loop-work', verdict, sha: args[offset], report: text(args.slice(offset + 1).join(' ')), terminal: process.env.HC_TERMINAL_ID };
  } else if (sub === 'next') {
    const p = opt('--progress');
    if (p !== 'yes' && p !== 'no') die(usage);
    req = { cmd: 'loop-next', progress: p === 'yes', summary: text(rest()) };
  } else if (sub === 'needs-human') req = { cmd: 'loop-needs-human', why: text(args.slice(1).join(' ')) };
  else if (sub === 'finish') {
    const r = opt('--result');
    if (r !== 'pass' && r !== 'fail') die(usage);
    req = { cmd: 'loop-finish', result: r, report: String(opt('--report') || '').slice(0, 300) };
  } else if (sub === 'status') req = { cmd: 'loop-status' };
  else die(usage);
} else die(usage);
req.agent = req.agent || process.env.BOND_AGENT || '';
const dir = process.env.BOND_APP_RUN_DIR || '/var/run/bond-app';
const env = dir + '/pr.env', fifo = dir + '/pr.fifo';
let token = '';
try { token = (/BOND_APP_PR_TOKEN=([a-f0-9]+)/.exec(fs.readFileSync(env, 'utf8')) || [])[1] || ''; } catch {}
if (!token) die('canal de bond-app no configurado (' + env + ')');
if (!fs.existsSync(fifo)) die('canal de bond-app no disponible (' + fifo + ')');
const id = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
const res = dir + '/pr-' + id + '.json';
fs.writeFileSync(fifo, token + ' ' + id + ' ' + Buffer.from(JSON.stringify(req)).toString('base64') + '\n');
const limit = Date.now() + (cmd === 'ask' ? Number(process.env.BOND_APP_ASK_TIMEOUT_S || 3600) : req.cmd === 'loop-work' ? 3600 : 120) * 1000;
const tick = () => {
  if (fs.existsSync(res)) {
    let out = {};
    try { out = JSON.parse(fs.readFileSync(res, 'utf8')); } catch {}
    try { fs.unlinkSync(res); } catch {}
    if (out.message) process.stdout.write(out.message + '\n');
    process.exit(out.ok ? 0 : 1);
  }
  if (Date.now() > limit) die(cmd === 'ask' ? 'gru no ha contestado a tiempo: sigue con lo que puedas y cuéntalo en tu informe' : 'bond-app no responde');
  setTimeout(tick, 1000);
};
tick();
`;
