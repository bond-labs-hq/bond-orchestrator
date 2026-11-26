// LOOP P0: one definition of «waiting» and «leader», for hc terminals and herdr agents.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { isHerdrAgentWaiting, isLeaderHerdrAgent, isLeaderTerminal, isTerminalWaiting } from '../../src/core/agent-waiting.ts';

describe('agent waiting and leader predicates', () => {
  it('an hc terminal waits when blocked, or idle/done after a turn (not before its first one)', () => {
    assert.strictEqual(isTerminalWaiting({ status: 'blocked' }), true);
    assert.strictEqual(isTerminalWaiting({ status: 'idle', turn: 1 }), true);
    assert.strictEqual(isTerminalWaiting({ status: 'done', turn: 3 }), true);
    assert.strictEqual(isTerminalWaiting({ status: 'idle', turn: 0 }), false);
    assert.strictEqual(isTerminalWaiting({ status: 'working', turn: 5 }), false);
    assert.strictEqual(isTerminalWaiting({ status: null }), false);
  });

  it('a herdr agent waits when blocked, asking, or idle/done after a completion', () => {
    assert.strictEqual(isHerdrAgentWaiting({ agent_status: 'blocked' }), true);
    assert.strictEqual(isHerdrAgentWaiting({ agent_status: 'working', question: '¿sigo?' }), true);
    assert.strictEqual(isHerdrAgentWaiting({ agent_status: 'idle', completion_seq: '2' }), true);
    assert.strictEqual(isHerdrAgentWaiting({ agent_status: 'idle', completion_seq: 0 }), false);
  });

  it('the leader: by name, at the hub root, or the first terminal / first pane under a generic name', () => {
    for (const name of ['gru', 'hub leader', 'hub-leader', 'leader', 'orquestador']) assert.strictEqual(isLeaderTerminal({ name }), true, name);
    assert.strictEqual(isLeaderTerminal({ name: 'kevin', cwd: '/workspace/hub/' }), true);
    assert.strictEqual(isLeaderTerminal({ name: 'kevin', address: 'm/t1' }), true);
    assert.strictEqual(isLeaderTerminal({ name: 'kevin', address: 'm/t2', cwd: '/workspace/hub/repos/a' }), false);
    assert.strictEqual(isLeaderHerdrAgent({ pane_id: 'w1:p1', name: 'pi' }), true);
    assert.strictEqual(isLeaderHerdrAgent({ pane_id: 'w1:p1', name: 'kevin' }), false);
    assert.strictEqual(isLeaderHerdrAgent({ pane_id: 'w1:p2', cwd: '/workspace/hub' }), true);
  });
});
