// bond-app board client. Plain TypeScript with erasable syntax only: the orchestrator
// serves this file after stripping types (node:module stripTypeScriptTypes), no build step.
// Consumes the P1 API and SSE as-is; it never launches a run by itself (D4): the only path
// to launch one is an explicit drag from Ready to Running plus confirm().

type RunState = 'ready' | 'queued' | 'running' | 'verifying' | 'pr_ready' | 'failed' | 'blocked';

interface Ticket {
  id: string;
  title: string;
  repo_url: string;
  base_branch: string;
  target_branch: string;
  budget_usd: number;
  timeout_minutes: number;
  agent: string;
  model?: string | null;
  status: RunState;
  created_at: string;
  updated_at: string;
}

interface Run {
  id: string;
  ticket_id: string;
  state: RunState;
  failure_reason?: string | null;
  ssh_port?: number | null;
  private_key_path?: string | null;
  cost_usd: number;
  started_at?: string | null;
  finished_at?: string | null;
  created_at: string;
  updated_at: string;
}

interface CredentialSummary {
  agent: string;
  provider?: string | null;
  configured: boolean;
  updated_at?: string | null;
}

interface SSHInfo {
  host: string;
  port: number | null;
  user: string;
  private_key_path: string | null;
}

interface ColumnDef {
  key: string;
  label: string;
}

const COLUMNS: ColumnDef[] = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'ready', label: 'Ready' },
  { key: 'running', label: 'Running' },
  { key: 'verifying', label: 'Verifying' },
  { key: 'pr_ready', label: 'PR Ready' },
  { key: 'failed', label: 'Failed' },
  { key: 'blocked', label: 'Blocked' },
];

const STATE_LABELS: Record<RunState, string> = {
  ready: 'preparado',
  queued: 'en cola',
  running: 'ejecutando',
  verifying: 'verificando',
  pr_ready: 'PR abierto',
  failed: 'fallido',
  blocked: 'bloqueado',
};

const globalScope = window as unknown as Record<string, unknown>;
const TOKEN: string = String(globalScope['__BOND_APP_TOKEN__'] || '');

const boardEl = document.getElementById('board') as HTMLElement;
const sseStatusEl = document.getElementById('sse-status') as HTMLElement;
const settingsEl = document.getElementById('settings') as HTMLElement;
const btnSettings = document.getElementById('btn-settings') as HTMLButtonElement;
const credentialsEl = document.getElementById('credentials') as HTMLElement;
const btnRebuild = document.getElementById('btn-rebuild') as HTMLButtonElement;
const rebuildStatusEl = document.getElementById('rebuild-status') as HTMLSpanElement;

let tickets: Ticket[] = [];
let runs: Run[] = [];
let refreshTimer: number | null = null;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
  if (init && init.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    const err = data && typeof data === 'object' && data !== null && 'error' in data
      ? String((data as Record<string, unknown>)['error'])
      : `HTTP ${res.status}`;
    throw new Error(err);
  }
  return data as T;
}

function latestRunFor(ticketId: string): Run | undefined {
  // runs arrive ordered by created_at DESC from the API
  return runs.find((r) => r.ticket_id === ticketId);
}

function columnFor(ticket: Ticket): string {
  const run = latestRunFor(ticket.id);
  if (!run) return 'backlog';
  if (run.state === 'ready') return 'ready';
  if (run.state === 'queued' || run.state === 'running') return 'running';
  if (run.state === 'verifying') return 'verifying';
  if (run.state === 'pr_ready') return 'pr_ready';
  if (run.state === 'failed') return 'failed';
  return 'blocked';
}

