/**
 * The language of the API's human-readable texts (Bond's English/Spanish choice). Bond's
 * mods send `Accept-Language: en` or `es`; without it, English.
 *
 * - `msg(lang, key, vars)`: a catalog text with `{name}` variables.
 * - `localize(lang, text)`: a text the core already produced (a thrown error, a stored
 *   status) in either language, re-rendered in `lang` when it is a catalog text; any
 *   other text passes through unchanged. This keeps the core (and its logs) as it is:
 *   it throws and stores its usual text, and the API translates at the edge, per request.
 *
 * Machine-readable codes (`source_invalid`, `github_not_configured`…), field names and
 * HTTP statuses are never catalog texts. Logs, the CLI, `doctor` and anything that goes
 * into a run's container (agent prompts, skills, the in-run `bond-app` commands) are not
 * localized. Run `failure_reason`s, event payloads, the budget cooldowns of GET /setup and
 * agent states are not either: Bond's bond-agents mod parses them with Spanish regexes
 * («<agente>: contexto lleno|presupuesto agotado», «se restablece a las …», «Se reanudará
 * a las …», «esperando respuesta», /espera|blocked|bloque/). Never add those texts (from
 * src/core/stuck.ts stuckReason and Orchestrator.scheduleResume) to the catalog.
 */

export type Lang = 'en' | 'es';

/**
 * The request's language: Spanish when the first preference of `Accept-Language` (by
 * q-value, then order) is Spanish (`es`, `es-ES`, `es-419`…), English otherwise.
 */
