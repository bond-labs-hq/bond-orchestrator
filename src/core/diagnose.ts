/**
 * `bond-orchestrator diagnose`: everything needed to understand why the orchestrator misbehaves on a machine,
 * in one zip, without secrets. Works with the orchestrator down (it reads files and runs the
 * same checks as doctor). `--issue` opens a GitHub issue with the summary (gh) and leaves the
 * zip for the person to attach: GitHub's API cannot attach files to an issue.
 *
 * Everything that goes in passes through redactSecrets: the API token, the stored credentials
 * (the values the DB keeps) and the usual token shapes become `***`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './handoff.ts';

const execFileAsync = promisify(execFile);

export const ISSUE_REPO = 'bond-labs-hq/bond-orchestrator';
/** How much of each log goes in (its end). */
export const LOG_TAIL_BYTES = 1024 * 1024;

// --- zip (store + deflate, no dependency) ------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of text files (deflated), readable by any unzip. */
export function zipFiles(files: Array<{ name: string; content: string | Buffer }>, date = new Date()): Buffer {
  const dosTime = ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xffff;
  const dosDate = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// --- what goes in ------------------------------------------------------------------------

/** The end of a file (logs grow): at most `max` bytes, from a line start. */
export function tailFile(file: string, max = LOG_TAIL_BYTES): string | null {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(size, max);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let text = buf.toString('utf8');
      if (size > max) text = `[… ${size - max} bytes anteriores omitidos]\n${text.slice(text.indexOf('\n') + 1)}`;
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Every value worth hiding that bond-app keeps: the API token and the stored credentials. */
export function knownSecrets(dataDir: string): string[] {
  const out: string[] = [];
  try {
    out.push(fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim());
  } catch {}
  const db = path.join(dataDir, 'bond-app.sqlite');
  if (!fs.existsSync(db)) return out;
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      // Every string inside, also inside JSON kept as a string (az's MSAL cache in the Azure login).
      const strings = (v: unknown, acc: string[], depth = 0) => {
        if (depth > 6) return;
        if (typeof v === 'string') {
          acc.push(v);
          if (/^\s*[[{]/.test(v)) {
            try {
              strings(JSON.parse(v), acc, depth + 1);
            } catch {}
          }
        } else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, acc, depth + 1);
      };
      for (const table of ['agent_credentials', 'github_credential', 'azure_devops_credential', 'jira_credential']) {
        let rows: Array<Record<string, unknown>> = [];
        try {
          rows = conn.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
        } catch {
          continue;
        }
        for (const row of rows) {
          for (const [k, v] of Object.entries(row)) {
            if (typeof v !== 'string' || ['agent', 'provider', 'updated_at', 'created_at', 'login', 'site', 'email', 'org_url'].includes(k)) continue;
            strings(v, out);
          }
        }
      }
    } finally {
      conn.close();
    }
  } catch {}
  // Only what looks like a secret (long, no spaces): not every word of a JSON config.
  return [...new Set(out.map((s) => s.trim()).filter((s) => s.length >= 12 && !/\s/.test(s) && !/^https?:\/\//.test(s)))];
}

async function cmd(bin: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 15_000, shell: process.platform === 'win32' });
    return `${stdout}${stderr}`.trim();
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return `(falló: ${(e.stderr || e.stdout || e.message || String(err)).trim().slice(0, 500)})`;
  }
}

/** The last runs, without titles or stories (they may be private): state and why. */
export function runsSummary(dataDir: string): string {
  const db = path.join(dataDir, 'bond-app.sqlite');
  if (!fs.existsSync(db)) return 'sin base de datos';
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      const runs = conn.prepare(
        `SELECT r.id, r.state, r.failure_reason, r.loop_state, r.created_at, r.updated_at, t.agent, t.hub_url IS NOT NULL AS hub
         FROM runs r LEFT JOIN tickets t ON t.id = r.ticket_id ORDER BY r.created_at DESC LIMIT 20`
      ).all();
      const events = conn.prepare(
        `SELECT run_id, type, created_at, substr(payload, 1, 400) AS payload FROM events ORDER BY rowid DESC LIMIT 200`
      ).all();
      return JSON.stringify({ runs, events }, null, 2);
    } finally {
      conn.close();
    }
  } catch (err) {
    return `no se pudo leer: ${(err as Error).message}`;
  }
}

export interface DiagnoseOptions {
  dataDir: string;
  /** Bond's home (~/.config/bond-app or $HERDR_APP_HOME). */
  appHome: string;
  /** doctor's report as JSON (the caller runs it: it needs the same options as doctor). */
  doctorJson: string;
  /** The service's status and its unit/plist path. */
  service?: { status: string; unitPath: string | null };
  version: string;
}

export interface Diagnosis {
  zip: Buffer;
  files: string[];
  /** The text for the issue: versions, doctor's failures and the end of the orchestrator log. */
  summary: string;
}

/**
 * The last runs and the events of the newest one, for the issue's text (issue #9: the text
 * said nothing about the run that failed, and the zip attached was an older one).
 */
