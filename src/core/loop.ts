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
 * D7 (hub only); the environment variables instead of an AGENTS.md block (bond#91).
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
 * linked from `.claude/skills` when that folder exists. Exit 4 when the image's bond does not
 * carry them (older than the loop).
 */
export const LOOP_SKILLS_SCRIPT = [
  'set -eu',
  'cd "$1"',
  'bond --version >/dev/null 2>&1 || true',
  'for s in loop-lead loop-member; do',
  '  src=$(ls -d "$HOME"/.bond/runtime/*/catalog/skills/"$s" 2>/dev/null | sort -V | tail -1)',
  '  [ -n "$src" ] || { echo "missing $s" >&2; exit 4; }',
  '  mkdir -p .agents/skills',
  '  rm -rf ".agents/skills/$s" && cp -R "$src" ".agents/skills/$s"',
  '  if [ -d .claude/skills ] && [ ! -e ".claude/skills/$s" ]; then ln -s "../../.agents/skills/$s" ".claude/skills/$s"; fi',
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

/** The first message to gru when the loop starts (one line: it is typed into its terminal). */
export function loopStartMessage(runId: string, max: number | null): string {
  const limit = max === null ? 'sin límite de iteraciones' : `máximo ${max} iteraciones`;
  return `[bond-app loop] Arranca el modo loop (${limit}). Usa la skill loop-lead: ejecuta el plan aprobado de docs/plans/ con el equipo, una vuelta de revisión por iteración; registro del loop en ${loopLogPath(runId)}; cierra cada vuelta con bond-app loop next --progress yes|no "<resumen>" y termina con bond-app loop finish.`;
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
const usage = 'uso: bond-app ask "<pregunta>" | bond-app answer <n> "<respuesta>" | bond-app loop next --progress yes|no "<resumen>" | bond-app loop needs-human "<motivo>" | bond-app loop finish --result pass|fail --report <ruta> | bond-app loop status';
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
  if (sub === 'next') {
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
const limit = Date.now() + (cmd === 'ask' ? Number(process.env.BOND_APP_ASK_TIMEOUT_S || 3600) : 120) * 1000;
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
