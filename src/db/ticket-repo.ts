import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  validateGitHubUrl,
  isValidAgent,
  validateBranchName,
  validateVerifyCommands,
  type Ticket,
  type CreateTicketInput,
  type RunState,
} from '../types.ts';

export class TicketRepository {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: CreateTicketInput): Ticket {
    if (!input.title || typeof input.title !== 'string' || !input.title.trim()) {
      throw new Error("Ticket 'title' is required");
    }

    if (!validateGitHubUrl(input.repo_url)) {
      throw new Error(`Invalid repo_url '${input.repo_url}'. Only https://github.com/<owner>/<repo>[.git] URLs are allowed.`);
    }

    const id = input.id || `ticket-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const baseBranch = input.base_branch || 'main';
    const targetBranch = input.target_branch || `feat/${id}`;

    if (!validateBranchName(baseBranch)) {
      throw new Error(`Invalid base_branch '${baseBranch}'`);
    }

    if (!validateBranchName(targetBranch)) {
      throw new Error(`Invalid target_branch '${targetBranch}'`);
    }

    const budgetUsd = input.budget_usd !== undefined ? Number(input.budget_usd) : 1.0;
    if (isNaN(budgetUsd) || budgetUsd <= 0 || !isFinite(budgetUsd)) {
      throw new Error("Field 'budget_usd' must be a positive finite number");
    }

    const timeoutMinutes = input.timeout_minutes !== undefined ? Number(input.timeout_minutes) : 20;
    if (isNaN(timeoutMinutes) || timeoutMinutes <= 0 || !isFinite(timeoutMinutes)) {
      throw new Error("Field 'timeout_minutes' must be a positive finite number");
    }

    const agent = input.agent || 'pi';
    if (!isValidAgent(agent)) {
      throw new Error(`Invalid agent '${agent}'. Supported agents are: pi, claude, codex, opencode, copilot, crush, agy`);
    }

    const verifyCommands = input.verify_commands ?? [];
    if (!validateVerifyCommands(verifyCommands)) {
      throw new Error("Field 'verify_commands' must be an array of at most 20 non-empty strings");
    }
    if (targetBranch === baseBranch) {
      throw new Error('target_branch must differ from base_branch: a run only pushes its own branch (P4)');
    }

    const status: RunState = 'ready';

    const stmt = this.db.prepare(`
      INSERT INTO tickets (
        id, title, description, repo_url, base_branch, target_branch,
        budget_usd, timeout_minutes, agent, model, prompt, verify_commands, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      input.title.trim(),
      input.description || null,
      input.repo_url.trim(),
      baseBranch,
      targetBranch,
      budgetUsd,
      timeoutMinutes,
      agent,
      input.model || null,
      input.prompt || null,
      JSON.stringify(verifyCommands),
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

    if (updates.repo_url !== undefined && !validateGitHubUrl(updates.repo_url)) {
      throw new Error(`Invalid repo_url '${updates.repo_url}'`);
    }
    if (updates.agent !== undefined && !isValidAgent(updates.agent)) {
      throw new Error(`Invalid agent '${updates.agent}'. Supported agents are: pi, claude, codex, opencode, copilot, crush, agy`);
    }
    if (updates.target_branch !== undefined && !validateBranchName(updates.target_branch)) {
      throw new Error(`Invalid target_branch '${updates.target_branch}'`);
    }
    if (updates.base_branch !== undefined && !validateBranchName(updates.base_branch)) {
      throw new Error(`Invalid base_branch '${updates.base_branch}'`);
    }
    if (updates.verify_commands !== undefined && !validateVerifyCommands(updates.verify_commands)) {
      throw new Error("Field 'verify_commands' must be an array of at most 20 non-empty strings");
    }
    if (
      (updates.target_branch !== undefined || updates.base_branch !== undefined) &&
      (updates.target_branch ?? existing.target_branch) === (updates.base_branch ?? existing.base_branch)
    ) {
      throw new Error('target_branch must differ from base_branch: a run only pushes its own branch (P4)');
    }
    if (updates.budget_usd !== undefined) {
      const b = Number(updates.budget_usd);
      if (isNaN(b) || b <= 0 || !isFinite(b)) {
        throw new Error("Field 'budget_usd' must be a positive finite number");
      }
    }
    if (updates.timeout_minutes !== undefined) {
      const t = Number(updates.timeout_minutes);
      if (isNaN(t) || t <= 0 || !isFinite(t)) {
        throw new Error("Field 'timeout_minutes' must be a positive finite number");
      }
    }

    // Preserve status: status is managed via run lifecycle, not arbitrary ticket patch
    const merged = { ...existing, ...updates, status: existing.status, updated_at: new Date().toISOString() };
    const stmt = this.db.prepare(`
      UPDATE tickets SET
        title = ?, description = ?, repo_url = ?, base_branch = ?, target_branch = ?,
        budget_usd = ?, timeout_minutes = ?, agent = ?, model = ?, prompt = ?,
        verify_commands = ?, status = ?, updated_at = ?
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
      JSON.stringify(merged.verify_commands ?? []),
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
      verify_commands: parseVerifyCommands(row.verify_commands),
      status: row.status as RunState,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }
}

function parseVerifyCommands(raw: unknown): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return validateVerifyCommands(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