export function runsTail(dataDir: string): string[] {
  let doc: { runs?: Array<Record<string, unknown>>; events?: Array<Record<string, unknown>> };
  try {
    doc = JSON.parse(runsSummary(dataDir));
  } catch {
    return [];
  }
  const runs = (doc.runs ?? []).slice(0, 5);
  if (!runs.length) return [];
  const newest = String(runs[0].id);
  const events = (doc.events ?? []).filter((e) => e.run_id === newest).slice(0, 25).reverse();
  return [
    '## Últimos runs',
    '',
    ...runs.map((r) => `- \`${r.id}\` · ${r.state}${r.failure_reason ? ` · ${String(r.failure_reason).slice(0, 200)}` : ''} · ${r.agent ?? '?'}${r.hub ? ' · hub' : ''} · ${String(r.created_at ?? '').slice(0, 16)}`),
    '',
    `### Eventos de ${newest}`,
    '',
    '```',
    ...events.map((e) => `${String(e.created_at ?? '').slice(11, 19)} ${e.type} ${String(e.payload ?? '').slice(0, 260)}`),
    '```',
    '',
  ];
}

/**
 * The end of each agent login's trace, for the issue's text: a login that fails is told by its
 * last attempt (start, URL, error and the end of the screen), and the zip may not get attached.
 */
export function loginTails(dataDir: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dataDir).filter((n) => /^login-[a-z]+\.log$/.test(n)).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const text = tailFile(path.join(dataDir, n), 16 * 1024) ?? '';
    // The last attempt: from its «start» line on.
    const lines = text.split('\n');
    let from = 0;
    lines.forEach((l, i) => { if (/^\S+ [a-z]+ start/.test(l)) from = i; });
    out.push(`## Login: ${n.replace(/^login-|\.log$/g, '')} (último intento)`, '', '```', lines.slice(from).join('\n').trim().split('\n').slice(-70).join('\n'), '```', '');
  }
  return out;
}

export async function collectDiagnosis(o: DiagnoseOptions): Promise<Diagnosis> {
  const secrets = knownSecrets(o.dataDir);
  const clean = (s: string) => redactSecrets(s, secrets);
  const files: Array<{ name: string; content: string }> = [];
  const add = (name: string, content: string | null) => {
    if (content !== null && content !== undefined) files.push({ name, content: clean(content) });
  };

  const info = [
    `bond-orchestrator ${o.version}`,
    `fecha ${new Date().toISOString()}`,
    `sistema ${os.platform()} ${os.release()} ${os.arch()} (${os.type()})`,
    `node ${process.version}`,
    `bond ${await cmd('bond', ['--version'])}`,
    `hc ${await cmd('hc', ['--version'])}`,
    `Bond: ${await cmd('bond-app', ['--version'])}`,
    `tmux ${await cmd('tmux', ['-V'])}`,
    '',
    '## docker version',
    await cmd('docker', ['version']),
    '',
    '## docker context ls',
    await cmd('docker', ['context', 'ls']),
    '',
    '## Entorno',
    `PATH=${process.env.PATH ?? ''}`,
    ...Object.entries(process.env)
      .filter(([k]) => /^(BOND_APP_|RUNNER_IMAGE$|DOCKER_HOST$|DOCKER_CONTEXT$|HERDR_APP_HOME$|XDG_)/.test(k) && !/TOKEN|SECRET|PASS|KEY/i.test(k))
      .map(([k, v]) => `${k}=${v}`),
  ].join('\n');
  add('info.txt', info);
  add('doctor.json', o.doctorJson);
  add('orchestrator.log', tailFile(path.join(o.dataDir, 'orchestrator.log')));
  add('app.log', tailFile(path.join(o.dataDir, 'app.log')));
  // Bond writes no log of its own: these are where a person may have redirected its output.
  for (const f of ['/tmp/bond-app.log', path.join(o.appHome, 'bond-app.log')]) add(`bond-app/${path.basename(f)}`, tailFile(f, 512 * 1024));
  if (o.service) {
    add('service/status.txt', o.service.status);
    if (o.service.unitPath) add(`service/${path.basename(o.service.unitPath)}`, tailFile(o.service.unitPath, 64 * 1024));
  }
  add('runs.json', runsSummary(o.dataDir));
  // The agents' logins (Ajustes): each attempt, and the end of the screen when one failed.
  try {
    for (const f of fs.readdirSync(o.dataDir).filter((n) => /^login-[a-z]+\.log$/.test(n))) add(`logins/${f}`, tailFile(path.join(o.dataDir, f), 256 * 1024));
  } catch {}
  const installed = path.join(o.appHome, 'installed.json');
  add('bond-app/installed.json', tailFile(installed, 64 * 1024));

  let failing: string[] = [];
  try {
    const d = JSON.parse(o.doctorJson) as { checks?: Array<{ status: string; name: string; detail: string; fix?: string }> };
    failing = (d.checks ?? []).filter((c) => c.status !== 'ok').map((c) => `- ${c.status === 'fail' ? '✗' : '!'} **${c.name}**: ${c.detail}${c.fix ? ` (arreglo: ${c.fix})` : ''}`);
  } catch {}
  const logTail = (tailFile(path.join(o.dataDir, 'orchestrator.log'), 8 * 1024) ?? 'sin log').split('\n').slice(-40).join('\n');
  const summary = clean([
    '## Entorno',
    '',
    '```',
    info.split('\n## Entorno')[0].trim(),
    '```',
    '',
    '## bond-orchestrator doctor',
    '',
    failing.length ? failing.join('\n') : 'Todo en orden.',
    '',
    ...runsTail(o.dataDir),
    ...loginTails(o.dataDir),
    '## Final del log del orquestador',
    '',
    '```',
    logTail,
    '```',
    '',
    'El zip con los logs completos (sin secretos) va adjunto.',
  ].join('\n'));
  return { zip: zipFiles(files), files: files.map((f) => f.name), summary };
}
