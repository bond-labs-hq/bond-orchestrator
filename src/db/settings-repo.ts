import { teamSettings } from '../core/loop-plan.ts';
import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  SUPPORTED_AGENTS,
  isValidAgent,
  validateGitHubLogin,
  validateGitHubToken,
  validateJiraSite,
  normalizeJiraSite,
  validateJiraEmail,
  validateJiraToken,
  type AgentCredential,
  type AgentCredentialSummary,
  type GitHubCredentialSummary,
  type AzureDevOpsCredentialSummary,
  type AzureLoginSummary,
  type JiraCredential,
  type JiraCredentialSummary,
  LOOP_DEFAULT_MAX_ITERATIONS,
  LOOP_DEFAULT_STALL_ITERATIONS,
  LOOP_MAX_ITERATIONS_LIMIT,
  type SupervisorSettings,
  type VigiliaSettings,
  VIGIL_INTERVAL_MIN_MIN,
  VIGIL_INTERVAL_MIN_MAX,
  VIGIL_INTERVAL_MIN_DEFAULT,
  VIGIL_MAX_ACTIONS_MIN,
  VIGIL_MAX_ACTIONS_MAX,
  VIGIL_MAX_ACTIONS_DEFAULT,
} from '../types.ts';
import { APT_PACKAGE_RE, DEFAULT_TOOLS, TOOL_IDS } from '../runner/tool-catalog.ts';

/** A `claude setup-token` token lasts one year from when it was made (stored). */
function withExpiry(summary: AgentCredentialSummary): AgentCredentialSummary {
  if (summary.agent !== 'claude' || summary.provider !== 'setup-token' || !summary.updated_at) return summary;
  const ends = new Date(summary.updated_at);
  if (Number.isNaN(ends.getTime())) return summary;
  ends.setFullYear(ends.getFullYear() + 1);
  return { ...summary, expires_at: ends.toISOString() };
}

/**
 * The account a login credential belongs to, for Ajustes (never the token): codex's ChatGPT
 * email (from the id_token's claims) and copilot's GitHub login. Null when unreadable.
 */
