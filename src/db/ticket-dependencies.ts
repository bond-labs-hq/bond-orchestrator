import type { DatabaseSync } from 'node:sqlite';

// A single SELECT also gives the board a consistent snapshot of edges and approvals.
export const ticketSelect = `SELECT t.*,
  (SELECT json_group_array(prerequisite_id) FROM ticket_dependencies WHERE ticket_id = t.id) AS depends_on,
  EXISTS(SELECT 1 FROM ticket_deliveries WHERE ticket_id = t.id) AS delivery_accepted
  FROM tickets t`;

// Both a new ticket and a Kanvas import can change multiple rows. Never expose a
// partially edited graph, including when a later row fails validation.
export function atomic<T>(db: DatabaseSync, write: () => T): T {
  db.exec('SAVEPOINT ticket_graph');
  try {
    const result = write();
    db.exec('RELEASE ticket_graph');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO ticket_graph; RELEASE ticket_graph');
    throw error;
  }
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id) || new Set(value).size !== value.length) {
    throw new Error('Expected distinct ticket IDs');
  }
  return value;
}

export function replaceDependencies(db: DatabaseSync, changes: unknown): void {
  if (!Array.isArray(changes) || !changes.length) throw new Error('Expected dependency changes');
  ids(changes.map(item => item?.ticket_id));
  const select = db.prepare(ticketSelect + ' WHERE t.id = ?');
  const remove = db.prepare('DELETE FROM ticket_dependencies WHERE ticket_id = ?');
  const insert = db.prepare('INSERT INTO ticket_dependencies (ticket_id, prerequisite_id) VALUES (?, ?)');
  for (const change of changes) {
    const id = change.ticket_id;
    const row = select.get(id);
    if (!row) throw new Error('Unknown ticket');
    const before = ids(change.expected);
    const current: string[] = JSON.parse(String(row.depends_on));
    if (before.length !== current.length || before.some(key => !current.includes(key))) {
      throw new Error('Dependencies changed. Reload the ticket and retry.');
    }
    const next = ids(change.depends_on);
    // Removing a link is always possible, even for an archived ticket.
    if (row.status !== 'ready' && row.status !== 'failed' && next.some(key => !current.includes(key))) {
      throw new Error('Only ready or failed tickets can acquire new prerequisites');
    }
    remove.run(id);
    for (const key of next) {
      if (key === id) throw new Error('A ticket cannot depend on itself');
      if (!select.get(key)) throw new Error('Unknown prerequisite');
      insert.run(id, key);
    }
  }
  validateGraph(db);
}

// Check the final graph, not transient states half way through a batch.
// Kahn's algorithm avoids recursion limits. A single-repo ticket may join a
// hub but cannot bridge two distinct hubs, even through intermediate tickets.
function validateGraph(db: DatabaseSync): void {
  const edges = db.prepare('SELECT ticket_id, prerequisite_id FROM ticket_dependencies').all();
  const neighbors = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  const degree = new Map<string, number>();
  for (const edge of edges) {
    const a = String(edge.prerequisite_id), b = String(edge.ticket_id);
    for (const id of [a, b]) {
      if (!neighbors.has(id)) neighbors.set(id, []);
    }
    neighbors.get(a)!.push(b);
    neighbors.get(b)!.push(a);
    if (!downstream.has(a)) downstream.set(a, []);
    downstream.get(a)!.push(b);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }
  const queue = [...neighbors.keys()].filter(id => !degree.has(id));
  for (const id of queue) {
    for (const child of downstream.get(id) ?? []) {
      const remaining = degree.get(child)! - 1;
      degree.set(child, remaining);
      if (!remaining) queue.push(child);
    }
  }
  if (queue.length !== neighbors.size) throw new Error('Dependency cycle');
  const hubs = new Map(db.prepare('SELECT id, hub_url FROM tickets WHERE hub_url IS NOT NULL').all()
    .map(row => [String(row.id), String(row.hub_url).toLowerCase().replace(/\.git$/, '')]));
  const seen = new Set<string>();
  for (const root of neighbors.keys()) {
    if (seen.has(root)) continue;
    const component = [root];
    seen.add(root);
    let hub: string | undefined;
    for (const id of component) {
      const url = hubs.get(id);
      if (url && hub && hub !== url) throw new Error('Dependencies cannot connect different hubs');
      hub ??= url;
      for (const neighbor of neighbors.get(id)!) {
        if (!seen.has(neighbor)) {
          seen.add(neighbor);
          component.push(neighbor);
        }
      }
    }
  }
}