function formatElapsed(run: Run): string {
  const start = run.started_at ? Date.parse(run.started_at) : NaN;
  if (!Number.isFinite(start)) return '—';
  const end = run.finished_at ? Date.parse(run.finished_at) : Date.now();
  const secs = Math.max(0, Math.floor((end - start) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function makeCard(ticket: Ticket): HTMLElement {
  const run = latestRunFor(ticket.id);
  const card = document.createElement('div');
  card.className = 'card';
  card.dataset['ticketId'] = ticket.id;
  if (run) card.dataset['runId'] = run.id;

  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = `${ticket.title}`;
  card.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const line = (label: string, value: string): HTMLElement => {
    const d = document.createElement('div');
    d.textContent = `${label}: ${value}`;
    return d;
  };
  meta.appendChild(line('ticket', ticket.id));
  meta.appendChild(line('repo', ticket.repo_url));
  meta.appendChild(line('rama', ticket.target_branch));
  meta.appendChild(line('agente', ticket.model ? `${ticket.agent} · ${ticket.model}` : ticket.agent));
  if (run) {
    const time = line('tiempo', formatElapsed(run));
    time.classList.add('elapsed');
    meta.appendChild(time);
    meta.appendChild(line('coste', `$${run.cost_usd.toFixed(2)}`));
  } else {
    meta.appendChild(line('presupuesto', `$${ticket.budget_usd.toFixed(2)}`));
    meta.appendChild(line('timeout', `${ticket.timeout_minutes} min`));
  }
  card.appendChild(meta);

  if (run) {
    const step = document.createElement('div');
    step.className = 'step';
    step.textContent = `paso: ${STATE_LABELS[run.state]}${run.failure_reason ? ` (${run.failure_reason})` : ''}`;
    if (run.state === 'failed' || run.state === 'blocked') step.classList.add('failed');
    if (run.state === 'queued') step.classList.add('queued');
    card.appendChild(step);

    const actions = document.createElement('div');
    actions.className = 'actions';

    if (run.state === 'running' || run.state === 'verifying' || run.state === 'blocked') {
      const attachBtn = document.createElement('button');
      attachBtn.type = 'button';
      attachBtn.textContent = 'Attach';
      attachBtn.addEventListener('click', () => void showAttach(card, run.id));
      actions.appendChild(attachBtn);
    }
    card.appendChild(actions);
  } else {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'sin run';
    card.appendChild(hint);
  }

  // Only Ready cards are draggable; starting only happens on drop with confirmation.
  if (run && run.state === 'ready') {
    card.classList.add('draggable');
    card.draggable = true;
    card.addEventListener('dragstart', (ev: DragEvent) => {
      if (ev.dataTransfer) {
        ev.dataTransfer.setData('text/plain', ticket.id);
        ev.dataTransfer.effectAllowed = 'move';
      }
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
  }

  return card;
}

// attach-command:begin (pure functions; tests extract the code between these two
// markers and run it under node to check the built command)

// POSIX single-quote shell quoting: the result is one safe word whatever the value holds.
function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface AttachInfo {
  runId: string;
  host: string;
  port: number;
  user: string;
  privateKeyPath: string;
}

// Plain ssh shell with the run key, paths quoted (P0 manual check).
function buildPlainSshCommand(info: AttachInfo): string {
  return (
    `ssh -i ${shq(info.privateKeyPath)} -p ${sanitizedPort(info.port)}` +
    ` -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new` +
    ` ${shq(info.user)}@${shq(info.host)}`
  );
}

// The mechanism P0 verified in spike/run-spike.sh: herdr --remote does not accept ssh
// options on its target (it rejects targets starting with '-'), so the run key reaches
// ssh through an ssh_config stanza with IdentityFile + IdentitiesOnly, an ssh shim on
// PATH that adds -F, and an isolated HOME/XDG/TMPDIR so the user's ~/.ssh, ~/.config/herdr
// and /tmp stay untouched. Every copyable line works as copied; $d is created at runtime.
function buildAttachCommand(info: AttachInfo): string {
  const port = sanitizedPort(info.port);
  const alias = `bond-run-${String(info.runId).replace(/[^A-Za-z0-9]/g, '-')}`;
  const cfgFormat =
    `'Host %s\\n  HostName "%s"\\n  Port %s\\n  User "%s"\\n  IdentityFile "%s"\\n` +
    `  IdentitiesOnly yes\\n  UserKnownHostsFile "%s"\\n` +
    `  StrictHostKeyChecking accept-new\\n  BatchMode yes\\n'`;
  return [
    `d=$(mktemp -d)`,
    `printf ${cfgFormat} ${shq(alias)} ${shq(info.host)} ${port} ${shq(info.user)} ${shq(info.privateKeyPath)} "$d/known_hosts" > "$d/ssh_config"`,
    `mkdir -p "$d/home/.config/herdr" "$d/tmp" && printf '[remote]\\nmanage_ssh_config = false\\n' > "$d/home/.config/herdr/config.toml"`,
    `printf '#!/bin/sh\\nexec /usr/bin/ssh -F "%s/ssh_config" "$@"\\n' "$d" > "$d/ssh" && chmod +x "$d/ssh"`,
    `env -u HERDR_ENV -u HERDR_SOCKET_PATH -u HERDR_SESSION -u HERDR_PANE_ID` +
      ` -u HERDR_WORKSPACE_ID -u HERDR_TAB_ID HOME="$d/home" XDG_CONFIG_HOME="$d/home/.config"` +
      ` XDG_STATE_HOME="$d/home/.local/state" XDG_DATA_HOME="$d/home/.local/share"` +
      ` XDG_CACHE_HOME="$d/home/.local/cache" TMPDIR="$d/tmp" PATH="$d:$PATH" herdr --remote ${alias}`,
    `# al terminar: rm -rf "$d"`,
  ].join('\n');
}

function sanitizedPort(port: number): number {
  const p = Math.trunc(Number(port));
  if (!Number.isInteger(p) || p <= 0 || p > 65535) {
    throw new Error(`invalid ssh port: ${port}`);
  }
  return p;
}
// attach-command:end

// D15/P0: show the herdr --remote command with the key file PATH from the API,
// never the key content (the API does not return it either).
async function showAttach(card: HTMLElement, runId: string): Promise<void> {
  try {
    const info = await api<SSHInfo>(`/api/v1/runs/${runId}/ssh`);
    let existing = card.querySelector('.attach');
    if (!existing) {
      existing = document.createElement('div');
      card.appendChild(existing);
    }
    if (info.port === null || !info.private_key_path) {
      existing.textContent = 'attach: sin puerto o clave SSH para este run';
      return;
    }
    const attachInfo: AttachInfo = {
      runId,
      host: info.host,
      port: info.port,
      user: info.user,
      privateKeyPath: info.private_key_path,
    };
    const cmd =
      `# shell con el run (usa la ruta de la clave, nunca la clave)\n` +
      `${buildPlainSshCommand(attachInfo)}\n\n` +
      `# adjuntar el panel herdr del run con su clave (no toca ~/.ssh ni ~/.config/herdr)\n` +
      `${buildAttachCommand(attachInfo)}`;
    existing.textContent = cmd;
    existing.classList.add('attach');
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copiar';
    copy.addEventListener('click', () => {
      if (navigator.clipboard) void navigator.clipboard.writeText(cmd);
    });
    existing.appendChild(copy);
  } catch (err: unknown) {
    alert(`Attach falló: ${(err as Error).message}`);
  }
}

function render(): void {
  boardEl.textContent = '';
  const byColumn = new Map<string, Ticket[]>();
  for (const col of COLUMNS) byColumn.set(col.key, []);
  for (const t of tickets) {
    const key = columnFor(t);
    const list = byColumn.get(key);
    if (list) list.push(t);
  }

  for (const col of COLUMNS) {
    const colEl = document.createElement('section');
    colEl.className = 'column';
    colEl.dataset['col'] = col.key;
    const h = document.createElement('h2');
    h.textContent = col.label;
    colEl.appendChild(h);
    for (const t of byColumn.get(col.key) || []) colEl.appendChild(makeCard(t));

    if (col.key === 'running') {
      // The only path that starts a run: drop a Ready card here, confirm the estimated cost.
      colEl.addEventListener('dragover', (ev: DragEvent) => {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        colEl.classList.add('drag-over');
      });
      colEl.addEventListener('dragleave', () => colEl.classList.remove('drag-over'));
      colEl.addEventListener('drop', (ev: DragEvent) => {
        ev.preventDefault();
        colEl.classList.remove('drag-over');
        const ticketId = ev.dataTransfer ? ev.dataTransfer.getData('text/plain') : '';
        if (ticketId) void startFromDrop(ticketId);
      });
    }
    boardEl.appendChild(colEl);
  }
}

function updateClocks(): void {
  for (const card of Array.from(boardEl.querySelectorAll<HTMLElement>('.card'))) {
    const runId = card.dataset['runId'];
    if (!runId) continue;
    const run = runs.find((r) => r.id === runId);
    if (!run) continue;
    const el = card.querySelector('.elapsed');
    if (el) el.textContent = `tiempo: ${formatElapsed(run)}`;
  }
}

// Called ONLY from the Running column's drop handler after an explicit confirm():
// a Ready ticket never starts on its own (D4, criterion 1).
async function startFromDrop(ticketId: string): Promise<void> {
  const ticket = tickets.find((t) => t.id === ticketId);
  if (!ticket) return;
  const run = latestRunFor(ticketId);
  if (!run || run.state !== 'ready') {
    alert('Solo se pueden arrastrar tickets cuyo run está en Ready.');
    return;
  }

  const ok = confirm(
    `¿Lanzar run de «${ticket.title}»?\n` +
      `Coste estimado: $${ticket.budget_usd.toFixed(2)} USD · ` +
      `Timeout: ${ticket.timeout_minutes} min · Agente: ${ticket.agent}`
  );
  if (!ok) return;

  try {
    const githubToken = prompt(
      'PAT de GitHub (fine-grained, solo los repos del ticket, D5) para el clon del run:'
    );
    const body: Record<string, string> = {};
    if (githubToken) body['github_token'] = githubToken;
    await api<Run>(`/api/v1/runs/${run.id}/start`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    await refresh();
  } catch (err: unknown) {
    alert(`No se pudo lanzar el run: ${(err as Error).message}`);
  }
}

async function refresh(): Promise<void> {
  const [ts, rs] = await Promise.all([
    api<Ticket[]>('/api/v1/tickets'),
    api<Run[]>('/api/v1/runs'),
  ]);
  tickets = ts;
  runs = rs;
  render();
}

function refreshSoon(): void {
  if (refreshTimer !== null) window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null;
    void refresh().catch(() => setStatus('err', 'error al refrescar'));
  }, 150);
}

function setStatus(kind: string, text: string): void {
  sseStatusEl.textContent = text;
  sseStatusEl.className = `status ${kind}`;
}

// Criterion 4: EventSource reconnects automatically; on every (re)open we resync
// the full state so nothing is lost while the stream was down.
function connectSSE(): void {
  const es = new EventSource(`/api/v1/events?token=${encodeURIComponent(TOKEN)}`);
  let everConnected = false;

  es.addEventListener('open', () => {
    setStatus('ok', 'en vivo');
    if (everConnected) refreshSoon(); // resync after an automatic reconnection
    everConnected = true;
  });
  es.addEventListener('error', () => {
    setStatus('err', 'SSE caído; reintentando…');
  });
  es.addEventListener('run.state_changed', () => refreshSoon());
  es.addEventListener('run.cost_updated', () => refreshSoon());
  es.addEventListener('agent.event', () => refreshSoon());
}

async function loadCredentials(): Promise<void> {
  try {
    const creds = await api<CredentialSummary[]>('/api/v1/settings/credentials');
    credentialsEl.textContent = '';
    for (const c of creds) {
      const row = document.createElement('div');
      row.className = 'cred-row';

      const name = document.createElement('span');
      name.textContent = c.agent;
      const badge = document.createElement('span');
      badge.className = `badge ${c.configured ? 'on' : 'off'}`;
      badge.textContent = c.configured ? `credencial${c.provider ? ` · ${c.provider}` : ''}` : 'sin credencial';

      const provider = document.createElement('input');
      provider.placeholder = 'proveedor';
      provider.value = c.provider || '';
      provider.dataset['credProvider'] = c.agent;

      const configInput = document.createElement('textarea');
      configInput.placeholder = 'config JSON del agente (se guarda sustituyendo la anterior)';
      configInput.dataset['credConfig'] = c.agent;

      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = 'Guardar';
      save.addEventListener('click', async () => {
        const configJson = configInput.value.trim();
        if (!configJson) {
          alert('La config no puede estar vacía.');
          return;
        }
        try {
          await api(`/api/v1/settings/credentials/${c.agent}`, {
            method: 'PUT',
            body: JSON.stringify({ config_json: configJson, provider: provider.value.trim() || undefined }),
          });
          await loadCredentials();
        } catch (err: unknown) {
          alert(`No se pudo guardar: ${(err as Error).message}`);
        }
      });

      row.append(name, badge, provider, configInput, save);
      credentialsEl.appendChild(row);
    }
  } catch (err: unknown) {
    credentialsEl.textContent = `No se pudieron leer las credenciales: ${(err as Error).message}`;
  }
}

btnSettings.addEventListener('click', () => {
  settingsEl.hidden = !settingsEl.hidden;
  if (!settingsEl.hidden) void loadCredentials();
});

// Criterion 7: rebuild the runner image; credentials are never part of the image (D7).
btnRebuild.addEventListener('click', async () => {
  const ok = confirm('¿Reconstruir la imagen del runner?\nNo toca las credenciales de los agentes.');
  if (!ok) return;
  rebuildStatusEl.textContent = 'reconstruyendo…';
  rebuildStatusEl.className = 'status';
  try {
    const res = await api<Record<string, unknown>>('/api/v1/system/rebuild', { method: 'POST' });
    rebuildStatusEl.textContent = `hecho: ${String(res['image'] || '')}`;
    rebuildStatusEl.className = 'status ok';
  } catch (err: unknown) {
    rebuildStatusEl.textContent = `error: ${(err as Error).message}`;
    rebuildStatusEl.className = 'status err';
  }
});

connectSSE();
void refresh().catch((err: unknown) => setStatus('err', `error al cargar: ${(err as Error).message}`));
window.setInterval(updateClocks, 1000);
