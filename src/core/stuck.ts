/**
 * Issue #3 P3: telling that a run's agent is stuck, without its help. NAV-4588's gru sat idle
 * for 22 hours with a full context and nobody noticed.
 *
 * - A full context (pi): the tail of its newest session file shows answers cut by length with
 *   next to no output, or the context near the model's window. Compaction no longer helps: the
 *   summary request goes to the same model, which has no room left.
 * - An exhausted budget (any agent): its screen says so (Claude's usage limit, codex's, a
 *   quota…). Its window may accept nothing, so the screen is the only witness. The hooks behind
 *   `bond budget` are not known to work inside the container.
 *
 * Only for an agent that is not working. The verdict becomes the run's waiting reason, and the
 * panel offers «Relanzar con resumen» on it.
 */

export type StuckKind = 'context' | 'budget';

/**
 * Plan 2026-12-18-supervisor-de-la-factoria P3: the marks the waiting reason carries, so the
 * supervisor's wait classification (supervisor-attention.ts) can recognize a stuck finding from
 * the persisted reason alone. The panel parses the same strings (bond-agents/model.js).
 */
export const STUCK_CONTEXT_MARK = 'contexto lleno';
export const STUCK_BUDGET_MARK = 'presupuesto agotado';

export interface StuckFinding {
  kind: StuckKind;
  /** Short facts for the reason: «126K de 131K», «se restablece a las 3pm». */
  detail: string | null;
  /** P4: when an exhausted budget comes back, as the screen says it («3pm (Europe/Madrid)»). */
  resets?: string | null;
}

/** Messages agents print when their plan or quota is used up (lower-cased match). */
const BUDGET_PATTERNS: RegExp[] = [
  /usage limit/i,
  /hit your (?:(?:usage|weekly|daily|monthly|5-hour|session)\s+)?limit/i,
  /(5-hour|weekly|daily|monthly) limit (?:reached|hit)/i,
  /(?:5-hour|weekly|daily|monthly)?\s*limit(?:\s+reached)?\b.*\bresets?\b/i,
  /quota (exceeded|exhausted|reached)/i,
  /exceeded your (current )?quota/i,
  /out of (credits|tokens)/i,
  /insufficient (credits|quota|balance)/i,
  /rate limit exceeded.*(plan|upgrade)/i,
];

const MONTH_NAME = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';
const DATE_PREFIX = `(?:(?:${MONTH_NAME})\\s+\\d{1,2}|\\d{1,2}\\s+(?:${MONTH_NAME}))(?:\\s*,|\\s+at)?\\s+`;

/** When the screen says the budget comes back («resets 3pm», «resets Dec 1, 1pm (Europe/Madrid)», «try again in 2h»). */
const RESET_PATTERNS: RegExp[] = [
  new RegExp(`resets?\\s+(?:at\\s+)?((?:${DATE_PREFIX})?[0-9]{1,2}(?::[0-9]{2})?\\s*(?:am|pm)?(?:\\s*\\([^)]{1,40}\\))?)`, 'i'),
  /(?:try again|resets?)\s+(?:in|at)\s+([^.\n]{1,30})/i,
];

/**
 * pi says on its screen that compaction failed (the summary did not fit the model's output
 * cap, NAV-5109): it goes on with a context it can no longer free, and stops when it is full.
 * Only the bottom of the screen counts, like the budget notice.
 */
export function compactionFailedIn(screen: string): StuckFinding | null {
  const tail = screen.split('\n').slice(-25).join('\n');
  return /Auto-compaction failed|Context overflow recovery failed|Truncated response recovery failed/.test(tail)
    ? { kind: 'context', detail: 'la compactación falló' }
    : null;
}

