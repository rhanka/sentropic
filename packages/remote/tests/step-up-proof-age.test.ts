import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

// `REMOTE_MAX_STEP_UP_PROOF_AGE` through the shipped composition. Routine
// control no longer spends a step-up proof, so the configured proof age
// cannot bound it: the grant follows the site session. (The age bound itself
// still governs recovery proofs, through the gate unit tests.)

test('the configured proof age does not bound the control the sign-in opened', async (t) => {
  const live = await liveRuntime(t, { REMOTE_MAX_STEP_UP_PROOF_AGE: '120' });
  const station = await workstation(t, live, ['sess-1']);
  const page = await tab(t, live, 'sess-1');
  page.acquire();
  const { grantExpiresAtMs } = await page.received.next('conn.state', (frame) => frame.controlGrant === true);
  assert.ok(Number(grantExpiresAtMs) - live.clock.now() > 7 * 3_600_000, 'the site session bounds it');
  assert.equal((await page.received.next('term.ctl.state')).state, 'granted');
  await live.pass(150_000);
  page.type(1, 1);
  assert.equal((await station.next('term.in')).inSeq, 1, 'typing goes on past the proof age');
  page.acquire();
  assert.equal((await page.received.next('term.ctl.state')).state, 'refused-held');
});
