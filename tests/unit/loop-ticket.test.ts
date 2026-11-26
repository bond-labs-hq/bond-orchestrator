// LOOP P1 (issue #2): the ticket's «Modo loop» end to end, without behaviour yet: stored and
// validated (hub only, D7), the Ajustes defaults, the API and the new-ticket form.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';

const HUB = { title: 'h', hub_url: 'https://github.com/o/hub.git', target_branch: 'feat/x' };
const SINGLE = { title: 's', repo_url: 'https://github.com/o/r.git' };

function repos() {
  const db = initDatabase(':memory:');
  return { tickets: new TicketRepository(db), settings: new SettingsRepository(db) };
}

describe('the ticket’s loop (LOOP P1)', () => {
  it('is off by default, with Ajustes’ iterations ready', () => {
    const { tickets } = repos();
    assert.deepStrictEqual(tickets.create(SINGLE).loop, { enabled: false, max_iterations: 10 });
    assert.deepStrictEqual(tickets.create(HUB).loop, { enabled: false, max_iterations: 10 });
  });

  it('a hub ticket takes it: default iterations, explicit ones, or no limit (null)', () => {
    const { tickets } = repos();
    assert.deepStrictEqual(tickets.create({ ...HUB, loop: { enabled: true } }).loop, { enabled: true, max_iterations: 10 });
    assert.deepStrictEqual(tickets.create({ ...HUB, loop: { enabled: true, max_iterations: 25 } }).loop, { enabled: true, max_iterations: 25 });
    assert.deepStrictEqual(tickets.create({ ...HUB, loop: { enabled: true, max_iterations: null } }).loop, { enabled: true, max_iterations: null });
  });

  it('only on hub tickets (v1, D7), and validated', () => {
    const { tickets } = repos();
    assert.throws(() => tickets.create({ ...SINGLE, loop: { enabled: true } }), /solo está disponible en tickets de hub/);
    for (const bad of [{ enabled: 'sí' }, { enabled: true, max_iterations: 0 }, { enabled: true, max_iterations: 1001 }, { enabled: true, max_iterations: 2.5 }, 'on', [true]]) {
      assert.throws(() => tickets.create({ ...HUB, loop: bad as never }), /loop/, JSON.stringify(bad));
    }
    // Off on a single-repo ticket is fine.
    assert.strictEqual(tickets.create({ ...SINGLE, loop: { enabled: false } }).loop!.enabled, false);
  });

  it('updates keep what is not given, and a ticket that stops being a hub loses its loop', () => {
    const { tickets } = repos();
    const t = tickets.create({ ...HUB, loop: { enabled: true, max_iterations: 7 } });
    assert.deepStrictEqual(tickets.update(t.id, { title: 'h2' })!.loop, { enabled: true, max_iterations: 7 });
    assert.deepStrictEqual(tickets.update(t.id, { loop: { enabled: true, max_iterations: null } })!.loop, { enabled: true, max_iterations: null });
    assert.deepStrictEqual(tickets.update(t.id, { loop: { enabled: false } })!.loop, { enabled: false, max_iterations: null });
    assert.throws(() => tickets.update(tickets.create(SINGLE).id, { loop: { enabled: true } }), /tickets de hub/);
  });

  it('Ajustes’ defaults: validated, and the next new loop takes them', () => {
    const { tickets, settings } = repos();
    assert.deepStrictEqual(settings.getLoopDefaults(), { max_iterations: 10, stall_iterations: 3 });
    assert.deepStrictEqual(settings.saveLoopDefaults({ max_iterations: 20, stall_iterations: 2 }), { max_iterations: 20, stall_iterations: 2 });
    assert.deepStrictEqual(tickets.create({ ...HUB, loop: { enabled: true } }).loop, { enabled: true, max_iterations: 20 });
    for (const bad of [{ max_iterations: 0 }, { stall_iterations: 1001 }, { max_iterations: '5' }]) {
      assert.throws(() => settings.saveLoopDefaults(bad), /must be an integer/, JSON.stringify(bad));
    }
    assert.deepStrictEqual(settings.saveLoopDefaults({ stall_iterations: 4 }), { max_iterations: 20, stall_iterations: 4 }, 'partial save');
  });
});

describe('«Modo loop» in the new-ticket form (LOOP P1)', () => {
  it('sends loop only when ticked, on a hub, with its iterations or «sin límite»', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    const hub = { title: 't', agent: 'pi', budget: '1', timeout: '0', mode: 'hub', hub: 'https://github.com/o/hub' };
    const repo = { title: 't', agent: 'pi', budget: '1', timeout: '0', mode: 'repo', repo: 'https://github.com/o/r.git' };
    assert.strictEqual(board.validateNewTicket(hub).body.loop, undefined, 'unticked: not sent');
    assert.deepStrictEqual(board.validateNewTicket({ ...hub, loop: true, loop_max: '12' }).body.loop, { enabled: true, max_iterations: 12 });
    assert.deepStrictEqual(board.validateNewTicket({ ...hub, loop: true, loop_max: 'x', loop_unlimited: true }).body.loop, { enabled: true, max_iterations: null });
    assert.match(board.validateNewTicket({ ...hub, loop: true, loop_max: '0' }).errors.loop, /de 1 a 1000/);
    assert.match(board.validateNewTicket({ ...repo, loop: true, loop_max: '5' }).errors.loop, /tickets de hub/);
    assert.deepStrictEqual(board.validateNewTicket({ ...repo, kind: 'pr', source_pr_url: 'https://github.com/o/hub/pull/1', is_hub: true, loop: true, loop_max: '3' }).body.loop, { enabled: true, max_iterations: 3 });
  });
});
