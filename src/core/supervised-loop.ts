import crypto from 'node:crypto';
import path from 'node:path';
import type { RunPlace } from './run-place.ts';
import { nextPhase, parsePhases, teamSettings, type LoopTeam, type Phase, type Supervised } from './loop-plan.ts';
import { isValidAgent, type LoopConfig, type Run, type Ticket } from '../types.ts';
import { PLAN_PATH_RE } from './loop.ts';

export interface LoopOptions {
  mode?: unknown;
  team?: unknown;
  verify?: unknown;
  auto_integrate?: unknown;
  publish?: unknown;
  plan?: unknown;
  instructions?: unknown;
  max_iterations?: unknown;
}

interface Workspace {
  root: string;
  scratch: string;
  place: RunPlace;
  ticket: Ticket;
  run: Run;
}

async function command(place: RunPlace, args: string[], timeout = 60_000): Promise<string> {
  const r = await place.exec(args, 'runner', timeout);
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || 'Error de ejecución').trim().slice(-500));
  return r.stdout.trimEnd();
}

async function readPlan(ws: Workspace, file: string) {
  if (!PLAN_PATH_RE.test(file)) throw new Error('Ruta de plan no válida');
  return command(ws.place, ['sh', '-ec', [
    'cd "$1"', 'test ! -L "${2%%/*}" && test ! -L "${2%/*}" && test ! -L "$2" && test -f "$2" || exit 1',
    'test "$(wc -c < "$2")" -le 524288', 'cat "$2"',
  ].join('\n'), 'plan', ws.root, file]);
}

const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const git = (ws: Workspace, cwd: string, ...args: string[]) => command(ws.place, ['git', '-C', cwd, ...args]);
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function repo(ws: Workspace, phase: Phase): string {
  const repos = ws.run.hub_analysis?.repos ?? [];
  if (!repos.length) return ws.root;
  const item = repos.find(r => r.name.toLowerCase() === phase.owner?.toLowerCase());
  if (item) {
    const dir = path.posix.resolve(ws.root, item.path);
    if (!dir.startsWith(ws.root + '/')) throw new Error('Ruta de repositorio inválida');
    return dir;
  }
  if (!phase.owner && repos.length === 1 && !ws.ticket.hub_url) return path.posix.join(ws.root, repos[0].path);
  if (ws.ticket.hub_url && (!phase.owner || phase.owner === 'hub' || phase.owner === ws.run.hub_analysis?.hub)) return ws.root;
  throw new Error('Indica un repositorio del hub en “Owning repository” para ' + phase.id);
}