/** The last lines of an agent's screen tell an exhausted budget, and when it resets. */
export function budgetExhaustedIn(screen: string): StuckFinding | null {
  // The bottom of the screen only: the notice is the agent's last word, and a limit mentioned
  // earlier (in code or docs it read) is not a verdict.
  const tail = screen.split('\n').slice(-25).join('\n');
  if (!BUDGET_PATTERNS.some((re) => re.test(tail))) return null;
  let resets: string | null = null;
  for (const re of RESET_PATTERNS) {
    const m = re.exec(tail);
    if (m) {
      resets = m[1].trim();
      break;
    }
  }
  return { kind: 'budget', detail: resets ? `se restablece a las ${resets}` : null, resets };
}

/** The wall-clock offset (ms) of an IANA zone at an instant, or null for an unknown zone. */
function zoneOffsetMs(at: Date, timeZone: string): number | null {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(at)
        .map((x) => [x.type, x.value])
    );
    const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
    return wall - Math.floor(at.getTime() / 1000) * 1000;
  } catch {
    return null;
  }
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function wallTimeToUtc(year: number, month0: number, day: number, hour: number, minute: number, zone?: string): Date | null {
  if (!zone) {
    const d = new Date(year, month0, day, hour, minute);
    return d.getFullYear() === year && d.getMonth() === month0 && d.getDate() === day ? d : null;
  }
  const off = zoneOffsetMs(new Date(Date.UTC(year, month0, day, hour, minute)), zone);
  if (off === null) return null;
  const guess = Date.UTC(year, month0, day, hour, minute);
  const off2 = zoneOffsetMs(new Date(guess - off), zone) ?? off;
  const target = new Date(guess - off2);
  // Reject invalid calendar dates like Feb 30 that rolled into March.
  const check = new Date(target.getTime() + off2);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month0 || check.getUTCDate() !== day) return null;
  return target;
}

/**
 * P4: the moment an exhausted budget comes back, from the screen's words: «2 hours», «30 min»
 * (from now), or a clock time «3pm», «15:00», «Dec 1, 1pm (Europe/Madrid)» (the next one after
 * `now`, in that zone or the machine's). A minute later, so the limit is surely gone. Null when
 * it cannot be told.
 */
export function resumeTimeFrom(resets: string | null | undefined, now: Date = new Date()): Date | null {
  const text = String(resets ?? '').trim();
  if (!text) return null;
  const rel = /^(?:in\s+)?(\d{1,3})\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i.exec(text);
  if (rel) {
    const n = Number(rel[1]);
    const ms = /^h/i.test(rel[2]) ? n * 3_600_000 : n * 60_000;
    return new Date(now.getTime() + ms + 60_000);
  }
  const dated = new RegExp(
    `^(?:(${MONTH_NAME})\\s+(\\d{1,2})|(\\d{1,2})\\s+(${MONTH_NAME}))(?:\\s*,|\\s+at)?\\s+(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?(?:\\s*\\(([^)]+)\\))?`,
    'i'
  ).exec(text);
  const clock = dated ? null : /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!dated && !clock) return null;

  let hour = Number(dated ? dated[5] : clock![1]);
  const minute = Number((dated ? dated[6] : clock![2]) ?? 0);
  const ampm = (dated ? dated[7] : clock![3])?.toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const zone = (dated ? dated[8] : clock![4])?.trim();

  if (dated) {
    const monthName = (dated[1] || dated[4]).toLowerCase();
    const month0 = MONTHS[monthName];
    const day = Number(dated[2] || dated[3]);
    if (month0 === undefined || day < 1 || day > 31) return null;
    const off = zone ? zoneOffsetMs(now, zone) : 0;
    if (off === null) return null;
    const refYear = zone ? new Date(now.getTime() + off).getUTCFullYear() : now.getFullYear();
    for (const year of [refYear, refYear + 1]) {
      const target = wallTimeToUtc(year, month0, day, hour, minute, zone);
      if (target && target.getTime() > now.getTime()) return new Date(target.getTime() + 60_000);
    }
    return null;
  }

  for (let day = 0; day <= 1; day++) {
    let target: Date | null;
    if (zone) {
      const off = zoneOffsetMs(now, zone);
      if (off === null) return null;
      const wallNow = new Date(now.getTime() + off);
      const base = new Date(Date.UTC(wallNow.getUTCFullYear(), wallNow.getUTCMonth(), wallNow.getUTCDate() + day));
      target = wallTimeToUtc(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, zone);
    } else {
      const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day);
      target = wallTimeToUtc(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute);
    }
    if (target && target.getTime() > now.getTime()) return new Date(target.getTime() + 60_000);
  }
  return null;
}

