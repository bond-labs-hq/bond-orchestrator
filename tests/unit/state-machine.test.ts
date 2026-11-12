import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  canTransition,
  validateTransition,
  InvalidStateTransitionError,
} from '../../src/core/state-machine.ts';
import type { RunState } from '../../src/types.ts';

describe('State Machine (Criterion 2)', () => {
  it('allows normal progression: ready -> queued -> running -> verifying -> pr_ready', () => {
    assert.strictEqual(canTransition('ready', 'queued'), true);
    assert.strictEqual(canTransition('queued', 'running'), true);
    assert.strictEqual(canTransition('running', 'verifying'), true);
    assert.strictEqual(canTransition('verifying', 'pr_ready'), true);

    assert.doesNotThrow(() => validateTransition('ready', 'queued'));
    assert.doesNotThrow(() => validateTransition('queued', 'running'));
    assert.doesNotThrow(() => validateTransition('running', 'verifying'));
    assert.doesNotThrow(() => validateTransition('verifying', 'pr_ready'));
  });

  it('allows failure transitions from non-terminal states', () => {
    assert.strictEqual(canTransition('ready', 'failed'), true);
    assert.strictEqual(canTransition('queued', 'failed'), true);
    assert.strictEqual(canTransition('running', 'failed'), true);
    assert.strictEqual(canTransition('verifying', 'failed'), true);
    assert.strictEqual(canTransition('blocked', 'failed'), true);
  });

  it('allows blocked state transitions from running and verifying, and unblocking back to running', () => {
    assert.strictEqual(canTransition('running', 'blocked'), true);
    assert.strictEqual(canTransition('verifying', 'blocked'), true);
    // P4: a verification failure under the limit hands the run back to the agent.
    assert.strictEqual(canTransition('verifying', 'running'), true);
    assert.strictEqual(canTransition('blocked', 'running'), true);
    assert.strictEqual(canTransition('waiting', 'running'), true);
  });

  it('P7: allows progression running -> finished -> verifying -> finished', () => {
    assert.strictEqual(canTransition('running', 'finished'), true);
    assert.strictEqual(canTransition('finished', 'verifying'), true);
    assert.strictEqual(canTransition('verifying', 'finished'), true);

    assert.doesNotThrow(() => validateTransition('running', 'finished'));
    assert.doesNotThrow(() => validateTransition('finished', 'verifying'));
    assert.doesNotThrow(() => validateTransition('verifying', 'finished'));
  });

  it('rejects invalid jumps and backward transitions (criterion 2 negative)', () => {
    const invalidPairs: [RunState, RunState][] = [
      ['ready', 'running'],
      ['ready', 'verifying'],
      ['ready', 'pr_ready'],
      ['queued', 'verifying'],
      ['queued', 'pr_ready'],
      ['verifying', 'ready'],
      ['pr_ready', 'running'],
      ['pr_ready', 'ready'],
      ['pr_ready', 'failed'],
      ['failed', 'ready'],
      ['failed', 'running'],
      ['failed', 'queued'],
    ];

    for (const [from, to] of invalidPairs) {
      assert.strictEqual(
        canTransition(from, to),
        false,
        `Expected transition from ${from} to ${to} to be rejected`
      );
      assert.throws(
        () => validateTransition(from, to),
        InvalidStateTransitionError,
        `Expected validateTransition(${from}, ${to}) to throw InvalidStateTransitionError`
      );
    }
  });
});