export async function supervisedPlan(ws: Workspace, file: string, opts: LoopOptions, defaults: LoopTeam): Promise<Supervised> {
  const { ticket, run } = ws;
  const team = teamSettings(opts.team ?? {}, defaults);
  if (opts.team && Object.hasOwn(opts.team, 'lead')) throw new Error('Gru se elige al crear el ticket');
  const lead = run.agent_override || ticket.agent;
  if (!isValidAgent(lead)) throw new Error('Invalid ticket agent');
  team.lead = { agent: lead, model: run.agent_override ? run.model_override ?? null : ticket.model ?? null };
  for (const name of ['developer', 'reviewer'] as const) {
    if (!team[name].agent) team[name] = { ...team.lead };
  }
  for (const flag of ['auto_integrate', 'publish'] as const) {
    if (opts[flag] !== undefined && typeof opts[flag] !== 'boolean') throw new Error('Invalid ' + flag);
  }
  if (ticket.host_path && opts.publish) throw new Error('La carpeta local requiere entrega manual');
  if (opts.verify !== undefined && (typeof opts.verify !== 'string' || opts.verify.length > 1000 || opts.verify.includes('\0'))) throw new Error('Invalid verification command');
  const source = file ? await readPlan(ws, file) : '';
  const phases: Phase[] = file ? parsePhases(source) : [
    { id: 'P1', title: ticket.title, dependencies: [], round: 0, status: 'pending', evidence: [] },
  ];
  const current = nextPhase(phases);
  if (current < 0) throw new Error('El plan ya está integrado. Selecciona otro plan o la historia.');
  const branch = ticket.target_branch;
  if (!branch || /^(main|master|develop|release(?:\/.*)?)$/i.test(branch) || branch === ticket.base_branch) throw new Error('Elige una rama de trabajo del ticket');
  for (const dir of new Set(phases.filter(p => p.status === 'pending').map(p => repo(ws, p)))) {
    try {
      await git(ws, dir, 'rev-parse', '--verify', 'HEAD');
      await git(ws, dir, 'check-ref-format', '--branch', branch);
      if (ticket.host_path && (await git(ws, dir, 'worktree', 'list', '--porcelain')).split('\n').includes('branch refs/heads/' + branch)) throw new Error();
    } catch {
      throw new Error('El loop supervisado necesita un repositorio Git con commits y una rama de ticket independiente. También puedes usar el modo libre.');
    }
  }
  return {
    id: crypto.randomBytes(6).toString('hex'), phases, current, team, branch, verify: String(opts.verify ?? '').trim(),
    auto_integrate: opts.auto_integrate !== false, publish: opts.publish === true,
    planHash: file ? digest(source) : undefined,
  };
}

export interface LoopDriver extends Workspace {
  cfg: LoopConfig;
  active(): boolean;
  save(): void;
  log(line: string): Promise<void>;
  start(name: string, role: 'developer' | 'reviewer', cwd: string, prompt: string): Promise<string>;
  send(address: string, text: string): Promise<void>;
  live(address: string, name: string): Promise<boolean>;
  close(address: string, name: string): Promise<void>;
  pause(reason: string): Promise<void>;
  complete(): Promise<void>;
}

function guard(d: LoopDriver) {
  if (!d.active()) throw new Error('El loop se ha pausado o detenido');
}

async function head(d: LoopDriver, dir: string) {
  return git(d, dir, 'rev-parse', '--verify', 'HEAD');
}

async function clean(d: LoopDriver, dir: string) {
  if (await git(d, dir, 'status', '--porcelain', '--untracked-files=normal')) throw new Error('Hay cambios sin confirmar en ' + dir);
}

async function target(d: LoopDriver, dir: string) {
  const ref = 'refs/heads/' + d.cfg.supervised!.branch;
  const result = await d.place.exec(['git', '-C', dir, 'show-ref', '--verify', '--hash', ref], 'runner');
  return result.exitCode === 0 ? result.stdout.trim() : '';
}

async function checkPlan(d: LoopDriver) {
  if (d.cfg.plan && digest(await readPlan(d, d.cfg.plan)) !== d.cfg.supervised!.planHash) {
    throw new Error('El plan ha cambiado. Revisa su contenido antes de iniciar otro loop.');
  }
}

// Release only worktrees from this phase at the expected commit. A dirty tree
// stays available for inspection. Never force removal, prune or delete a branch.
function retire(d: LoopDriver, p: Phase, all: boolean) {
  const phase = { ...p };
  const dirs = [[phase.review, phase.sha]];
  const agents = [[phase.reviewer, phase.reviewName]];
  if (all) {
    dirs.push([phase.development, phase.sha], [phase.integration, phase.merge]);
    agents.push([phase.developer, phase.devName]);
  }
  const done = async () => {
    for (const [address, name] of agents) {
      if (address && name) await d.close(address, name);
    }
    const root = path.posix.join(d.scratch, d.cfg.supervised!.id) + '/';
    for (const [dir, sha] of dirs) {
      if (!dir || !sha || !path.posix.resolve(dir).startsWith(root)) continue;
      if (await head(d, dir) !== sha) continue;
      await clean(d, dir);
      await git(d, repo(d, phase), 'worktree', 'remove', dir);
    }
  };
  // The reporting terminal polls the FIFO response once per second.
  setTimeout(() => { void done().catch(() => {}); }, 2500).unref();
}

