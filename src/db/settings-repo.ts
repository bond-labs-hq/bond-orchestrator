import type { DatabaseSync } from 'node:sqlite';
import type { AgentCredential } from '../types.ts';

export interface AgentCredentialSummary {
  agent: string;
  provider?: string;
  configured: boolean;
  updated_at?: string;
}

const SUPPORTED_AGENTS = ['pi', 'claude', 'codex', 'opencode', 'copilot', 'crush', 'agy'];

export class SettingsRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  setCredential(agent: string, configJson: string, provider?: string): AgentCredential {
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
    return {
      agent,
      provider,
      config_json: configJson,
      updated_at: now,
    };
  }

  getCredential(agent: string): AgentCredential | null {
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
    const cred = this.getCredential(agent);
    return {
      agent,
      provider: cred?.provider,
      configured: Boolean(cred),
      updated_at: cred?.updated_at,
    };
  }

  listSummaries(): AgentCredentialSummary[] {
    const stmt = this.db.prepare('SELECT agent, provider, updated_at FROM agent_credentials');
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    const configuredMap = new Map<string, { provider?: string; updated_at: string }>();

    for (const row of rows) {
      configuredMap.set(String(row.agent), {
        provider: row.provider ? String(row.provider) : undefined,
        updated_at: String(row.updated_at),
      });
    }

    return SUPPORTED_AGENTS.map((agent) => {
      const info = configuredMap.get(agent);
      return {
        agent,
        provider: info?.provider,
        configured: Boolean(info),
        updated_at: info?.updated_at,
      };
    });
  }
}
