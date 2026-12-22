/** Dockerless loops use the ticket directory for plans and reports. Everything executable
 * belongs to the individual run, including the shell hook used by already-open agents. */
import fs from 'node:fs';
import path from 'node:path';
import { loopLogPath, PLAN_PATH_RE, sortPlans } from './loop.ts';
import { writeHostFile, type HostRunLayout } from './run-place.ts';

// Never follow a checkout's docs/ symlinks to read another project or append to a host file.
function docsDir(root: string, name: string, create: boolean, prefix = 'docs'): string | null {
  let dir = root;
  for (const part of [prefix, name]) {
    dir = path.join(dir, part);
    if (create && !fs.existsSync(dir)) fs.mkdirSync(dir);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  }
  return dir;
}

export function hostLoopPlans(root: string): string[] {
  const files = ['docs', 'project-docs'].flatMap(prefix => {
    const dir = docsDir(root, 'plans', false, prefix);
    if (!dir) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => prefix + '/plans/' + entry.name)
      .filter(file => !file.includes('\n') && PLAN_PATH_RE.test(file));
  });
  return sortPlans(files.join('\n'));
}

export function appendHostLoopLog(root: string, runId: string, block: string): void {
  if (!docsDir(root, 'loops', true)) throw new Error('Loop logs require a local docs/loops directory');
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fs.constants;
  const fd = fs.openSync(path.join(root, loopLogPath(runId)), O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid loop log');
    fs.writeFileSync(fd, (stat.size ? '\n' : '# Registro del loop ' + runId + '\n\n') + block);
  } finally {
    fs.closeSync(fd);
  }
}

export const hostLoopEnv = (layout: HostRunLayout) => path.join(layout.bond, 'loop.env');

export function hostLoopCommand(layout: HostRunLayout, runId: string, identity: string, argv: string[]): string[] {
  // hc launches from the core's environment. Supply the run scope explicitly, including
  // on relaunch and for delegates in a shared local session.
  const launcher = path.join(layout.bin, 'loop-agent');
  writeHostFile(path.join(layout.bond, 'loop-lead.md'), HOST_LOOP_LEAD);
  writeHostFile(path.join(layout.bond, 'loop-member.md'), HOST_LOOP_MEMBER);
  writeHostFile(launcher, [
    '#!/bin/sh',
    'export BOND_AGENT="$1" BOND_APP_RUN_ID="$2"',
    'shift 2',
    'bin=${0%/*}',
    'export BOND_APP_RUN_DIR="${bin%/*}/run"',
    'if [ -n "${BASH_ENV:-}" ] && [ "$BASH_ENV" != "${bin%/*}/agent-env.sh" ]; then export BOND_PREVIOUS_BASH_ENV="$BASH_ENV"; fi',
    'export BASH_ENV="${bin%/*}/agent-env.sh"',
    'export BOND_APP=1 BOND_TEAM_ENGINE=hc BOND_TEAM_NO_TABLE=1 BOND_APP_LOOP_LAUNCHER="$0"',
    'export PATH="$bin:$PATH"',
    'exec "$@"',
    '',
  ].join('\n'), true);
  writeHostFile(path.join(layout.bond, 'agent-env.sh'), [
    'if [ -n "${BOND_PREVIOUS_BASH_ENV:-}" ] && [ -r "$BOND_PREVIOUS_BASH_ENV" ]; then . "$BOND_PREVIOUS_BASH_ENV"; fi',
    'unset BOND_LOOP BOND_LOOP_LOG BOND_LOOP_ROLE',
    'if [ -r "$BOND_APP_RUN_DIR/../loop.env" ]; then . "$BOND_APP_RUN_DIR/../loop.env"; fi',
    '',
  ].join('\n'));
  return [launcher, identity, runId, ...argv];
}

// The hub catalog assumes a disposable Docker workspace and authorizes branch pushes.
// Local runs need instructions that also work without bond init, Git or team worktrees.
const HOST_LOOP_LEAD = `# loop-lead · Dockerless

Trabaja en la carpeta del ticket. No toques archivos ajenos al plan ni deshagas cambios de la persona.
No hagas push, abras PR, aceptes decisiones, manejes credenciales ni amplíes el presupuesto.
Si algo requiere permiso, usa bond-app loop needs-human "<motivo>" y espera.

En cada vuelta:
1. Consulta bond-app loop status. En pausa o parado, espera. Relee el plan y las instrucciones del registro indicado en el mensaje inicial. Si solo tienes la historia, escribe su plan en docs/plans/.
2. Ejecuta la fase pendiente. Si hay equipo, reparte tareas con bond team o la guía bond-delegate. En hc usa --parent "$HC_TERMINAL_ID", --label "bond.run=$BOND_APP_RUN_ID" y --label bond.agent=<tipo>. Arranca cada agente con "$BOND_APP_LOOP_LAUNCHER" <tipo>/<nombre> "$BOND_APP_RUN_ID" <ejecutable> [args]. Indica a cada miembro que lea "$BOND_APP_RUN_DIR/../loop-member.md". Responde a sus preguntas con bond-app answer <n> "<respuesta>".
3. Revisa cambios y pruebas, registra las decisiones como propuestas y añade al registro avances, evidencias y próximos pasos.
4. Ejecuta bond-app loop next --progress yes|no "<resumen>". Sigue las instrucciones del resultado.

Al terminar o alcanzar el límite, escribe la evaluación en el registro, con los criterios cumplidos y pendientes. Usa bond-app loop finish --result pass|fail --report <ruta>. Solo pass si todo se cumple. La entrega corresponde a Bond en un clon y a la persona en una carpeta existente.
`;

const HOST_LOOP_MEMBER = `# loop-member · Dockerless

Consulta bond-app loop status y haz solo la tarea asignada por gru mientras el loop esté activo.
Pregunta con bond-app ask "<pregunta>". Respeta la carpeta compartida y los cambios de otras personas.
No hagas push ni abras PR, no aceptes decisiones y no manejes credenciales. Informa a gru de cambios, pruebas y pendientes.
`;
