import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Ticket, CreateTicketInput, RunState } from '../types.ts';

export class TicketRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: CreateTicketInput): Ticket {
    const id = input.id || `ticket-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const baseBranch = input.base_branch || 'main';
    const targetBranch = input.target_branch || `feat/${id}`;
    const budgetUsd = input.budget_usd !== undefined ? input.budget_usd : 1.0;
    const timeoutMinutes = input.timeout_minutes !== undefined ? input.timeout_minutes : 20;
    const agent = input.agent || 'pi';
    const status: RunState = 'ready';

    const stmt = this.db.prepare(`
      INSERT INTO tickets (
        id, title, description, repo_url, base_branch, target_branch,
        budget_usd, timeout_minutes, agent, model, prompt, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      input.title,
      input.description || null,
      input.repo_url,
      baseBranch,
      targetBranch,
      budgetUsd,
      timeoutMinutes,
      agent,
      input.model || null,
      input.prompt || null,
      status,
      now,
      now
    );

    return this.get(id)!;
  }

  get(id: string): Ticket | null {
    const stmt = this.db.prepare('SELECT * FROM tickets WHERE id = ?');
    const row = stmt.get(id) as unknown as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRow(row);
  }

  list(): Ticket[] {
    const stmt = this.db.prepare('SELECT * FROM tickets ORDER BY created_at DESC');
    const rows = stmt.all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  updateStatus(id: string, status: RunState): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?');
    stmt.run(status, now, id);
  }

  update(id: string, updates: Partial<Ticket>): Ticket | null {
    const existing = this.get(id);
    if (!existing) return null;

    const merged = { ...existing, ...updates, updated_at: new Date().toISOString() };
    const stmt = this.db.prepare(`
      UPDATE tickets SET
        title = ?, description = ?, repo_url = ?, base_branch = ?, target_branch = ?,
        budget_usd = ?, timeout_minutes = ?, agent = ?, model = ?, prompt = ?,
        status = ?, updated_at = ?
      WHERE id = ?
    `);

    stmt.run(
      merged.title,
      merged.description || null,
      merged.repo_url,
      merged.base_branch,
      merged.target_branch,
      merged.budget_usd,
      merged.timeout_minutes,
      merged.agent,
      merged.model || null,
      merged.prompt || null,
      merged.status,
      merged.updated_at,
      id
    );

    return this.get(id);
  }

  delete(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM tickets WHERE id = ?');
    const res = stmt.run(id);
    return res.changes > 0;
  }

  private mapRow(row: Record<string, unknown>): Ticket {
    return {
      id: String(row.id),
      title: String(row.title),
      description: row.description ? String(row.description) : undefined,
      repo_url: String(row.repo_url),
      base_branch: String(row.base_branch),
      target_branch: String(row.target_branch),
      budget_usd: Number(row.budget_usd),
      timeout_minutes: Number(row.timeout_minutes),
      agent: String(row.agent),
      model: row.model ? String(row.model) : undefined,
      prompt: row.prompt ? String(row.prompt) : undefined,
      status: row.status as RunState,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}
