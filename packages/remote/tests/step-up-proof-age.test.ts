import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';
import { recoveryPage } from './fixtures/migration-job-pg.ts';

// `REMOTE_MAX_STEP_UP_PROOF_AGE` through the shipped composition. Routine
// control no longer spends a step-up proof, so the configured proof age
// cannot bound it: the grant follows the site session. Recovery still spends
// a proof, and the configured age applies at minting and at consumption.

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

async function stoppedSite(t: TestContext) {
  const clock = new Clock();
  const controlStateStore = new InMemoryControlStateStore({
    now: clock.now,
    initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', stateGeneration: 1 },
  });
  const live = await liveRuntime(t, { REMOTE_MAX_STEP_UP_PROOF_AGE: '60' }, undefined, { clock, controlStateStore });
  assert.equal((await live.request('/api/v1/kill', { method: 'POST' })).status, 200);
  const page = await recoveryPage(t, live, 'reactivate');
  const challenge = await page.start();
  const start = await live.request('/auth/step-up/start', {
    method: 'POST', body: new URLSearchParams({ startTicket: challenge.startTicket }),
  });
  assert.equal(start.status, 303);
  const callback = live.provider.approve(start.headers.get('location')!, live.clock.now());
  const recover = () => live.request('/api/v1/reactivate', {
    method: 'POST', body: JSON.stringify({ recoveryChallengeId: challenge.recoveryChallengeId }),
  });
  return { live, callback, recover };
}

test('a passkey older than the configured age mints no recovery proof', async (t) => {
  const { live, callback, recover } = await stoppedSite(t);
  await live.pass(61_000);
  const late = await live.request(callback);
  assert.equal(late.status, 401);
  assert.match(await late.text(), /step_up_expired/u);
  assert.equal((await recover()).status, 202, 'no recovery proof is available');
  assert.equal(live.controlState.snapshot().killed, true);
});

test('recovery refuses a fresh proof when its passkey exceeds the configured age', async (t) => {
  const { live, callback, recover } = await stoppedSite(t);
  // Mint within the gate's clock slack; the proof is 58 s old at consumption
  // while the passkey authentication is 61 s old.
  await live.pass(3_000);
  assert.equal((await live.request(callback)).status, 303);
  await live.pass(58_000);
  const verdict = await recover();
  assert.equal(verdict.status, 409);
  assert.equal((await verdict.json()).code, 'refused-state-changed');
  assert.equal(live.controlState.snapshot().killed, true);
});
