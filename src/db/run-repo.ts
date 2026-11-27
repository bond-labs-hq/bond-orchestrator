import type { DatabaseSync } from 'node:sqlite';
import type { LoopState } from '../core/loop.ts';
import { randomUUID } from 'node:crypto';
import { ACTIVE_TIMEOUT_STATES, type Run, type RunState, type FailureReason, type HubAnalysis, type RepoDelivery, type LoopConfig } from '../types.ts';

export class RunRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(ticketId: string, runId?: string): Run {
    const id = runId || `run-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    const state: RunState = 'ready';

    const stmt = this.db.prepare(`
      INSERT INTO runs (
        id, ticket_id, state, failure_reason, container_id, container_name,
        hc_machine, hc_terminal, cost_usd, cleanup_pending, started_at, finished_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(id, ticketId, state, null, null, null, null, null, 0.0, 0, null, null, now, now);

    return this.get(id)!;
  }

  get(id: string): Run | null {
    const stmt = this.db.prepare('SELECT * FROM runs WHERE id = ?');
    const row = stmt.get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRow(row);
  }

  list(filter?: { ticketId?: string; state?: RunState }): Run[] {
    let sql = 'SELECT * FROM runs WHERE 1=1';
    const params: string[] = [];

    if (filter?.ticketId) {
      sql += ' AND ticket_id = ?';
      params.push(filter.ticketId);
    }
    if (filter?.state) {
      sql += ' AND state = ?';
      params.push(filter.state);
    }

    sql += ' ORDER BY created_at DESC';
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  listActive(): Run[] {
    const stmt = this.db.prepare(`
      SELECT * FROM runs
      WHERE state IN ('ready', 'queued', 'analyzing', 'running', 'verifying', 'blocked', 'waiting', 'finished')
      ORDER BY created_at ASC
    `);
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  listCleanupPending(): Run[] {
    const stmt = this.db.prepare(`
      SELECT * FROM runs
      WHERE cleanup_pending = 1
      ORDER BY updated_at ASC
    `);
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  update(id: string, updates: Partial<Run>): Run | null {
    const existing = this.get(id);
    if (!existing) return null;

    const activeTime = applyActiveTimeTransition(existing, updates.state || existing.state, updates);
    const merged = {
      ...existing,
      ...updates,
      active_ms: activeTime.active_ms,
      last_active_at: activeTime.last_active_at,
      updated_at: updates.updated_at || new Date().toISOString(),
    };
    const stmt = this.db.prepare(`
      UPDATE runs SET
        state = ?, failure_reason = ?, container_id = ?, container_name = ?,
        hc_machine = ?, hc_terminal = ?, agent_override = ?, model_override = ?, resume_at = ?, resume_agent = ?, loop_state = ?, loop_iteration = ?, loop_stalls = ?, loop_config = ?, cost_usd = ?, cleanup_pending = ?,
        verify_failures = ?, pr_url = ?, pr_number = ?, hub_analysis = ?, repo_states = ?,
        active_ms = ?, last_active_at = ?,
        started_at = ?, finished_at = ?, updated_at = ?, created_at = ?
      WHERE id = ?
    `);

    stmt.run(
      merged.state,
      merged.failure_reason || null,
      merged.container_id || null,
      merged.container_name || null,
      merged.hc_machine || null,
      merged.hc_terminal || null,
      merged.agent_override || null,
      merged.model_override || null,
      merged.resume_at || null,
      merged.resume_agent || null,
      merged.loop_state || null,
      merged.loop_iteration || 0,
      merged.loop_stalls || 0,
      merged.loop_config ? JSON.stringify(merged.loop_config) : null,
      merged.cost_usd,
      merged.cleanup_pending ? 1 : 0,
      merged.verify_failures || 0,
      merged.pr_url || null,
      merged.pr_number || null,
      merged.hub_analysis ? JSON.stringify(merged.hub_analysis) : null,
      merged.repo_states ? JSON.stringify(merged.repo_states) : null,
      merged.active_ms,
      merged.last_active_at || null,
      merged.started_at || null,
      merged.finished_at || null,
      merged.updated_at,
      merged.created_at,
      id
    );

    return this.get(id);
  }

  /**
   * N2: Atomic conditional update to guard against duplicate transitions / race conditions.
   * Only updates if the run is currently in expectedOldState.
   */
  updateStateConditionally(
    id: string,
    expectedOldState: RunState,
    newState: RunState,
    updates: Partial<Run> = {}
  ): { updated: boolean; run: Run | null } {
    const existing = this.get(id);
    if (!existing || existing.state !== expectedOldState) {
      return { updated: false, run: existing };
    }

    const activeTime = applyActiveTimeTransition(existing, newState, updates);
    // LOW-5: the reason for blocked is cleared when leaving that state
    const failureReason = expectedOldState === 'blocked' && newState !== 'blocked'
      ? (updates.failure_reason !== undefined ? updates.failure_reason : null)
      : (updates.failure_reason !== undefined ? updates.failure_reason : existing.failure_reason);

    const merged = {
      ...existing,
      ...updates,
      state: newState,
      failure_reason: failureReason,
      active_ms: activeTime.active_ms,
      last_active_at: activeTime.last_active_at,
      updated_at: updates.updated_at || new Date().toISOString(),
    };
    const stmt = this.db.prepare(`
      UPDATE runs SET
        state = ?, failure_reason = ?, container_id = ?, container_name = ?,
        hc_machine = ?, hc_terminal = ?, agent_override = ?, model_override = ?, resume_at = ?, resume_agent = ?, loop_state = ?, loop_iteration = ?, loop_stalls = ?, loop_config = ?, cost_usd = ?, cleanup_pending = ?,
        verify_failures = ?, pr_url = ?, pr_number = ?, hub_analysis = ?, repo_states = ?,
        active_ms = ?, last_active_at = ?,
        started_at = ?, finished_at = ?, updated_at = ?
      WHERE id = ? AND state = ?
    `);

    const result = stmt.run(
      merged.state,
      merged.failure_reason || null,
      merged.container_id || null,
      merged.container_name || null,
      merged.hc_machine || null,
      merged.hc_terminal || null,
      merged.agent_override || null,
      merged.model_override || null,
      merged.resume_at || null,
      merged.resume_agent || null,
      merged.loop_state || null,
      merged.loop_iteration || 0,
      merged.loop_stalls || 0,
      merged.loop_config ? JSON.stringify(merged.loop_config) : null,
      merged.cost_usd,
      merged.cleanup_pending ? 1 : 0,
      merged.verify_failures || 0,
      merged.pr_url || null,
      merged.pr_number || null,
      merged.hub_analysis ? JSON.stringify(merged.hub_analysis) : null,
      merged.repo_states ? JSON.stringify(merged.repo_states) : null,
      merged.active_ms,
      merged.last_active_at || null,
      merged.started_at || null,
      merged.finished_at || null,
      merged.updated_at,
      id,
      expectedOldState
    );

    return {
      updated: result.changes > 0,
      run: this.get(id),
    };
  }

  delete(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM runs WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): Run {
    return {
      id: String(row.id),
      ticket_id: String(row.ticket_id),
      state: row.state as RunState,
      failure_reason: row.failure_reason ? (row.failure_reason as FailureReason) : undefined,
      container_id: row.container_id ? String(row.container_id) : undefined,
      container_name: row.container_name ? String(row.container_name) : undefined,
      hc_machine: row.hc_machine ? String(row.hc_machine) : undefined,
      hc_terminal: row.hc_terminal ? String(row.hc_terminal) : undefined,
      agent_override: row.agent_override ? String(row.agent_override) : undefined,
      model_override: row.model_override ? String(row.model_override) : undefined,
      resume_at: row.resume_at ? String(row.resume_at) : undefined,
      resume_agent: row.resume_agent ? String(row.resume_agent) : undefined,
      loop_state: row.loop_state ? (String(row.loop_state) as LoopState) : undefined,
      loop_iteration: Number(row.loop_iteration || 0),
      loop_stalls: Number(row.loop_stalls || 0),
      loop_config: parseLoopConfig(row.loop_config),
      cost_usd: Number(row.cost_usd),
      cleanup_pending: Boolean(row.cleanup_pending),
      verify_failures: Number(row.verify_failures || 0),
      pr_url: row.pr_url ? String(row.pr_url) : undefined,
      pr_number: row.pr_number ? Number(row.pr_number) : undefined,
      hub_analysis: parseAnalysis(row.hub_analysis),
      repo_states: parseStates(row.repo_states),
      active_ms: Number(row.active_ms || 0),
      last_active_at: row.last_active_at ? String(row.last_active_at) : undefined,
      started_at: row.started_at ? String(row.started_at) : undefined,
      finished_at: row.finished_at ? String(row.finished_at) : undefined,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}

function parseLoopConfig(raw: unknown): LoopConfig | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(String(raw)) as LoopConfig;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseAnalysis(raw: unknown): HubAnalysis | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(String(raw)) as HubAnalysis;
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.gaps) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseStates(raw: unknown): Record<string, RepoDelivery> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, RepoDelivery>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * P7: Compute active execution time across state transitions.
 * Active states: 'running', 'verifying', 'analyzing'.
 * Paused states: 'waiting', 'blocked', 'finished' (and other inactive states).
 */
function applyActiveTimeTransition(
  existing: Run,
  newState: RunState,
  updates: Partial<Run>,
  now = Date.now()
): { active_ms: number; last_active_at: string | null } {
  if (updates.active_ms !== undefined || updates.last_active_at !== undefined) {
    return {
      active_ms: updates.active_ms !== undefined ? Number(updates.active_ms) : Number(existing.active_ms || 0),
      last_active_at: updates.last_active_at !== undefined ? (updates.last_active_at || null) : (existing.last_active_at || null),
    };
  }

  const wasActive = ACTIVE_TIMEOUT_STATES.has(existing.state);
  const willBeActive = ACTIVE_TIMEOUT_STATES.has(newState);

  if (existing.state === newState) {
    if (willBeActive && updates.started_at) {
      return {
        active_ms: Number(existing.active_ms || 0),
        last_active_at: updates.started_at,
      };
    }
    if (willBeActive && !existing.last_active_at && existing.started_at) {
      return {
        active_ms: Number(existing.active_ms || 0),
        last_active_at: existing.started_at,
      };
    }
    return {
      active_ms: Number(existing.active_ms || 0),
      last_active_at: existing.last_active_at || null,
    };
  }

  // Active -> Paused
  if (wasActive && !willBeActive) {
    const start = existing.last_active_at
      ? new Date(existing.last_active_at).getTime()
      : (existing.started_at ? new Date(existing.started_at).getTime() : now);
    const delta = Math.max(0, now - start);
    return {
      active_ms: Number(existing.active_ms || 0) + delta,
      last_active_at: null,
    };
  }

  // Paused -> Active
  if (!wasActive && willBeActive) {
    return {
      active_ms: Number(existing.active_ms || 0),
      last_active_at: updates.started_at || new Date(now).toISOString(),
    };
  }

  // Active -> Active
  if (wasActive && willBeActive) {
    const start = existing.last_active_at
      ? new Date(existing.last_active_at).getTime()
      : (existing.started_at ? new Date(existing.started_at).getTime() : now);
    const delta = Math.max(0, now - start);
    return {
      active_ms: Number(existing.active_ms || 0) + delta,
      last_active_at: new Date(now).toISOString(),
    };
  }

  return {
    active_ms: Number(existing.active_ms || 0),
    last_active_at: existing.last_active_at || null,
  };
}