export function langFrom(acceptLanguage?: string | string[] | null): Lang {
  const raw = Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage;
  if (!raw) return 'en';
  const prefs = raw
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      let q = 1;
      for (const p of params) {
        const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
        if (m) q = Number(m[1]);
      }
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((p) => p.tag && p.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  const first = prefs[0]?.tag ?? '';
  return first === 'es' || first.startsWith('es-') || first.startsWith('es_') ? 'es' : 'en';
}

type Entry = { en: string; es: string };

/** Every catalog text, in both languages. Spanish keeps the orchestrator's texts as they were. */
export const CATALOG = {
  // --- HTTP layer -----------------------------------------------------------------------
  'http.forbidden_host': { en: 'Access forbidden: Host header must be loopback (D13)', es: 'Acceso prohibido: la cabecera Host debe ser de loopback (D13)' },
  'http.unauthorized_session': { en: 'Unauthorized: valid session or Bearer token required', es: 'No autorizado: hace falta una sesión válida o un token Bearer' },
  'http.unauthorized_token': { en: 'Unauthorized: valid Bearer token required (D13, N6)', es: 'No autorizado: hace falta un token Bearer válido (D13, N6)' },
  'http.payload_too_large': { en: 'Payload too large', es: 'El cuerpo de la petición es demasiado grande' },
  'http.json_not_object': { en: 'JSON body must be an object', es: 'El cuerpo JSON debe ser un objeto' },
  'http.invalid_json': { en: 'Invalid JSON', es: 'JSON no válido' },
  'http.not_found': { en: 'Not found', es: 'No encontrado' },
  'http.internal_error': { en: 'Internal server error', es: 'Error interno del servidor' },

  // --- Tickets, runs ------------------------------------------------------------------------
  'ticket.fields_required': { en: "Field 'title' and one of 'repo_url', 'repos' or 'hub_url' are required", es: "Hacen falta el campo 'title' y uno de 'repo_url', 'repos' o 'hub_url'" },
  'ticket.not_found': { en: 'Ticket not found', es: 'Ticket no encontrado' },
  'ticket.not_found_id': { en: "Ticket '{id}' not found", es: "No existe el ticket '{id}'" },
  'run.not_found': { en: 'Run not found', es: 'Run no encontrado' },
  'run.not_found_id': { en: "Run '{id}' not found", es: "No existe el run '{id}'" },
  'run.ticket_id_required': { en: "'ticket_id' is required", es: "Falta 'ticket_id'" },
  'run.state_required': { en: "'state' is required", es: "Falta 'state'" },
  'run.transition_not_allowed': {
    en: "Transition to '{state}' is not allowed: /transition only allows cancel and transitions that do not skip verification or PR (D1)",
    es: "No se permite la transición a '{state}': /transition solo permite cancelar y transiciones que no se salten la verificación ni la PR (D1)",
  },
  'run.invalid_transition': { en: "Invalid state transition from '{from}' to '{to}'", es: "Transición de estado no válida de '{from}' a '{to}'" },
  'run.cost_invalid': { en: "'cost_usd' must be a non-negative finite number", es: "'cost_usd' debe ser un número finito no negativo" },
  'run.unmerged_branch': { en: "Remote branch '{branch}' in '{repo}' is not merged into '{base}'", es: "La rama remota '{branch}' de '{repo}' no está mergeada en '{base}'" },
  'run.no_container_id': { en: "Run '{id}' has no container", es: "El run '{id}' no tiene contenedor" },
  'run.no_container': { en: 'The run has no container', es: 'El run no tiene contenedor' },
  'run.no_container_or_hc': { en: 'The run has no container or hc session', es: 'El run no tiene contenedor o sesión de hc' },
  'run.active_exists': { en: "Cannot create a new run: ticket '{ticket}' already has an active run '{run}'", es: "No se puede crear un run nuevo: el ticket '{ticket}' ya tiene un run activo '{run}'" },
  'run.invalid_repo_url': { en: "Invalid repo_url '{url}'", es: "repo_url no válida: '{url}'" },
  'run.hub_needs_clone': { en: 'A hub run needs its repos: it cannot start without cloning', es: 'Un run de hub necesita sus repos: no puede arrancar sin clonarlos' },
  'run.branch_exists': { en: "Remote branch '{branch}' already exists on origin (N4)", es: "La rama remota '{branch}' ya existe en origin (N4)" },
  'run.unsupported_agent_n8': { en: "Unsupported agent '{agent}' (N8)", es: "Agente no admitido '{agent}' (N8)" },
  'run.unsupported_agent': { en: "Unsupported agent '{agent}'", es: "Agente no admitido '{agent}'" },
  'run.invalid_agent_name': { en: "Invalid agent name '{name}'", es: "Nombre de agente no válido '{name}'" },
  'run.invalid_model': { en: "Invalid model '{model}'", es: "Modelo no válido '{model}'" },
  'run.invalid_time': { en: "Invalid time '{at}'", es: "Hora no válida '{at}'" },
  'run.resume_only_waiting': { en: "Only a waiting run can schedule a resume (this one is '{state}')", es: "Solo un run en espera puede programar una reanudación (este está '{state}')" },
  'run.resume_not_budget': { en: "{name} is not waiting for its budget: give the time ('at')", es: "{name} no está esperando a su presupuesto: indica la hora ('at')" },
  'run.resume_unknown': { en: "Cannot tell when the budget of {name} comes back: give the time ('at')", es: "No se sabe cuándo vuelve el presupuesto de {name}: indica la hora ('at')" },
  'run.resume_window': { en: 'The resume time must be within the next 7 days', es: 'La hora de reanudación debe caer en los próximos 7 días' },
  'run.nudge_message_invalid': { en: "'message' must be 1 to 4000 characters", es: "'message' debe tener de 1 a 4000 caracteres" },
  'run.nudge_delivering': { en: 'The run is being verified or delivered: wait for it to finish before nudging', es: 'El run se está verificando o entregando: espera a que termine antes de darle un toque' },
  'run.nudge_state': { en: "Only a blocked or running run can be nudged (this one is '{state}')", es: "Solo se le puede dar un toque a un run bloqueado o en marcha (este está '{state}')" },
  'run.delivering': { en: 'The run is being verified or delivered: wait for it to finish', es: 'El run se está verificando o entregando: espera a que termine' },
  'run.finish_delivering': { en: 'The run is being verified or delivered: wait for it to finish before marking finished', es: 'El run se está verificando o entregando: espera a que termine antes de marcarlo como terminado' },
  'run.finish_state': { en: "Only a running or waiting run can be marked finished (this one is '{state}')", es: "Solo un run en marcha o en espera se puede marcar como terminado (este está '{state}')" },
  'run.state_changed_concurrently': { en: "Run state changed concurrently (now '{state}')", es: "El estado del run cambió a la vez (ahora '{state}')" },
  'run.relaunch_state': { en: "Only a running, waiting or blocked run can relaunch an agent (this one is '{state}')", es: "Solo un run en marcha, en espera o bloqueado puede relanzar un agente (este está '{state}')" },
  'run.no_agent_named': { en: "No agent '{name}' in this run", es: "No hay ningún agente '{name}' en este run" },
  'run.handoff_invalid': { en: "'handoff' must be text up to 60000 characters", es: "'handoff' debe ser un texto de hasta 60000 caracteres" },
  'run.relaunch_busy': { en: 'An agent of this run is already being relaunched', es: 'Ya se está relanzando un agente de este run' },
  'run.relaunch_unavailable': { en: 'Cannot relaunch with {agent}: {reason}', es: 'No se puede relanzar con {agent}: {reason}' },
  'run.relaunch_not_available': { en: 'not available', es: 'no disponible' },
  'run.agent_not_in_image': { en: "not in the run's image", es: 'no está en la imagen del run' },
  'run.agent_no_credentials': { en: 'no credentials: set it up in Settings', es: 'sin credenciales: configúralo en Ajustes' },
  'run.upgrade_in_progress': { en: 'Run container upgrade is already in progress', es: 'Ya se está actualizando el contenedor del run' },
  'run.upgrade_busy': { en: 'Cannot upgrade container while delivery, relaunch, or hub approval is in progress', es: 'No se puede actualizar el contenedor mientras hay una entrega, un relanzamiento o una aprobación del hub en marcha' },
  'run.field_boolean': { en: "Field '{field}' must be a boolean", es: "El campo '{field}' debe ser un booleano" },
  'run.upgrade_state': { en: "Only a waiting or blocked run can upgrade its container (this one is '{state}')", es: "Solo un run en espera o bloqueado puede actualizar su contenedor (este está '{state}')" },
  'run.upgrade_no_container': { en: "Run '{id}' has no container to upgrade", es: "El run '{id}' no tiene contenedor que actualizar" },
  'run.image_not_built': { en: "Runner image '{image}' is not built locally", es: "La imagen del runner '{image}' no está construida en este equipo" },
  'run.github_credential_missing': {
    en: 'No GitHub credential: connect it in Settings («Use my gh session») before launching the run',
    es: 'No hay credencial de GitHub: conéctala en Ajustes («Usar mi sesión de gh») antes de lanzar el run',
  },
  'run.azure_credential_missing': {
    en: 'No Azure DevOps credential: add the organization and the PAT in Settings → Azure DevOps before launching the run',
    es: 'No hay credencial de Azure DevOps: añade la organización y el PAT en Ajustes → Azure DevOps antes de lanzar el run',
  },

  // --- Loop ---------------------------------------------------------------------------------
  'loop.not_enabled': { en: 'This ticket does not have loop mode on', es: 'Este ticket no tiene el modo loop activado' },
  'loop.hub_only': { en: 'Loop mode is only available on hub tickets or Dockerless tickets', es: 'El modo loop solo está disponible en tickets de hub o sin contenedor' },
  'loop.start_state': { en: "The loop starts with the run running or waiting (this one is '{state}')", es: "El loop arranca con el run en marcha o en espera (este está '{state}')" },
  'loop.already_running': { en: 'The loop is already running', es: 'El loop ya está en marcha' },
  'loop.instructions_too_long': { en: 'The instructions are longer than {max} characters', es: 'Las instrucciones pasan de {max} caracteres' },
  'loop.iterations_invalid': { en: 'Iterations: an integer from 1 to 1000, or null (no limit)', es: 'Iteraciones: un entero de 1 a 1000, o null (sin límite)' },
  'loop.gru_not_running_start': { en: 'gru is not running: relaunch it before starting the loop', es: 'gru no está en marcha: relánzalo antes de iniciar el loop' },
  'loop.plan_not_found': { en: "The plan '{plan}' is not in the ticket's docs/plans/", es: "El plan '{plan}' no está en docs/plans/ del ticket" },
  'loop.image_without_skills': {
    en: "The run's image carries a bond without the loop skills (loop-lead, loop-member): rebuild the image with a bond that includes them",
    es: 'La imagen del run trae un bond sin las skills del loop (loop-lead, loop-member): reconstruye la imagen con un bond que las incluya',
  },
  'loop.no_loop_for_message': { en: 'There is no running loop to send instructions to', es: 'No hay un loop en marcha al que mandar instrucciones' },
  'loop.message_empty': { en: 'The message is empty', es: 'El mensaje está vacío' },
  'loop.message_too_long': { en: 'The message is longer than {max} characters', es: 'El mensaje pasa de {max} caracteres' },
  'loop.gru_not_running_message': { en: 'gru is not running: relaunch it before sending it instructions', es: 'gru no está en marcha: relánzalo antes de mandarle instrucciones' },
  'loop.nothing_to_pause': { en: 'There is no running loop to pause', es: 'No hay un loop en marcha que pausar' },
  'loop.not_paused': { en: 'The loop is not paused', es: 'El loop no está en pausa' },
  'loop.nothing_to_stop': { en: 'There is no loop to stop', es: 'No hay un loop que parar' },

  // --- Hub analysis ---------------------------------------------------------------------------
  'hub.proceed_only_blocked': { en: 'You can only go ahead with a run blocked by an incomplete hub', es: 'Solo se sigue adelante con un run bloqueado por un hub incompleto' },
  'hub.already_analyzing': { en: 'The hub is already being analyzed', es: 'El hub ya se está analizando' },
  'hub.must_fix_first': { en: 'The hub has problems that must be fixed first: {problems}', es: 'El hub tiene problemas que hay que arreglar antes: {problems}' },
  'hub.state_changed_proceed': { en: 'The run changed state while going ahead', es: 'El run cambió de estado mientras se seguía adelante' },
  'hub.approve_only_blocked': { en: 'Fixes can only be approved for a run blocked by an incomplete hub', es: 'Solo se aprueban arreglos de un run bloqueado por un hub incompleto' },
  'hub.no_auto_fixes': { en: 'The analysis proposes no automatic fixes: fix the hub by hand and relaunch the run', es: 'El análisis no propone arreglos automáticos: arregla el hub a mano y relanza el run' },
  'hub.state_changed_approve': { en: 'The run changed state while approving', es: 'El run cambió de estado mientras se aprobaba' },
  'hub.fixes_failed': { en: 'Could not apply the fixes: {message}', es: 'No se pudieron aplicar los arreglos: {message}' },
  'hub.no_fix_applied': { en: 'Could not apply any fix: {failed}', es: 'No se pudo aplicar ningún arreglo: {failed}' },
  'hub.no_reason': { en: 'no reason', es: 'sin motivo' },
  'hub.send_terminals_failed': { en: 'Failed to send the message to terminals: {errors}', es: 'Fallo al enviar mensaje a terminales: {errors}' },
  'hub.send_leader_failed': { en: 'Failed to send the message to the leader {address}: {error}', es: 'Fallo al enviar mensaje al líder {address}: {error}' },
  'hub.state_changed_unblock': { en: 'The run changed state while unblocking', es: 'El run cambió de estado mientras se desbloqueaba' },

  // --- Sources (PR / branch) ----------------------------------------------------------------
  'source.github_not_configured': { en: 'No GitHub session: connect it in Settings', es: 'No hay sesión de GitHub: conéctala en Ajustes' },
  'source.azure_not_configured': { en: 'No Azure DevOps PAT for that organization: add it in Settings', es: 'No hay PAT de Azure DevOps para esa organización: añádelo en Ajustes' },
  'source.invalid': { en: 'Not the URL of a GitHub or Azure Repos PR or branch', es: 'No es la URL de una PR ni de una rama de GitHub o Azure Repos' },
  'source.branch_not_found': { en: "Branch '{branch}' does not exist in {repo}", es: "No existe la rama '{branch}' en {repo}" },
  'source.fork': { en: "The PR comes from a fork: bond-app cannot push to its branch", es: 'La PR viene de un fork: bond-app no puede hacer push a su rama' },
  'source.merged': { en: 'The PR is merged', es: 'La PR está mergeada' },
  'source.closed': { en: 'The PR is closed', es: 'La PR está cerrada' },
  'source.no_branches': { en: 'The PR has no source or target branch', es: 'La PR no tiene rama de origen o destino' },
  'source.hub_url_invalid': { en: "Invalid hub URL: '{url}'", es: "URL de hub no válida: '{url}'" },
  'source.hub_no_toml': { en: "The hub '{hub}' has no hub.toml", es: "El hub '{hub}' no tiene hub.toml" },

  // --- Repos, hubs ----------------------------------------------------------------------------
  'repos.favorites_invalid': { en: "'favorites' must be a list of GitHub or Azure Repos URLs", es: "'favorites' debe ser una lista de URLs de GitHub o Azure Repos" },
  'repos.url_invalid': { en: "'url' must be a GitHub or Azure Repos URL", es: "'url' debe ser una URL de GitHub o Azure Repos" },
  'repos.no_github_session': { en: 'No GitHub session', es: 'Sin sesión de GitHub' },
  'repos.no_azure_pat': { en: 'No Azure DevOps PAT for that organization', es: 'Sin PAT de Azure DevOps para esa organización' },
  'issues.unknown_provider': { en: 'Unknown issue provider: {provider}', es: 'Proveedor de issues desconocido: {provider}' },
  'hubs.no_github_session': { en: 'No GitHub session: connect it in Settings', es: 'Sin sesión de GitHub: conéctala en Ajustes' },
  'hubs.no_github_session_setup': { en: 'No GitHub session: set it up in Settings', es: 'Sin sesión de GitHub: configúrala en Ajustes' },
  'hubs.no_azure_pat_setup': { en: 'No Azure DevOps PAT: set it up in Settings', es: 'Sin PAT de Azure DevOps: configúralo en Ajustes' },
  'hubs.org_not_found': { en: "I can't find the organization «{name}» on GitHub (or your session can't see it)", es: 'No encuentro la organización «{name}» en GitHub (o tu sesión no la ve)' },
  'hubs.not_member': { en: "You are not a member of «{name}»: you won't be able to create the repo there", es: 'No eres miembro de «{name}»: no podrás crear el repo ahí' },
  'hubs.org_exists_note': { en: "It exists; if you can't create repos there, GitHub will say so when the hub is created", es: 'Existe; si no tienes permiso para crear repos ahí, GitHub lo dirá al crear el hub' },
  'hubs.name_invalid': { en: 'The hub name: letters, digits, «-», «_» or «.», up to 64', es: 'El nombre del hub: letras, números, «-», «_» o «.», hasta 64' },
  'hubs.base_invalid': { en: "Invalid base branch: '{base}'", es: "Rama base no válida: '{base}'" },
  'hubs.repo_url_invalid': {
    en: "The hub's repo URL: https://github.com/<owner>/<repo> or https://dev.azure.com/<org>/<project>/_git/<repo>",
    es: 'La URL del repo del hub: https://github.com/<dueño>/<repo> o https://dev.azure.com/<org>/<proyecto>/_git/<repo>',
  },
  'hubs.pick_owner': { en: "Pick the repo's owner on GitHub", es: 'Elige el dueño del repo en GitHub' },
  'hubs.repo_name_invalid': { en: "Invalid repo name: '{repo}'", es: "Nombre de repo no válido: '{repo}'" },
  'hubs.pick_project': { en: 'Pick the Azure DevOps project', es: 'Elige el proyecto de Azure DevOps' },
  'hubs.target_kind_invalid': { en: "'target.kind' must be github, azure or existing", es: "'target.kind' debe ser github, azure o existing" },
  'hubs.too_many_repos': { en: 'At most {max} repos', es: 'Como mucho {max} repos' },
  'hubs.repo_invalid': { en: "Invalid repo: '{url}'", es: "Repo no válido: '{url}'" },
  'hubs.cannot_name_repo': { en: "I can't name the repo of '{url}'", es: "No sé nombrar el repo de '{url}'" },
  'hubs.duplicate_name': { en: "Two repos would be called '{name}' in the hub", es: "Dos repos se llamarían '{name}' en el hub" },
  'hubs.repo_base_invalid': { en: "Invalid base branch for {repo}: '{base}'", es: "Rama base no válida para {repo}: '{base}'" },
  'hubs.description_too_long': { en: 'The description of {repo} is longer than {max} characters', es: 'La descripción de {repo} pasa de {max} caracteres' },
  'hubs.busy': { en: 'A hub is already being created: wait for it to finish', es: 'Ya se está creando un hub: espera a que acabe' },
  'hubs.no_credential_setup': { en: 'No credential for {repo}: set it up in Settings', es: 'Sin credencial para {repo}: configúrala en Ajustes' },
  'hubs.no_credential': { en: 'No credential for {repo}', es: 'Sin credencial para {repo}' },
  'hubs.catalog_not_empty': { en: "The catalog's repo is not empty: use one without commits", es: 'El repo del catálogo no está vacío: usa uno sin commits' },
  'hubs.hub_not_empty': { en: "The hub's repo is not empty: use one without commits", es: 'El repo del hub no está vacío: usa uno sin commits' },
  'hubs.no_hub_toml': { en: 'bond hub init left no hub.toml', es: 'bond hub init no dejó hub.toml' },
  'hubs.not_added': { en: 'bond hub add did not add {repos}', es: 'bond hub add no añadió {repos}' },
  // Steps of a hub (or catalog) creation job, shown by the dialog.
  'hubs.step.starting': { en: 'Starting', es: 'Empezando' },
  'hubs.step.creating_repo_github': { en: 'Creating the repo {repo} on GitHub', es: 'Creando el repo {repo} en GitHub' },
  'hubs.step.creating_repo_azure': { en: 'Creating the repo {repo} on Azure DevOps', es: 'Creando el repo {repo} en Azure DevOps' },
  'hubs.step.container': { en: 'Preparing a container', es: 'Preparando un contenedor' },
  'hubs.step.creating_catalog': { en: 'Creating the catalog', es: 'Creando el catálogo' },
  'hubs.step.pushing_main': { en: 'Pushing the main branch', es: 'Subiendo la rama main' },
  'hubs.step.pushing_main_and': { en: 'Pushing the main and {base} branches', es: 'Subiendo las ramas main y {base}' },
  'hubs.step.catalog_created': { en: 'Catalog created', es: 'Catálogo creado' },
  'hubs.step.creating_hub_one': { en: 'Creating the hub with {count} repo', es: 'Creando el hub con {count} repo' },
  'hubs.step.creating_hub_many': { en: 'Creating the hub with {count} repos', es: 'Creando el hub con {count} repos' },
  'hubs.step.opening_pr': { en: "Opening bond's config PR in {repo}", es: 'Abriendo la PR de config de bond en {repo}' },
  'hubs.step.hub_created': { en: 'Hub created', es: 'Hub creado' },
  'hubs.step.error': { en: 'Error', es: 'Error' },

  // --- Ticket validation (ticket-repo) --------------------------------------------------------
  'ticket.one_source': { en: "A ticket needs exactly one of 'repo_url', 'repos' or 'hub_url'", es: "Un ticket necesita exactamente uno de 'repo_url', 'repos' o 'hub_url'" },
  'ticket.repos_array': { en: "Field 'repos' must be an array", es: "El campo 'repos' debe ser una lista" },
  'ticket.hub_url_invalid': {
    en: "Invalid hub_url '{url}'. Only https://github.com/<owner>/<repo>[.git] or https://dev.azure.com/<org>/<project>/_git/<repo> URLs are allowed.",
    es: "hub_url no válida '{url}'. Solo se admiten URLs https://github.com/<dueño>/<repo>[.git] o https://dev.azure.com/<org>/<proyecto>/_git/<repo>.",
  },
  'ticket.hub_base_invalid': { en: "Invalid hub_base '{base}'", es: "hub_base no válida '{base}'" },
  'ticket.repos_count': { en: "Field 'repos' must list 1 to {max} repos", es: "El campo 'repos' debe listar de 1 a {max} repos" },
  'ticket.repo_needs_url': { en: "repos[{i}] needs a 'url'", es: "repos[{i}] necesita una 'url'" },
  'ticket.repo_url_github_only': {
    en: "Invalid repos[{i}].url '{url}'. Only https://github.com/<owner>/<repo>[.git] URLs are allowed.",
    es: "repos[{i}].url no válida '{url}'. Solo se admiten URLs https://github.com/<dueño>/<repo>[.git].",
  },
  'ticket.repo_cannot_name': { en: "repos[{i}]: cannot name a hub repo from '{url}'", es: "repos[{i}]: no se puede nombrar un repo del hub a partir de '{url}'" },
  'ticket.repo_twice': { en: "Repo '{name}' is listed twice", es: "El repo '{name}' aparece dos veces" },
  'ticket.repo_base_invalid': { en: "Invalid repos[{i}].base_branch '{base}'", es: "repos[{i}].base_branch no válida '{base}'" },
  'ticket.repo_agent_invalid': { en: "Invalid repos[{i}].agent '{agent}'", es: "repos[{i}].agent no válido '{agent}'" },
  'ticket.repo_url_invalid': {
    en: "Invalid repo_url '{url}'. Only https://github.com/<owner>/<repo>[.git] or https://dev.azure.com/<org>/<project>/_git/<repo> URLs are allowed.",
    es: "repo_url no válida '{url}'. Solo se admiten URLs https://github.com/<dueño>/<repo>[.git] o https://dev.azure.com/<org>/<proyecto>/_git/<repo>.",
  },
  'ticket.base_invalid': { en: "Invalid base_branch '{base}'", es: "base_branch no válida '{base}'" },
  'ticket.repo_agents_object': { en: "Field 'repo_agents' must be an object { repo: agent }", es: "El campo 'repo_agents' debe ser un objeto { repo: agente }" },
  'ticket.repo_agents_too_many': { en: "Field 'repo_agents' lists too many repos", es: "El campo 'repo_agents' lista demasiados repos" },
  'ticket.repo_agents_name': { en: "repo_agents: invalid repo name '{name}'", es: "repo_agents: nombre de repo no válido '{name}'" },
  'ticket.repo_agents_agent': { en: "repo_agents.{name}: invalid agent '{agent}'", es: "repo_agents.{name}: agente no válido '{agent}'" },
  'ticket.image_missing_agents': {
    en: 'The runner image has no {missing} (it carries {available}): pick one of those for the team',
    es: 'La imagen del runner no trae {missing} (trae {available}): elige uno de esos para el equipo',
  },
  'ticket.no_agent': { en: 'no agent', es: 'ningún agente' },
  'ticket.title_required': { en: "Ticket 'title' is required", es: "Falta el 'title' del ticket" },
  'ticket.source_invalid': { en: "Invalid source_pr_url '{url}': a GitHub or Azure Repos PR or branch URL", es: "source_pr_url no válida '{url}': debe ser la URL de una PR o rama de GitHub o Azure Repos" },
  'ticket.source_needs_target': { en: "A ticket from a PR or branch needs its 'target_branch'", es: "Un ticket a partir de una PR o rama necesita su 'target_branch'" },
  'ticket.pr_duplicate': { en: 'There is already a ticket for this pull request: {url}', es: 'Ya hay un ticket para esta pull request: {url}' },
  'ticket.target_invalid': { en: "Invalid target_branch '{branch}'", es: "target_branch no válida '{branch}'" },
  'ticket.budget_invalid': { en: "Field 'budget_usd' must be a positive finite number", es: "El campo 'budget_usd' debe ser un número finito positivo" },
  'ticket.timeout_invalid': { en: "Field 'timeout_minutes' must be a finite number >= 0 (0 = no timeout)", es: "El campo 'timeout_minutes' debe ser un número finito >= 0 (0 = sin límite)" },
  'ticket.agent_invalid': { en: "Invalid agent '{agent}'. Supported agents are: {agents}", es: "Agente no válido '{agent}'. Los agentes admitidos son: {agents}" },
  'ticket.repo_agents_hub_only': { en: "'repo_agents' is for an existing hub; in a list, give each repo its 'agent'", es: "'repo_agents' es para un hub existente; en una lista, da a cada repo su 'agent'" },
  'ticket.verify_invalid': { en: "Field 'verify_commands' must be an array of at most 20 non-empty strings", es: "El campo 'verify_commands' debe ser una lista de como mucho 20 textos no vacíos" },
  'ticket.bool_field': { en: "Field '{field}' must be a boolean", es: "El campo '{field}' debe ser un booleano" },
  'ticket.target_equals_base': { en: 'target_branch must differ from base_branch: a run only pushes its own branch (P4)', es: 'target_branch debe ser distinta de base_branch: un run solo hace push de su propia rama (P4)' },
  'ticket.loop_object': { en: "Field 'loop' must be an object { enabled, max_iterations? }", es: "El campo 'loop' debe ser un objeto { enabled, max_iterations? }" },
  'ticket.loop_enabled_bool': { en: "Field 'loop.enabled' must be a boolean", es: "El campo 'loop.enabled' debe ser un booleano" },
  'ticket.loop_iterations': { en: "Field 'loop.max_iterations' must be an integer from 1 to {max}, or null for no limit", es: "El campo 'loop.max_iterations' debe ser un entero de 1 a {max}, o null para no tener límite" },
  'ticket.source_fixed': { en: 'This ticket works on an existing PR or branch: its repo and branches come from it', es: 'Este ticket trabaja sobre una PR o rama existente: su repo y sus ramas vienen de ella' },
  'ticket.hub_base_only_hub': { en: "hub_base only applies to a ticket with 'hub_url'", es: "hub_base solo se aplica a un ticket con 'hub_url'" },
  'ticket.base_only_single': { en: "base_branch only applies to a single-repo ticket; change 'repos' or 'hub_base'", es: "base_branch solo se aplica a un ticket de un solo repo; cambia 'repos' o 'hub_base'" },
  'ticket.azure_subscription_invalid': { en: "Field 'azure_subscription' must be a subscription id (GUID) or null", es: "El campo 'azure_subscription' debe ser un id de suscripción (GUID) o null" },
  'ticket.memory_gib_invalid': { en: "Field 'memory_gib' must be an integer from {min} to {max} GiB, or null to inherit the orchestrator's memory", es: "El campo 'memory_gib' debe ser un entero de {min} a {max} GiB, o null para heredar la memoria del orquestador" },

  // --- Settings ---------------------------------------------------------------------------------
  'settings.invalid_agent_n8': { en: "Invalid agent '{agent}' (N8)", es: "Agente no válido '{agent}' (N8)" },
  'settings.config_json_required': { en: "'config_json' is required", es: "Falta 'config_json'" },
  'settings.tenant_invalid': { en: "'tenant' must be a tenant id (GUID) or domain (contoso.onmicrosoft.com)", es: "'tenant' debe ser un id de tenant (GUID) o un dominio (contoso.onmicrosoft.com)" },
  'settings.code_invalid': { en: "'code' must be a non-empty string", es: "'code' debe ser un texto no vacío" },
  'settings.subscription_invalid': { en: "'subscription_id' must be a subscription id (GUID)", es: "'subscription_id' debe ser un id de suscripción (GUID)" },
  'settings.no_azure_session': { en: 'No Azure session: sign in at Settings → Azure', es: 'No hay sesión de Azure: inicia sesión en Ajustes → Azure' },
  'settings.subscription_not_in_session': { en: "The subscription '{id}' is not from this Azure session", es: "La suscripción '{id}' no es de esta sesión de Azure" },
  'settings.github_token_invalid': { en: "'token' must be a GitHub token (letters, digits and _)", es: "'token' debe ser un token de GitHub (letras, dígitos y _)" },
  'settings.github_login_invalid': { en: "'login' is not a valid GitHub login", es: "'login' no es un login de GitHub válido" },
  'settings.github_token_format': { en: 'Invalid GitHub token format', es: 'Formato de token de GitHub no válido' },
  'settings.github_login': { en: 'Invalid GitHub login', es: 'Login de GitHub no válido' },
  'settings.jira_site_invalid': { en: "'site' must be a Jira Cloud URL (https://<name>.atlassian.net)", es: "'site' debe ser una URL de Jira Cloud (https://<nombre>.atlassian.net)" },
  'settings.jira_email_invalid': { en: "'email' is required and must be a valid email", es: "'email' es obligatorio y debe ser un correo válido" },
  'settings.jira_token_required': { en: "'token' is required", es: "Falta 'token'" },
  'settings.ado_agents_enabled_invalid': { en: "'agents_enabled' must be a boolean", es: "'agents_enabled' debe ser un booleano" },
  'settings.ado_required': { en: "'org_url' and 'pat' are required", es: "Hacen falta 'org_url' y 'pat'" },
  'settings.ado_org_url_invalid': { en: "'org_url' must be https://dev.azure.com/<organization>", es: "'org_url' debe ser https://dev.azure.com/<organización>" },
  'settings.ado_pat_invalid': { en: "'pat' must be an Azure DevOps personal access token", es: "'pat' debe ser un token de acceso personal de Azure DevOps" },
  'settings.ado_org_format': { en: 'Invalid Azure DevOps organization URL', es: 'URL de organización de Azure DevOps no válida' },
  'settings.ado_pat_format': { en: 'Invalid Azure DevOps PAT format', es: 'Formato de PAT de Azure DevOps no válido' },
  'settings.jira_site_format': { en: 'Invalid Jira site URL (must be https://<name>.atlassian.net)', es: 'URL de sitio de Jira no válida (debe ser https://<nombre>.atlassian.net)' },
  'settings.jira_email_format': { en: 'Invalid Jira email address', es: 'Correo de Jira no válido' },
  'settings.jira_token_format': { en: 'Invalid Jira API token', es: 'Token de API de Jira no válido' },
  'settings.loop_iterations': { en: "Field '{field}' must be an integer from 1 to {max}", es: "El campo '{field}' debe ser un entero de 1 a {max}" },

  // --- Setup, image, system ---------------------------------------------------------------------
  'setup.agents_selected_invalid': { en: "'agents_selected' must be a list of the agents the image supports: {agents}", es: "'agents_selected' debe ser una lista de los agentes que admite la imagen: {agents}" },
  'setup.setup_done_invalid': { en: "'setup_done' must be a boolean", es: "'setup_done' debe ser un booleano" },
  'setup.suggestions_model_invalid': { en: "'suggestions_model' must be a string or null", es: "'suggestions_model' debe ser un texto o null" },
  'setup.default_model_invalid': { en: "'default_model' must be a string or null", es: "'default_model' debe ser un texto o null" },
  'setup.models_invalid': { en: "'models' must be an array of strings", es: "'models' debe ser una lista de textos" },
  'setup.base_url_invalid': { en: "'base_url' must be an http(s) URL", es: "'base_url' debe ser una URL http(s)" },
  'setup.models_failed': { en: 'could not list the provider models', es: 'no se pudieron listar los modelos del proveedor' },
  'setup.provider_timeout': { en: 'the provider timed out', es: 'el proveedor no respondió a tiempo' },
  'setup.provider_unreachable': { en: 'could not reach the provider', es: 'no se pudo contactar con el proveedor' },
  'setup.provider_http': { en: 'the provider answered HTTP {status}', es: 'el proveedor respondió HTTP {status}' },
  'setup.provider_not_json': { en: 'the provider answer was not JSON', es: 'la respuesta del proveedor no era JSON' },
  'setup.provider_no_models': { en: 'the provider returned no models', es: 'el proveedor no devolvió ningún modelo' },
  'system.cannot_restart': { en: 'this orchestrator process cannot restart itself', es: 'este proceso del orquestador no puede reiniciarse solo' },
  'rebuild.agents_invalid': { en: "'agents' must be a non-empty array of agent names", es: "'agents' debe ser una lista no vacía de nombres de agente" },
  'rebuild.tools_invalid': { en: "'tools' must be an array of tool group ids", es: "'tools' debe ser una lista de ids de grupos de herramientas" },
  'rebuild.apt_extra_invalid': { en: "'apt_extra' must be an array of Debian package names", es: "'apt_extra' debe ser una lista de nombres de paquetes de Debian" },
  'rebuild.in_progress': { en: 'A rebuild is already in progress', es: 'Ya hay una reconstrucción en marcha' },
  'rebuild.preparing': { en: 'Preparing the build…', es: 'Preparando el build…' },
  'rebuild.ready': { en: 'Image ready', es: 'Imagen lista' },

  // --- Tunnels, artifacts, host browser ------------------------------------------------------
  'tunnel.port_invalid': { en: "'port' must be an integer between 1 and 65535", es: "'port' debe ser un entero entre 1 y 65535" },
  'tunnel.local_port_busy': { en: 'Local port {port} is already in use on 127.0.0.1', es: 'El puerto local {port} ya está ocupado en 127.0.0.1' },
  'artifacts.path_invalid': { en: 'Invalid artifact path', es: 'Ruta de artefacto inválida' },
  'artifacts.not_found': { en: 'Artifact not found: {path}', es: 'Artefacto no encontrado: {path}' },
  'artifacts.outside': { en: 'Artifact path outside /workspace/artifacts', es: 'Ruta de artefacto fuera de /workspace/artifacts' },
  'artifacts.too_large': { en: 'The artifact is over the {max} MB limit', es: 'El artefacto supera el límite de {max} MB' },
  'artifacts.none': { en: 'There are no artifacts in /workspace/artifacts', es: 'No hay artefactos en /workspace/artifacts' },
  'browser.no_cdp': { en: "Chrome doesn't give its CDP endpoint", es: 'Chrome no da su endpoint de CDP' },
  'browser.not_found': { en: "I can't find Chrome, Chromium or Edge on this computer (or set its path in BOND_APP_CHROME)", es: 'No encuentro Chrome, Chromium ni Edge en este equipo (o pon su ruta en BOND_APP_CHROME)' },
  'browser.no_debug_port': { en: "Chrome hasn't opened its debugging port", es: 'Chrome no ha abierto su puerto de depuración' },

  // --- Runner image tool groups (Settings → Image) --------------------------------------------
  'tool.esenciales.label': { en: 'Agent essentials', es: 'Esenciales para agentes' },
  'tool.busqueda.label': { en: 'Code search', es: 'Búsqueda de código' },
  'tool.busqueda.description': { en: 'ast-grep and shellcheck', es: 'ast-grep y shellcheck' },
  'tool.shell.label': { en: 'Shell for humans', es: 'Shell para humanos' },
  'tool.shell.description': {
    en: 'zsh + oh-my-zsh (autosuggestions, syntax-highlighting), fzf, bat, delta and starship; only for the Shell button',
    es: 'zsh + oh-my-zsh (autosuggestions, syntax-highlighting), fzf, bat, delta y starship; solo para el botón Shell',
  },
  'tool.python.description': { en: 'uv (includes pip, venv and Python versions)', es: 'uv (incluye pip, venv y versiones de Python)' },
  'tool.go.description': { en: 'pinned Go toolchain', es: 'toolchain de Go fijado' },
  'tool.rust.description': { en: 'rustup + stable toolchain (minimal profile)', es: 'rustup + toolchain estable (perfil mínimo)' },
  'tool.java.description': { en: 'Temurin 21 and Maven', es: 'Temurin 21 y Maven' },
  'tool.js.description': { en: 'pnpm and yarn (corepack) and bun', es: 'pnpm y yarn (corepack) y bun' },
  'tool.db.label': { en: 'Database clients', es: 'Clientes de bases de datos' },
  'tool.db.description': { en: 'postgresql-client and redis-tools', es: 'postgresql-client y redis-tools' },
  'tool.cloud.description': { en: 'azure-cli, kubectl and terraform', es: 'azure-cli, kubectl y terraform' },
  'tool.docker.label': { en: 'Docker in the run', es: 'Docker en el run' },
  'tool.docker.description': {
    en: 'docker, buildx, compose and the devcontainers CLI; only starts on tickets with «Docker in the run» (privileged container)',
    es: 'docker, buildx, compose y la CLI de devcontainers; solo arranca en los tickets con «Docker en el run» (contenedor privilegiado)',
  },
  'tool.contexto.label': { en: 'Context saving', es: 'Ahorro de contexto' },
  'tool.contexto.description': {
    en: 'rtk (filters shell command output; pi, Claude Code, Codex, Copilot and agy) and headroom (MCP to compress context in pi, Claude Code and Codex; proxy only for pi with its own model); no telemetry and without touching any subscription login',
    es: 'rtk (filtra la salida de los comandos de shell; pi, Claude Code, Codex, Copilot y agy) y headroom (MCP para comprimir contexto en pi, Claude Code y Codex; proxy solo para pi con modelo propio); sin telemetría y sin tocar el login de ninguna suscripción',
  },
} as const satisfies Record<string, Entry>;

export type MsgKey = keyof typeof CATALOG;
export type MsgVars = Record<string, string | number | boolean | null | undefined>;

/** A catalog text in `lang`, with its `{name}` variables filled (an unknown one is left as is). */
export function msg(lang: Lang, key: MsgKey, vars?: MsgVars): string {
  const entry: Entry = CATALOG[key];
  const template = entry[lang] ?? entry.en;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (vars[name] === undefined || vars[name] === null ? whole : String(vars[name])));
}

