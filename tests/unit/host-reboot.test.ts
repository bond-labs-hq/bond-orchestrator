import { it } from 'node:test';
import assert from 'node:assert/strict';
import { hostRebootReason, runRebootedSince } from '../../src/core/orchestrator.ts';

const MINUTE = 60_000;

it('runRebootedSince: a run active before the boot rebooted; one active after did not', () => {
  const boot = Date.parse('2026-12-10T08:00:00.000Z');
  // Last active an hour before the boot: the machine restarted under the run.
  assert.equal(runRebootedSince({ last_active_at: '2026-12-10T07:00:00.000Z' }, boot), true);
  // Last active after the boot (clock-sync slack aside): not a reboot.
  assert.equal(runRebootedSince({ last_active_at: '2026-12-10T08:05:00.000Z' }, boot), false);
  // Within the slack of the boot: not decided as a reboot (a clock sync at boot).
  assert.equal(runRebootedSince({ last_active_at: '2026-12-10T07:59:30.000Z' }, boot), false);
});

it('runRebootedSince: falls back to updated_at, and an unusable date is not a reboot', () => {
  const boot = Date.parse('2026-12-10T08:00:00.000Z');
  assert.equal(runRebootedSince({ updated_at: '2026-12-10T06:00:00.000Z' }, boot), true);
  assert.equal(runRebootedSince({ last_active_at: null, updated_at: '2026-12-10T08:30:00.000Z' }, boot), false);
  assert.equal(runRebootedSince({}, boot), false);
  assert.equal(runRebootedSince({ last_active_at: 'not a date' }, boot), false);
});

it('hostRebootReason names the relaunch and reassures about folder and sessions', () => {
  assert.match(hostRebootReason(), /se reinició/);
  assert.match(hostRebootReason(), /rearráncale el agente/);
  assert.ok(hostRebootReason().length < 200);
});

it('runRebootedSince: a run minutes before boot with a custom slack', () => {
  const boot = 1_000_000;
  assert.equal(runRebootedSince({ last_active_at: new Date(boot - 30 * MINUTE).toISOString() }, boot), true);
  assert.equal(runRebootedSince({ last_active_at: new Date(boot - 30 * 1000).toISOString() }, boot, 10 * MINUTE), false);
});