// An isolated merge lets verification fail without advancing the ticket ref. The source
// checkout of a host folder is never switched, reset, staged or cleaned.
async function integrate(d: LoopDriver, p: Phase) {
  const s = d.cfg.supervised!;
  const dir = repo(d, p);
  const sha = p.sha!;
  if (await head(d, p.development!) !== sha || await head(d, p.review!) !== sha) throw new Error('El commit aprobado ha cambiado');
  await clean(d, p.review!);
  await clean(d, p.development!);
  await checkPlan(d);
  guard(d);
  p.status = 'verifying';
  d.save();
  if (!p.integration) {
    const candidate = path.posix.join(d.scratch, s.id, p.id + '-merge');
    await git(d, dir, 'worktree', 'add', '--detach', candidate, p.base!);
    p.integration = candidate;
    d.save();
  }
  const cwd = p.integration;
  if (!p.merge) {
    await git(d, cwd, 'merge', '--no-ff', '-m', 'Integrate ' + p.id + ' (' + s.id + ')', sha);
    p.merge = await head(d, cwd);
    d.save();
  }
  const merge = p.merge;
  if (await head(d, cwd) !== merge || await git(d, cwd, 'rev-parse', 'HEAD^2') !== sha ||
      await git(d, cwd, 'rev-parse', 'HEAD^1') !== p.base) throw new Error('Integración distinta al commit revisado');
  await git(d, cwd, 'diff', '--check', p.base!, merge);
  const checks = [...d.ticket.verify_commands, ...(s.verify ? [s.verify] : [])];
  for (const cmd of checks) {
    guard(d);
    // Only commands that the person configured on this ticket/run. Markdown and
    // worker replies are data and are never evaluated as shell commands.
    const result = await d.place.exec(['sh', '-c', 'cd "$1" && exec sh -ec "$2"', 'verify', cwd, cmd], 'runner', 300_000);
    if (result.exitCode !== 0) throw new Error('Verificación fallida (exit ' + result.exitCode + ')');
  }
  await clean(d, cwd);
  await clean(d, p.development!);
  await clean(d, p.review!);
  if (await head(d, cwd) !== merge || await head(d, p.development!) !== sha || await head(d, p.review!) !== sha) throw new Error('SHA obsoleto tras verificar');
  await checkPlan(d);
  const ref = 'refs/heads/' + s.branch;
  const old = await target(d, dir);
  if (old !== merge) {
    if (old !== p.target) throw new Error('La rama de destino ha avanzado. Se requiere otra revisión.');
    const current = await git(d, dir, 'branch', '--show-current');
    if (current === s.branch && !d.ticket.host_path) {
      // The managed clone is on the ticket branch. Its log is intentionally untracked.
      if (await git(d, dir, 'status', '--porcelain', '--untracked-files=no')) throw new Error('Hay cambios pendientes en la rama del ticket');
      guard(d);
      await git(d, dir, 'merge', '--ff-only', merge);
    } else {
      const trees = await git(d, dir, 'worktree', 'list', '--porcelain');
      if (trees.split('\n').includes('branch ' + ref)) throw new Error('La rama de destino está en uso en otro worktree');
      guard(d);
      await git(d, dir, 'update-ref', ref, merge, old || '0'.repeat(merge.length));
    }
  }
  if (await target(d, dir) !== merge) throw new Error('No se pudo confirmar la integración');
  p.evidence.push('git diff --check ✓ · ' + checks.length + ' checks ✓ · ' + merge);
  p.status = 'integrated';
  d.save();
  await d.log(p.id + ' ✓ ' + sha + ' → ' + s.branch + ' · ' + merge + ' · checks: ' + checks.length);
}

/** Idempotent continuation from a persisted checkpoint. A paused gate is advanced
 * only by a human request, never by a worker or a watchdog. */