/** What the session-tail script reports about a pi session. */
export interface PiSessionTail {
  /** Tokens in context at the last answer (input + cache), and the model's window. */
  lastContext: number | null;
  contextWindow: number | null;
  /** The last assistant answers, newest last: why they stopped and how much they wrote. */
  stops: Array<{ reason: string; output: number }>;
}

/**
 * Runs in the container as runner: `node -e <script> <cwd>`. It reads the newest session of
 * `cwd` and pi's models.json, and prints a PiSessionTail as JSON (or `{}`).
 */
export const PI_SESSION_TAIL_SCRIPT = `
const fs = require('fs'), p = require('path');
const home = process.env.HOME || '/home/runner';
const cwd = process.argv[1] || '';
const dir = p.join(home, '.pi/agent/sessions', '--' + cwd.replace(/^\\//, '').replace(/\\//g, '-') + '--');
let file;
try {
  file = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).map((x) => p.join(dir, x))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
} catch {}
if (!file) { process.stdout.write('{}'); process.exit(0); }
const st = fs.statSync(file);
const fd = fs.openSync(file, 'r');
const size = Math.min(st.size, 400000);
const buf = Buffer.alloc(size);
fs.readSync(fd, buf, 0, size, st.size - size);
const lines = buf.toString('utf8').split('\\n');
const stops = [];
let lastContext = null, provider = null, model = null;
for (const l of lines) {
  let e; try { e = JSON.parse(l); } catch { continue; }
  const m = e && e.type === 'message' && e.message;
  if (!m || m.role !== 'assistant') continue;
  const u = m.usage || {};
  lastContext = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  stops.push({ reason: String(m.stopReason || ''), output: Number(u.output || 0) });
  if (m.provider) provider = m.provider;
  if (m.model) model = m.model;
}
let contextWindow = null;
try {
  const models = JSON.parse(fs.readFileSync(p.join(home, '.pi/agent/models.json'), 'utf8'));
  const found = (((models.providers || {})[provider] || {}).models || []).find((x) => x.id === model);
  if (found && typeof found.contextWindow === 'number') contextWindow = found.contextWindow;
} catch {}
process.stdout.write(JSON.stringify({ lastContext, contextWindow, stops: stops.slice(-4) }));
`;

const k = (n: number) => `${Math.round(n / 1000)}K`;

/**
 * A pi session is stuck on its context when two of its last three answers were cut by length
 * with next to nothing written (NAV-4588: 667 tokens, then 1), or when the context is at 90 %
 * of the window or more.
 */
export function piContextStuck(tail: Partial<PiSessionTail> | null): StuckFinding | null {
  if (!tail) return null;
  const last = (tail.stops ?? []).slice(-3);
  const cut = last.filter((s) => s.reason === 'length' && s.output <= 1000).length;
  const ratio = tail.lastContext && tail.contextWindow ? tail.lastContext / tail.contextWindow : 0;
  if (cut < 2 && ratio < 0.9) return null;
  const detail = tail.lastContext && tail.contextWindow ? `${k(tail.lastContext)} de ${k(tail.contextWindow)}` : null;
  return { kind: 'context', detail };
}

/** The run's waiting reason for a stuck agent: «<name>: contexto lleno (…)…», parseable by the panel. */
export function stuckReason(name: string, f: StuckFinding): string {
  if (f.kind === 'context') {
    return `${name}: ${STUCK_CONTEXT_MARK}${f.detail ? ` (${f.detail})` : ''}, la compactación no puede liberar sitio. Relánzalo con resumen.`;
  }
  return `${name}: ${STUCK_BUDGET_MARK}${f.detail ? ` (${f.detail})` : ''}. Relánzalo con resumen con otro agente.`;
}
