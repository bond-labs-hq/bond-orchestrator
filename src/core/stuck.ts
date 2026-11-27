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
  /hit your (usage )?limit/i,
  /(5-hour|weekly|daily|monthly) limit reached/i,
  /limit reached\b.*\bresets?\b/i,
  /quota (exceeded|exhausted|reached)/i,
  /exceeded your (current )?quota/i,
  /out of (credits|tokens)/i,
  /insufficient (credits|quota|balance)/i,
  /rate limit exceeded.*(plan|upgrade)/i,
];

/** When the screen says the budget comes back («resets 3pm», «resets at 15:00», «try again in 2h»). */
const RESET_PATTERNS: RegExp[] = [
  /resets?\s+(?:at\s+)?([0-9]{1,2}(?::[0-9]{2})?\s*(?:am|pm)?(?:\s*\([^)]{1,40}\))?)/i,
  /try again (?:in|at)\s+([^.\n]{1,30})/i,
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

/**
 * P4: the moment an exhausted budget comes back, from the screen's words: «2 hours», «30 min»
 * (from now), or a clock time «3pm», «15:00», «3:30pm (Europe/Madrid)» (the next one after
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
  const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i.exec(text);
  if (!clock) return null;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? 0);
  const ampm = clock[3]?.toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const zone = clock[4]?.trim();
  for (let day = 0; day <= 1; day++) {
    let target: Date;
    if (zone) {
      const off = zoneOffsetMs(now, zone);
      if (off === null) return null;
      const wallNow = new Date(now.getTime() + off);
      const guess = Date.UTC(wallNow.getUTCFullYear(), wallNow.getUTCMonth(), wallNow.getUTCDate() + day, hour, minute);
      const off2 = zoneOffsetMs(new Date(guess - off), zone) ?? off;
      target = new Date(guess - off2);
    } else {
      target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, hour, minute);
    }
    if (target.getTime() > now.getTime()) return new Date(target.getTime() + 60_000);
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
    return `${name}: contexto lleno${f.detail ? ` (${f.detail})` : ''}, la compactación no puede liberar sitio. Relánzalo con resumen.`;
  }
  return `${name}: presupuesto agotado${f.detail ? ` (${f.detail})` : ''}. Relánzalo con resumen con otro agente.`;
}