export function credentialAccount(agent: string, config: string | null | undefined): string | undefined {
  if (!config) return undefined;
  try {
    if (agent === 'codex') {
      const doc = JSON.parse(config) as { tokens?: { id_token?: string } };
      const payload = doc.tokens?.id_token?.split('.')[1];
      if (!payload) return undefined;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
      const profile = claims['https://api.openai.com/profile'] as { email?: unknown } | undefined;
      const email = typeof claims.email === 'string' ? claims.email : profile?.email;
      return typeof email === 'string' ? email : undefined;
    }
    if (agent === 'copilot') {
      // copilot's config.json starts with // comment lines: not strict JSON.
      const doc = JSON.parse(config.replace(/^\s*\/\/.*$/gm, '')) as { lastLoggedInUser?: { login?: unknown } };
      const login = doc.lastLoggedInUser?.login;
      return typeof login === 'string' ? login : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Issue #4 (D3): the Azure session lives in agent_credentials under this key (not an agent). */
export const AZURE_LOGIN_KEY = 'azure-login';
/** About how long the refresh token of a device-code login lasts (Entra ID: 90 days). */
export const AZURE_LOGIN_DAYS = 90;

/** What bond-app keeps of an `az login`: the two files of ~/.azure, and the default subscription. */
export interface AzureLoginDoc {
  version: 1;
  /** ~/.azure/azureProfile.json, as az wrote it (without the BOM). */
  profile: string;
  /** ~/.azure/msal_token_cache.json (the tokens: never shown, never logged). */
  msal: string;
  subscription_id: string | null;
  /** The tenants' names (az account tenant list at login), for people: ids are not. */
  tenants?: Array<{ id: string; name: string; domain: string }>;
}

type AzureProfile = { subscriptions?: Array<{ id?: unknown; name?: unknown; tenantId?: unknown; tenantDisplayName?: unknown; tenantDefaultDomain?: unknown; isDefault?: unknown; user?: { name?: unknown } }> };

/** The subscriptions of an azureProfile.json ({id, name, tenant_id, default}); [] when unreadable. */
export function azureSubscriptions(profileText: string): Array<{ id: string; name: string; tenant_id: string; tenant_name: string; default: boolean; user: string }> {
  try {
    const doc = JSON.parse(profileText.replace(/^\uFEFF/, '')) as AzureProfile;
    return (doc.subscriptions ?? [])
      .filter((s) => typeof s?.id === 'string' && s.id)
      .map((s) => ({
        id: String(s.id),
        name: typeof s.name === 'string' ? s.name : String(s.id),
        tenant_id: typeof s.tenantId === 'string' ? s.tenantId : '',
        // az writes the tenant's name and domain in its profile: what the ticket's selector shows.
        tenant_name: typeof s.tenantDisplayName === 'string' && s.tenantDisplayName
          ? s.tenantDisplayName
          : typeof s.tenantDefaultDomain === 'string' ? s.tenantDefaultDomain : '',
        default: s.isDefault === true,
        user: typeof s.user?.name === 'string' ? s.user.name : '',
      }));
  } catch {
    return [];
  }
}

/** The stored Azure session as Ajustes shows it (no tokens). */
export function azureLoginSummary(configJson: string | null | undefined, updatedAt?: string, now = Date.now()): AzureLoginSummary {
  if (!configJson) return { configured: false };
  let doc: AzureLoginDoc;
  try {
    doc = JSON.parse(configJson) as AzureLoginDoc;
  } catch {
    return { configured: false };
  }
  const names = new Map((doc.tenants ?? []).map((t) => [t.id, t.name || t.domain]));
  const subs = azureSubscriptions(doc.profile ?? '').map((x) => (x.tenant_name ? x : { ...x, tenant_name: names.get(x.tenant_id) ?? '' }));
  const chosen = subs.find((s) => s.id === doc.subscription_id) ?? subs.find((s) => s.default) ?? subs[0] ?? null;
  const out: AzureLoginSummary = {
    configured: true,
    user: chosen?.user || subs[0]?.user || undefined,
    tenant_id: chosen?.tenant_id || undefined,
    ...(chosen?.tenant_name ? { tenant_name: chosen.tenant_name } : {}),
    subscription: chosen ? { id: chosen.id, name: chosen.name } : null,
    subscriptions: subs.map((s) => ({ id: s.id, name: s.name, tenant_id: s.tenant_id, ...(s.tenant_name ? { tenant_name: s.tenant_name } : {}) })),
  };
  if (updatedAt) {
    out.updated_at = updatedAt;
    const ends = Date.parse(updatedAt) + AZURE_LOGIN_DAYS * 24 * 3600 * 1000;
    if (Number.isFinite(ends)) {
      out.expires_at = new Date(ends).toISOString();
      out.expired = ends <= now;
    }
  }
  return out;
}

/**
 * pi's models.json with every provider keyed: Ajustes never shows the saved key, so a provider
 * saved without one keeps the key it already had (same provider name), and one that never had
 * any gets "none" (pi refuses a provider without apiKey even when the server does not check).
 * Anything that is not a pi models document is returned untouched.
 */
export function keepPiKeys(previous: string | null | undefined, next: string): string {
  let doc: { providers?: Record<string, Record<string, unknown>> };
  try {
    doc = JSON.parse(next);
  } catch {
    return next;
  }
  if (!doc?.providers || typeof doc.providers !== 'object') return next;
  let old: Record<string, Record<string, unknown>> = {};
  try {
    old = (JSON.parse(previous ?? '{}') as { providers?: Record<string, Record<string, unknown>> }).providers ?? {};
  } catch {}
  let changed = false;
  for (const [name, entry] of Object.entries(doc.providers)) {
    if (!entry || typeof entry !== 'object' || (typeof entry.apiKey === 'string' && entry.apiKey.trim())) continue;
    const kept = old[name]?.apiKey;
    entry.apiKey = typeof kept === 'string' && kept.trim() ? kept : 'none';
    changed = true;
  }
  return changed ? JSON.stringify(doc, null, 2) : next;
}

export class SettingsRepository {
  private db: DatabaseSync;
  private dataDir?: string;

  constructor(db: DatabaseSync, dataDir?: string) {
    this.db = db;
    this.dataDir = dataDir;
  }

  setDataDir(dataDir: string): void {
    this.dataDir = dataDir;
  }

  private getAgySummary(): AgentCredentialSummary | null {
    if (!this.dataDir || this.dataDir === ':memory:') return null;
    const tokenPath = path.join(this.dataDir, 'antigravity-oauth-token');
    try {
      if (!fs.existsSync(tokenPath)) {
        return {
          agent: 'agy',
          configured: false,
        };
      }
      const stat = fs.statSync(tokenPath);
      const content = fs.readFileSync(tokenPath, 'utf8');
      const parsed = JSON.parse(content);
      const email = typeof parsed?.id_token_email === 'string' ? parsed.id_token_email : undefined;
      return {
        agent: 'agy',
        configured: true,
        email,
        updated_at: stat.mtime.toISOString(),
      };
    } catch {
      return {
        agent: 'agy',
        configured: false,
      };
    }
  }

  setCredential(agent: string, configJson: string, provider?: string): AgentCredential {
    if (!isValidAgent(agent)) {
      throw new Error(`Invalid agent '${agent}'. Supported agents are: ${SUPPORTED_AGENTS.join(', ')}`);
    }

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO agent_credentials (agent, provider, config_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET
        provider = excluded.provider,
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `);

    stmt.run(agent, provider || null, configJson, now);

    if (agent === 'agy' && this.dataDir && this.dataDir !== ':memory:') {
      const tokenPath = path.join(this.dataDir, 'antigravity-oauth-token');
      try {
        fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(tokenPath, configJson, { mode: 0o600 });
        fs.chmodSync(tokenPath, 0o600);
      } catch {}
    }

    return {
      agent,
      provider,
      config_json: configJson,
      updated_at: now,
    };
  }

  getCredential(agent: string): AgentCredential | null {
    if (agent === 'agy' && this.dataDir && this.dataDir !== ':memory:') {
      const tokenPath = path.join(this.dataDir, 'antigravity-oauth-token');
      try {
        if (fs.existsSync(tokenPath)) {
          const content = fs.readFileSync(tokenPath, 'utf8');
          const stat = fs.statSync(tokenPath);
          return {
            agent: 'agy',
            config_json: content,
            updated_at: stat.mtime.toISOString(),
          };
        }
      } catch {}
    }
    const stmt = this.db.prepare('SELECT * FROM agent_credentials WHERE agent = ?');
    const row = stmt.get(agent) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      agent: String(row.agent),
      provider: row.provider ? String(row.provider) : undefined,
      config_json: String(row.config_json),
      updated_at: String(row.updated_at),
    };
  }

  getSummary(agent: string): AgentCredentialSummary {
    if (agent === 'agy' && this.dataDir && this.dataDir !== ':memory:') {
      const agySummary = this.getAgySummary();
      if (agySummary) return agySummary;
    }
    const cred = this.getCredential(agent);
    const account = credentialAccount(agent, cred?.config_json);
    return withExpiry({
      agent,
      provider: cred?.provider,
      configured: Boolean(cred),
      updated_at: cred?.updated_at,
      ...(account ? { email: account } : {}),
    });
  }

  listSummaries(): AgentCredentialSummary[] {
    const agySummary = this.dataDir && this.dataDir !== ':memory:' ? this.getAgySummary() : null;
    const stmt = this.db.prepare('SELECT agent, provider, config_json, updated_at FROM agent_credentials');
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    const configuredMap = new Map<string, { provider?: string; updated_at: string; email?: string }>();

    for (const row of rows) {
      configuredMap.set(String(row.agent), {
        provider: row.provider ? String(row.provider) : undefined,
        updated_at: String(row.updated_at),
        email: credentialAccount(String(row.agent), row.config_json ? String(row.config_json) : null),
      });
    }

    return SUPPORTED_AGENTS.map((agent) => {
      if (agent === 'agy' && agySummary) {
        return agySummary;
      }
      const info = configuredMap.get(agent);
      return withExpiry({
        agent,
        provider: info?.provider,
        configured: Boolean(info),
        updated_at: info?.updated_at,
        ...(info?.email ? { email: info.email } : {}),
      });
    });
  }

  deleteCredential(agent: string): boolean {
    if (agent === 'agy' && this.dataDir && this.dataDir !== ':memory:') {
      const tokenPath = path.join(this.dataDir, 'antigravity-oauth-token');
      try {
        if (fs.existsSync(tokenPath)) {
          fs.unlinkSync(tokenPath);
        }
      } catch {}
    }
    const res = this.db.prepare('DELETE FROM agent_credentials WHERE agent = ?').run(agent);
    return res.changes > 0;
  }

  /** Issue #4: keep the Azure session of a device-code login (replaces the previous one). */
  setAzureLogin(doc: AzureLoginDoc): AzureLoginSummary {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO agent_credentials (agent, provider, config_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent) DO UPDATE SET provider = excluded.provider, config_json = excluded.config_json, updated_at = excluded.updated_at
    `).run(AZURE_LOGIN_KEY, 'device-code', JSON.stringify(doc), now);
    return azureLoginSummary(JSON.stringify(doc), now);
  }

  /** The stored Azure session (files and subscription), or null. Only for injecting it in a run. */
  getAzureLogin(): AzureLoginDoc | null {
    const row = this.db.prepare('SELECT config_json FROM agent_credentials WHERE agent = ?').get(AZURE_LOGIN_KEY) as { config_json?: string } | undefined;
    if (!row?.config_json) return null;
    try {
      return JSON.parse(String(row.config_json)) as AzureLoginDoc;
    } catch {
      return null;
    }
  }

  getAzureLoginSummary(now = Date.now()): AzureLoginSummary {
    const row = this.db.prepare('SELECT config_json, updated_at FROM agent_credentials WHERE agent = ?').get(AZURE_LOGIN_KEY) as { config_json?: string; updated_at?: string } | undefined;
    return azureLoginSummary(row?.config_json ?? null, row?.updated_at ? String(row.updated_at) : undefined, now);
  }

  /** The default subscription for the runs: one of the session's. Keeps the login's date. */
  setAzureSubscription(subscriptionId: string): AzureLoginSummary {
    const doc = this.getAzureLogin();
    if (!doc) throw new Error('No hay sesión de Azure: inicia sesión en Ajustes → Azure');
    if (!azureSubscriptions(doc.profile).some((s) => s.id === subscriptionId)) {
      throw new Error(`La suscripción '${subscriptionId}' no es de esta sesión de Azure`);
    }
    this.db.prepare('UPDATE agent_credentials SET config_json = ? WHERE agent = ?').run(JSON.stringify({ ...doc, subscription_id: subscriptionId }), AZURE_LOGIN_KEY);
    return this.getAzureLoginSummary();
  }

  /** «Cerrar sesión de Azure»: forget the session. */
  deleteAzureLogin(): boolean {
    return this.db.prepare('DELETE FROM agent_credentials WHERE agent = ?').run(AZURE_LOGIN_KEY).changes > 0;
  }

  /** D20: store (or replace) the GitHub credential taken from the user's gh session. */
  setGitHubCredential(token: string, login?: string | null): GitHubCredentialSummary {
    if (!validateGitHubToken(token)) {
      throw new Error('Invalid GitHub token format');
    }
    if (login !== undefined && login !== null && !validateGitHubLogin(login)) {
      throw new Error('Invalid GitHub login');
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO github_credential (id, token, login, updated_at) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET token = excluded.token, login = excluded.login, updated_at = excluded.updated_at
    `).run(token, login || null, now);
    return this.getGitHubSummary();
  }

  /** The stored token, for the orchestrator only (it goes to the container by stdin, D8). */
  getGitHubToken(): string | null {
    const row = this.db.prepare('SELECT token FROM github_credential WHERE id = 1').get() as
      | { token?: string }
      | undefined;
    return row?.token ? String(row.token) : null;
  }

  getGitHubSummary(): GitHubCredentialSummary {
    const row = this.db.prepare('SELECT login, updated_at FROM github_credential WHERE id = 1').get() as
      | { login?: string | null; updated_at?: string }
      | undefined;
    if (!row) return { configured: false };
    return {
      configured: true,
      login: row.login ? String(row.login) : undefined,
      updated_at: row.updated_at ? String(row.updated_at) : undefined,
    };
  }

  deleteGitHubCredential(): boolean {
    return this.db.prepare('DELETE FROM github_credential WHERE id = 1').run().changes > 0;
  }

  // --- Alta de ticket: repos favoritos (★) -------------------------------------------------

  /** The favorite repos, in the order they were added (clone URLs, GitHub or Azure). */
  getFavoriteRepos(): string[] {
    try {
      const parsed = JSON.parse(this.getSetting('favorite_repos') ?? '[]');
      return Array.isArray(parsed) ? parsed.map((u) => String(u)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  setFavoriteRepos(urls: string[]): string[] {
    const clean = [...new Set(urls.map((u) => String(u).trim()).filter(Boolean))].slice(0, 50);
    this.setSetting('favorite_repos', JSON.stringify(clean));
    return clean;
  }

  // --- Plan bond-app-azure-jira P1: Azure DevOps (Azure Repos) ---------------------------

  setAzureDevOpsCredential(orgUrl: string, pat: string, account: string | null, agentsEnabled: boolean): AzureDevOpsCredentialSummary {
    if (!/^https:\/\/dev\.azure\.com\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(orgUrl)) throw new Error('Invalid Azure DevOps organization URL');
    if (!/^[A-Za-z0-9]{20,200}$/.test(pat)) throw new Error('Invalid Azure DevOps PAT format');
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO azure_devops_credential (id, org_url, pat, account, agents_enabled, updated_at) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET org_url = excluded.org_url, pat = excluded.pat, account = excluded.account,
        agents_enabled = excluded.agents_enabled, updated_at = excluded.updated_at
    `).run(orgUrl, pat, account, agentsEnabled ? 1 : 0, now);
    return this.getAzureDevOpsSummary();
  }

  /** Only the «available to the agents» switch, keeping the PAT. */
  setAzureDevOpsAgentsEnabled(enabled: boolean): AzureDevOpsCredentialSummary {
    this.db.prepare('UPDATE azure_devops_credential SET agents_enabled = ? WHERE id = 1').run(enabled ? 1 : 0);
    return this.getAzureDevOpsSummary();
  }

  /** For the orchestrator only: clone/push (stdin), PR calls (header), agent env (0600 file). */
  getAzureDevOpsCredential(): { org_url: string; pat: string; agents_enabled: boolean } | null {
    const row = this.db.prepare('SELECT org_url, pat, agents_enabled FROM azure_devops_credential WHERE id = 1').get() as
      | { org_url?: string; pat?: string; agents_enabled?: number }
      | undefined;
    if (!row?.pat || !row.org_url) return null;
    return { org_url: String(row.org_url), pat: String(row.pat), agents_enabled: Number(row.agents_enabled ?? 1) !== 0 };
  }

  getAzureDevOpsSummary(): AzureDevOpsCredentialSummary {
    const row = this.db.prepare('SELECT org_url, account, agents_enabled, updated_at FROM azure_devops_credential WHERE id = 1').get() as
      | { org_url?: string; account?: string | null; agents_enabled?: number; updated_at?: string }
      | undefined;
    if (!row) return { configured: false };
    return {
      configured: true,
      org_url: String(row.org_url),
      ...(row.account ? { account: String(row.account) } : {}),
      agents_enabled: Number(row.agents_enabled ?? 1) !== 0,
      updated_at: row.updated_at ? String(row.updated_at) : undefined,
    };
  }

  deleteAzureDevOpsCredential(): boolean {
    return this.db.prepare('DELETE FROM azure_devops_credential WHERE id = 1').run().changes > 0;
  }

  // --- Plan bond-app-azure-jira P2: Jira Cloud credentials ---------------------------

  setJiraCredential(
    site: string,
    email: string,
    token: string,
    agentsEnabled = true,
    accountName?: string | null
  ): JiraCredentialSummary {
    if (!validateJiraSite(site)) {
      throw new Error("Invalid Jira site URL (must be https://<name>.atlassian.net)");
    }
    if (!validateJiraEmail(email)) {
      throw new Error("Invalid Jira email address");
    }
    if (!validateJiraToken(token)) {
      throw new Error("Invalid Jira API token");
    }
    const normalizedSite = normalizeJiraSite(site);
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO jira_credential (id, site, email, token, agents_enabled, account_name, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        site = excluded.site,
        email = excluded.email,
        token = excluded.token,
        agents_enabled = excluded.agents_enabled,
        account_name = excluded.account_name,
        updated_at = excluded.updated_at
    `).run(normalizedSite, email.trim(), token.trim(), agentsEnabled ? 1 : 0, accountName ?? null, now);
    return this.getJiraSummary();
  }

  getJiraCredential(): JiraCredential | null {
    const row = this.db.prepare('SELECT site, email, token, agents_enabled, account_name, updated_at FROM jira_credential WHERE id = 1').get() as
      | { site: string; email: string; token: string; agents_enabled: number; account_name?: string | null; updated_at: string }
      | undefined;
    if (!row) return null;
    return {
      site: String(row.site),
      email: String(row.email),
      token: String(row.token),
      agents_enabled: Boolean(row.agents_enabled),
      account_name: row.account_name ? String(row.account_name) : null,
      updated_at: String(row.updated_at),
    };
  }

  getJiraSummary(): JiraCredentialSummary {
    const row = this.db.prepare('SELECT site, email, agents_enabled, account_name, updated_at FROM jira_credential WHERE id = 1').get() as
      | { site: string; email: string; agents_enabled: number; account_name?: string | null; updated_at: string }
      | undefined;
    if (!row) return { configured: false };
    return {
      configured: true,
      site: String(row.site),
      email: String(row.email),
      agents_enabled: Boolean(row.agents_enabled),
      account_name: row.account_name ? String(row.account_name) : null,
      updated_at: String(row.updated_at),
    };
  }

  deleteJiraCredential(): boolean {
    return this.db.prepare('DELETE FROM jira_credential WHERE id = 1').run().changes > 0;
  }

  // --- W-P1: setup state (wizard) -----------------------------------------------------
  // A small key/value store of the orchestrator's own configuration state. Only the
  // selection and the setup_done flag live here; credentials stay in their own tables.

  /** LOOP P1 (issue #2): the loop defaults of Ajustes (a new ticket's iterations; stall rounds). */
  getLoopTeam() {
    const stored = this.getSetting('loop_team');
    return teamSettings(stored ? JSON.parse(stored) : {});
  }

  saveLoopTeam(input: unknown) {
    const team = teamSettings(input, this.getLoopTeam());
    this.setSetting('loop_team', JSON.stringify(team));
    return team;
  }

  getLoopDefaults(): { max_iterations: number; stall_iterations: number } {
    const num = (key: string, fallback: number) => {
      const v = Number(this.getSetting(key));
      return Number.isInteger(v) && v >= 1 && v <= LOOP_MAX_ITERATIONS_LIMIT ? v : fallback;
    };
    return {
      max_iterations: num('loop_default_max_iterations', LOOP_DEFAULT_MAX_ITERATIONS),
      stall_iterations: num('loop_stall_iterations', LOOP_DEFAULT_STALL_ITERATIONS),
    };
  }

  saveLoopDefaults(input: { max_iterations?: unknown; stall_iterations?: unknown }): { max_iterations: number; stall_iterations: number } {
    const check = (name: string, v: unknown) => {
      if (v === undefined) return undefined;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > LOOP_MAX_ITERATIONS_LIMIT) {
        throw new Error(`Field '${name}' must be an integer from 1 to ${LOOP_MAX_ITERATIONS_LIMIT}`);
      }
      return v;
    };
    const max = check('max_iterations', input.max_iterations);
    const stall = check('stall_iterations', input.stall_iterations);
    if (max !== undefined) this.setSetting('loop_default_max_iterations', String(max));
    if (stall !== undefined) this.setSetting('loop_stall_iterations', String(stall));
    return this.getLoopDefaults();
  }

  // --- Plan 2026-12-15-ejecucion-supervisor P0: ajustes del supervisor (Ajustes) ----------

  /**
   * Los ajustes del supervisor: on/off global, agente, modelo, (P1) el modo YOLO y
   * (P2) la vigilia nocturna. Defaults: apagado, sin agente ni modelo, yolo desactivado
   * (activación explícita), vigilia desactivada con intervalo 60 y tope 10.
   */
  getSupervisorSettings(): SupervisorSettings {
    const agent = this.getSetting('supervisor_agent');
    const model = this.getSetting('supervisor_model');
    return {
      enabled: this.getSetting('supervisor_enabled') === '1',
      agent: agent && isValidAgent(agent) ? agent : null,
      model: model ? model : null,
      yolo: this.getSetting('supervisor_yolo') === '1',
      vigilia: this.getVigiliaSettings(),
    };
  }

  /**
   * P2: los ajustes de la vigilia. Defensivo: un valor guardado fuera de rango (o ilegible)
   * cae al default en vez de romper la lectura de los ajustes.
   */
  private getVigiliaSettings(): VigiliaSettings {
    const interval = Number(this.getSetting('vigilia_interval_minutes'));
    const maxActions = Number(this.getSetting('vigilia_max_actions_per_night'));
    return {
      enabled: this.getSetting('vigilia_enabled') === '1',
      interval_minutes:
        Number.isInteger(interval) && interval >= VIGIL_INTERVAL_MIN_MIN && interval <= VIGIL_INTERVAL_MIN_MAX
          ? interval
          : VIGIL_INTERVAL_MIN_DEFAULT,
      max_actions_per_night:
        Number.isInteger(maxActions) && maxActions >= VIGIL_MAX_ACTIONS_MIN && maxActions <= VIGIL_MAX_ACTIONS_MAX
          ? maxActions
          : VIGIL_MAX_ACTIONS_DEFAULT,
    };
  }

  /**
   * Guarda (parcial) los ajustes del supervisor y devuelve los guardados. Lanza Error con un
   * mensaje claro si algún campo no vale (la API lo mapea a 400 { error }).
   * P2: `vigilia` es un objeto parcial { enabled?, interval_minutes?, max_actions_per_night? }
   * con sus rangos válidos (15–720 minutos, 1–50 acciones por noche): fuera de rango, Error.
   */
  saveSupervisorSettings(input: { enabled?: unknown; agent?: unknown; model?: unknown; yolo?: unknown; vigilia?: unknown }): SupervisorSettings {
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw new Error("Field 'enabled' must be a boolean");
    }
    if (input.agent !== undefined && input.agent !== null) {
      if (typeof input.agent !== 'string' || !isValidAgent(input.agent)) {
        throw new Error(`Field 'agent' must be one of ${SUPPORTED_AGENTS.join(', ')} or null`);
      }
    }
    let model: string | null | undefined;
    if (input.model !== undefined && input.model !== null) {
      if (typeof input.model !== 'string' || !input.model.trim() || input.model.trim().length > 200) {
        throw new Error("Field 'model' must be a non-empty string (up to 200 chars) or null");
      }
      model = input.model.trim();
    } else if (input.model === null) {
      model = null;
    }
    if (input.yolo !== undefined && typeof input.yolo !== 'boolean') {
      throw new Error("Field 'yolo' must be a boolean");
    }
    // P2: el objeto 'vigilia' (parcial) con sus rangos; se valida TODO antes de guardar nada
    // (un PUT inválido no deja ajustes a medias).
    let vigilia: { enabled?: boolean; interval_minutes?: number; max_actions_per_night?: number } | undefined;
    if (input.vigilia !== undefined) {
      if (typeof input.vigilia !== 'object' || input.vigilia === null || Array.isArray(input.vigilia)) {
        throw new Error("Field 'vigilia' must be an object");
      }
      const v = input.vigilia as Record<string, unknown>;
      vigilia = {};
      if (v.enabled !== undefined) {
        if (typeof v.enabled !== 'boolean') throw new Error("Field 'vigilia.enabled' must be a boolean");
        vigilia.enabled = v.enabled;
      }
      if (v.interval_minutes !== undefined) {
        if (!Number.isInteger(v.interval_minutes) || (v.interval_minutes as number) < VIGIL_INTERVAL_MIN_MIN || (v.interval_minutes as number) > VIGIL_INTERVAL_MIN_MAX) {
          throw new Error(`Field 'vigilia.interval_minutes' must be an integer between ${VIGIL_INTERVAL_MIN_MIN} and ${VIGIL_INTERVAL_MIN_MAX}`);
        }
        vigilia.interval_minutes = v.interval_minutes as number;
      }
      if (v.max_actions_per_night !== undefined) {
        if (!Number.isInteger(v.max_actions_per_night) || (v.max_actions_per_night as number) < VIGIL_MAX_ACTIONS_MIN || (v.max_actions_per_night as number) > VIGIL_MAX_ACTIONS_MAX) {
          throw new Error(`Field 'vigilia.max_actions_per_night' must be an integer between ${VIGIL_MAX_ACTIONS_MIN} and ${VIGIL_MAX_ACTIONS_MAX}`);
        }
        vigilia.max_actions_per_night = v.max_actions_per_night as number;
      }
    }
    if (input.enabled !== undefined) this.setSetting('supervisor_enabled', input.enabled ? '1' : '0');
    if (input.agent !== undefined) this.setSetting('supervisor_agent', input.agent === null ? '' : String(input.agent));
    if (model !== undefined) this.setSetting('supervisor_model', model === null ? '' : model);
    if (input.yolo !== undefined) this.setSetting('supervisor_yolo', input.yolo ? '1' : '0');
    if (vigilia?.enabled !== undefined) this.setSetting('vigilia_enabled', vigilia.enabled ? '1' : '0');
    if (vigilia?.interval_minutes !== undefined) this.setSetting('vigilia_interval_minutes', String(vigilia.interval_minutes));
    if (vigilia?.max_actions_per_night !== undefined) this.setSetting('vigilia_max_actions_per_night', String(vigilia.max_actions_per_night));
    return this.getSupervisorSettings();
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    return row?.value !== undefined ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, now);
  }

  /** The stored wizard state; unset means nothing selected and the wizard has not run. */
  getSetupSelection(): {
    setup_done: boolean;
    agents_selected: string[];
    suggestions_model: string | null;
    default_model: string | null;
    models: string[];
    tools_selected: string[];
    apt_extra: string[];
  } {
    const setupDone = this.getSetting('setup_done') === 'true';
    let agentsSelected: string[] = [];
    const raw = this.getSetting('agents_selected');
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) agentsSelected = parsed.map((a) => String(a));
      } catch {
        // a corrupted value reads as "nothing selected"; PUT overwrites it.
      }
    }
    // W-P4: the supi suggestions model; anything unreadable reads as «sin sugerencias».
    let suggestionsModel: string | null = null;
    const rawSug = this.getSetting('suggestions_model');
    if (rawSug !== null) {
      try {
        const parsed = JSON.parse(rawSug);
        if (typeof parsed === 'string' && parsed) suggestionsModel = parsed;
      } catch {
        // corrupt: same as unset; PUT overwrites it.
      }
    }
    // D-M1: the default working model for pi.
    let defaultModel: string | null = null;
    const rawDef = this.getSetting('default_model');
    if (rawDef !== null) {
      try {
        const parsed = JSON.parse(rawDef);
        if (typeof parsed === 'string' && parsed) defaultModel = parsed;
      } catch {
        // corrupt: same as unset; PUT overwrites it.
      }
    }
    // P3: full model ids configured for pi; corrupt or unset reads as [].
    let models: string[] = [];
    const rawModels = this.getSetting('pi_models');
    if (rawModels !== null) {
      try {
        const parsed = JSON.parse(rawModels);
        if (Array.isArray(parsed)) {
          models = parsed.map((m) => String(m).trim()).filter(Boolean);
        }
      } catch {
        // corrupt: fallback to []
      }
    }
    // Plan bond-app-ajustes-imagen P2: never chosen → the catalog's defaults; a stored list
    // (even empty: «sin herramientas») is kept as is. Unknown ids from an older catalog drop.
    let toolsSelected: string[] = [...DEFAULT_TOOLS];
    const rawTools = this.getSetting('tools_selected');
    if (rawTools !== null) {
      try {
        const parsed = JSON.parse(rawTools);
        if (Array.isArray(parsed)) toolsSelected = TOOL_IDS.filter((id) => parsed.includes(id));
      } catch {
        // corrupt: the defaults; PUT overwrites it.
      }
    }
    let aptExtra: string[] = [];
    const rawApt = this.getSetting('apt_extra');
    if (rawApt !== null) {
      try {
        const parsed = JSON.parse(rawApt);
        if (Array.isArray(parsed)) aptExtra = parsed.map((p) => String(p)).filter((p) => APT_PACKAGE_RE.test(p));
      } catch {
        // corrupt: none.
      }
    }
    return {
      setup_done: setupDone,
      agents_selected: agentsSelected,
      suggestions_model: suggestionsModel,
      default_model: defaultModel,
      models,
      tools_selected: toolsSelected,
      apt_extra: aptExtra,
    };
  }

  /** Persists only the fields given (setup_done only via an explicit write, W-P1). */
  saveSetupSelection(selection: {
    agents_selected?: string[];
    setup_done?: boolean;
    suggestions_model?: string | null;
    default_model?: string | null;
    models?: string[];
    tools_selected?: string[];
    apt_extra?: string[];
  }): void {
    if (selection.agents_selected !== undefined) {
      this.setSetting('agents_selected', JSON.stringify(selection.agents_selected));
    }
    if (selection.setup_done !== undefined) {
      this.setSetting('setup_done', selection.setup_done ? 'true' : 'false');
    }
    if (selection.suggestions_model !== undefined) {
      // stored as JSON so null and a string id are told apart; null = «sin sugerencias».
      this.setSetting('suggestions_model', JSON.stringify(selection.suggestions_model));
    }
    if (selection.default_model !== undefined) {
      this.setSetting('default_model', JSON.stringify(selection.default_model));
    }
    if (selection.models !== undefined) {
      this.setSetting('pi_models', JSON.stringify(selection.models));
    }
    if (selection.tools_selected !== undefined) {
      this.setSetting('tools_selected', JSON.stringify(selection.tools_selected));
    }
    if (selection.apt_extra !== undefined) {
      this.setSetting('apt_extra', JSON.stringify(selection.apt_extra));
    }
  }
}