export async function advance(d: LoopDriver, resume = false): Promise<void> {
  const state = d.cfg.supervised!;
  const phase = state.phases[state.current];
  try {
    await continuePhase(d, resume);
  } finally {
    if (phase.status === 'integrated' && phase.merge) retire(d, phase, true);
  }
}

async function continuePhase(d: LoopDriver, resume: boolean): Promise<void> {
  const s = d.cfg.supervised!;
  guard(d);
  let p = s.phases[s.current];
  if (p.status === 'approved' || p.status === 'verifying') {
    if (!s.auto_integrate && !resume) return d.pause('Integrar ' + p.id + ' · ' + p.sha!.slice(0, 10));
    await integrate(d, p);
  }
  if (p.status === 'integrated') {
    const next = nextPhase(s.phases);
    if (next === -1) {
      if (s.phases.some(p => p.status !== 'integrated')) throw new Error('Quedan dependencias pendientes');
      guard(d);
      s.acceptance = 'pending';
      d.save();
      return d.complete();
    }
    s.current = next;
    p = s.phases[next];
    d.save();
  }
  await checkPlan(d);
  const dir = repo(d, p);
  const work = path.posix.join(d.scratch, s.id);
  if (p.human) {
    if (!resume || s.manual !== p.id) {
      s.manual = p.id;
      return d.pause('Verificación humana de ' + p.id + ' · ' + p.title);
    }
    delete s.manual;
    p.status = 'integrated';
    p.evidence.push('Confirmación humana');
    d.save();
    return advance(d);
  }
  if (p.status === 'pending') {
    p.target = await target(d, dir);
    p.base = p.target || await head(d, dir);
    const dev = path.posix.join(work, p.id + '-dev');
    guard(d);
    await git(d, dir, 'worktree', 'add', '-b', 'bond-loop/' + s.id + '/' + p.id, dev, p.base);
    p.development = dev;
    p.status = 'developing';
    d.save();
  }
  const dev = p.status === 'developing';
  const address = dev ? p.developer : p.reviewer;
  const name = dev ? p.devName : p.reviewName;
  if (address && name && await d.live(address, name)) {
    if (resume) await d.send(address, dev && p.round
      ? 'Loop reanudado. Corrige, verifica, haz un nuevo commit y vuelve a usar bond-app loop submit. ' + p.evidence.at(-1)?.replace(/\s+/g, ' ')
      : 'Loop reanudado. Continúa la tarea y reenvía tu informe si seguía pendiente.');
    return;
  }
  if (!dev && !p.review) {
    const review = path.posix.join(work, p.id + '-rev' + p.round);
    guard(d);
    await git(d, dir, 'worktree', 'add', '--detach', review, p.sha!);
    p.review = review;
    d.save();
  }
  const role = dev ? 'developer' : 'reviewer';
  const identity = (dev ? 'dev-' : 'rev-') + s.id.slice(0, 6) + '-' + p.id.toLowerCase() + '-' + (dev ? 1 : p.round);
  const task = d.cfg.plan ? 'Lee ' + path.posix.join(d.root, d.cfg.plan) + ' (solo lectura).' :
    [d.ticket.title, d.ticket.story, d.ticket.description, d.ticket.prompt].filter(Boolean).join(' ');
  const prompt = [
    'Loop supervisado. ' + p.id + ' · ' + p.title + '. ' + task,
    'Solo esta fase en tu worktree. No edites el plan ni el registro del loop. No publiques, no integres, no aceptes decisiones. Pregunta a Gru con bond-app ask "<pregunta>".',
    'Instrucciones: ' + d.cfg.instructions, ...d.cfg.messages.map(m => m.text),
    dev ? 'Desarrolla y verifica. Haz commit en tu rama. Informa con bond-app loop submit "$(git rev-parse HEAD)" "<pruebas y resultados>".'
      : 'Revisa sin editar el diff ' + p.base + '..' + p.sha + ' y ejecuta las pruebas. Informa con bond-app loop review approve ' + p.sha + ' "<evidencias>" o bond-app loop review changes ' + p.sha + ' "<hallazgos numerados>".',
    dev && p.round ? 'Hallazgos de la revisión: ' + p.evidence.at(-1) : '',
  ].join(' ').replace(/\s+/g, ' ');
  guard(d);
  const terminal = await d.start(identity, role, dev ? p.development! : p.review!, prompt);
  if (dev) { p.developer = terminal; p.devName = identity; }
  else { p.reviewer = terminal; p.reviewName = identity; }
  d.save();
  await d.log(p.id + ' · ' + identity + ' · ' + terminal + ' · ' + (dev ? p.base : p.sha));
}