export function isMsgKey(key: string): key is MsgKey {
  return Object.prototype.hasOwnProperty.call(CATALOG, key);
}

// --- localize: recognize a produced text and render it in the asked language ---------------

interface Pattern {
  key: MsgKey;
  re: RegExp;
  names: string[];
  /** Literal characters of the template: longer = more specific, tried first. */
  weight: number;
}

let patterns: Pattern[] | null = null;
let exact: Map<string, MsgKey> | null = null;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(): void {
  patterns = [];
  exact = new Map();
  for (const key of Object.keys(CATALOG) as MsgKey[]) {
    const entry: Entry = CATALOG[key];
    for (const template of new Set([entry.es, entry.en])) {
      const names: string[] = [];
      const parts = template.split(/\{(\w+)\}/g);
      if (parts.length === 1) {
        if (!exact.has(template)) exact.set(template, key);
        continue;
      }
      let source = '^';
      let weight = 0;
      parts.forEach((part, i) => {
        if (i % 2 === 1) {
          names.push(part);
          source += '([\\s\\S]+?)';
        } else {
          source += escapeRe(part);
          weight += part.length;
        }
      });
      // A template that is only variables would match anything: never one of those.
      if (weight < 4) continue;
      patterns.push({ key, re: new RegExp(`${source}$`), names, weight });
    }
  }
  patterns.sort((a, b) => b.weight - a.weight);
}

