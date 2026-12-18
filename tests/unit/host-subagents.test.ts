import { it } from 'node:test';
import assert from 'node:assert/strict';
import { hostSubAgentTerminals } from '../../src/core/orchestrator.ts';

const RUN = { id: 'run-1', hc_terminal: 't1c' };
const ROOTS = ['/home/u/proy', '/home/u/.herdr/worktrees/proy-abc/plan-x'];

const term = (address: string, extra: Record<string, unknown> = {}) => ({
  address,
  ...extra,
});

it('hostSubAgentTerminals: picks worktree sub-agents and run-labelled terminals', () => {
  const listed = [
    // The run's own main terminal: out (it is the orchestrator row).
    term('t1c', { cwd: '/home/u/proy', state: 'live', labels: { 'bond.run': 'run-1' } }),
    // A sub-agent in a herdr worktree of the ticket folder: in.
    term('t1f', {
      cwd: '/home/u/.herdr/worktrees/proy-abc/plan-x',
      state: 'live',
      labels: { 'bond.branch': 'plan/x' },
    }),
    // A terminal anywhere else: out.
    term('t9', { cwd: '/home/u', state: 'live' }),
  ];
  const picked = hostSubAgentTerminals(listed, RUN, ROOTS);
  assert.deepEqual(picked.map((t) => t.address), ['t1f']);
});

it('hostSubAgentTerminals: run label wins over cwd, other runs and dead terminals are out', () => {
  const listed = [
    // Labelled with this run but outside the folder (still the run's agent): in.
    term('t2a', { cwd: '/tmp', state: 'live', labels: { 'bond.run': 'run-1' } }),
    // Labelled with another run: out even inside the folder.
    term('t2b', { cwd: '/home/u/proy', state: 'live', labels: { 'bond.run': 'run-2' } }),
    // Dead terminal inside the folder: out (closed-agents surfaces it).
    term('t2c', {
      cwd: '/home/u/proy/sub',
      state: 'finished',
      exit_code: 1,
    }),
    // No cwd, no label: out.
    term('t2d', { state: 'live' }),
  ];
  const picked = hostSubAgentTerminals(listed, RUN, ROOTS);
  assert.deepEqual(picked.map((t) => t.address), ['t2a']);
});

it('hostSubAgentTerminals: a subdirectory of the folder counts, a prefix of the name does not', () => {
  const listed = [
    term('t3a', { cwd: '/home/u/proy/src', state: 'live' }),
    term('t3b', { cwd: '/home/u/proyecto', state: 'live' }),
    term('t3c', { cwd: '/home/u/proy', state: 'live' }),
  ];
  const picked = hostSubAgentTerminals(listed, RUN, ROOTS);
  assert.deepEqual(picked.map((t) => t.address), ['t3a', 't3c']);
});

it('hostSubAgentTerminals keeps children of Gru after they change directories', () => {
  const listed = [
    term('t1a', { parent: RUN.hc_terminal, cwd: '/tmp' }),
    term('t1b', { parent: RUN.hc_terminal, labels: { 'bond.run': 'other' } }),
    term('t1d', { parent: 'other', cwd: '/tmp' }),
  ];
  assert.deepEqual(hostSubAgentTerminals(listed, RUN, ROOTS).map((t) => t.address), ['t1a']);
});