export async function workerReport(d: LoopDriver, req: Record<string, unknown>) {
  const s = d.cfg.supervised!;
  const p = s.phases[s.current];
  const dev = p.status === 'developing';
  const address = dev ? p.developer : p.reviewer;
  const name = dev ? p.devName : p.reviewName;
  const agent = dev ? s.team.developer.agent : s.team.reviewer.agent;
  if ((!dev && p.status !== 'reviewing') || !name || !address || req.agent !== agent + '/' + name ||
      !req.terminal || address.split('/').pop() !== req.terminal || !await d.live(address, name)) {
    throw new Error('Solo el agente asignado a esta fase puede informar');
  }
  const report = typeof req.report === 'string' ? req.report.trim().slice(0, 1500) : '';
  if (!report || (dev ? req.verdict !== 'submit' : !['approve', 'changes'].includes(String(req.verdict)))) throw new Error('Informe o veredicto no válido');
  const sha = String(req.sha);
  const actual = await head(d, p.development!);
  if (!dev && actual !== p.sha) {
    p.status = 'developing';
    p.evidence.push('El desarrollo cambió durante la revisión. Vuelve a verificar y envía el commit actual.');
    d.save();
    retire(d, p, false);
    await d.pause(p.id + ' · ' + p.evidence.at(-1));
    throw new Error(p.evidence.at(-1));
  }
  if (!shaPattern.test(sha) || actual !== sha || (dev && (p.base === sha || p.sha === sha))) {
    throw new Error('El SHA debe corresponder al nuevo commit de desarrollo');
  }
  await clean(d, p.development!);
  if (d.cfg.plan && repo(d, p) === d.root) {
    await git(d, p.development!, 'diff', '--quiet', p.base!, sha, '--', d.cfg.plan)
      .catch(() => { throw new Error('El plan de este loop es de solo lectura'); });
  }
  await git(d, p.development!, 'merge-base', '--is-ancestor', p.base!, sha);
  if (!dev) {
    if (p.sha !== sha || await head(d, p.review!) !== sha) throw new Error('La revisión no coincide con el commit actual');
    await clean(d, p.review!);
  }
  guard(d);
  p.evidence.push([name, sha, req.verdict, report].join(' · '));
  if (dev) {
    p.sha = sha;
    p.round++;
    p.status = 'reviewing';
    delete p.reviewer;
    delete p.reviewName;
    delete p.review;
  } else {
    p.status = req.verdict === 'approve' ? 'approved' : 'developing';
  }
  d.save();
  await d.log(p.id + ' · ' + p.evidence.at(-1));
  if (p.status === 'developing') {
    retire(d, p, false);
    if (p.round >= s.team.max_reviews) return d.pause(p.id + ' · Límite de revisiones. Reanudar autoriza otra ronda.');
    if (!await d.live(p.developer!, p.devName!)) return advance(d);
    return d.send(p.developer!, 'Corrige en ' + p.id + ', verifica, haz un nuevo commit y vuelve a usar bond-app loop submit. Hallazgos: ' + report.replace(/\s+/g, ' '));
  }
  await advance(d);
}