/**
 * `text` in `lang` when it is a catalog text in either language (its variables, which may
 * be catalog texts too, are kept or translated); any other text unchanged.
 */
export function localize(lang: Lang, text: string, depth?: number): string;
export function localize<T>(lang: Lang, text: T, depth?: number): T;
export function localize(lang: Lang, text: unknown, depth = 0): unknown {
  if (typeof text !== 'string' || !text) return text;
  if (!patterns || !exact) compile();
  const plain = exact!.get(text);
  if (plain) return msg(lang, plain);
  for (const p of patterns!) {
    const m = p.re.exec(text);
    if (!m) continue;
    const vars: MsgVars = {};
    p.names.forEach((name, i) => {
      vars[name] = depth < 2 ? localize(lang, m[i + 1], depth + 1) : m[i + 1];
    });
    return msg(lang, p.key, vars);
  }
  return text;
}

/** Fields of a JSON answer that carry a human text (top level of an object answer). */
const TEXT_FIELDS = ['error', 'detail', 'message', 'note', 'step'] as const;

/**
 * A JSON answer with its human texts in `lang`: the top-level `error`, `detail`,
 * `message`, `note` and `step` when they are catalog texts. Codes (`github_not_configured`)
 * are not catalog texts and stay. Arrays and other values are returned as they are.
 */
export function localizeBody<T>(lang: Lang, data: T): T {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const obj = data as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const field of TEXT_FIELDS) {
    const value = obj[field];
    if (typeof value !== 'string') continue;
    const translated = localize(lang, value);
    if (translated !== value) {
      out = out ?? { ...obj };
      out[field] = translated;
    }
  }
  return (out ?? data) as T;
}
