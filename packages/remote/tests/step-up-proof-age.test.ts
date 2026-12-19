import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

// `REMOTE_MAX_STEP_UP_PROOF_AGE` through the shipped composition. Every value
// here differs from 300, the default of the auth library and of the broker's
// own check, so a setting that stops at the parser fails each case.

test('a grant lives exactly as long as the configured proof age', async (t) => {
  const live = await liveRuntime(t, { REMOTE_MAX_STEP_UP_PROOF_AGE: '120' });
  await workstation(t, live, ['sess-1']);
  const page = await tab(t, live, 'sess-1');
  const { id, location } = await page.startCeremony();
  assert.equal((await live.request(live.provider.approve(location, live.clock.now()))).status, 303);
  page.acquire(id);
  const { grantExpiresAtMs } = await page.received.next('conn.state', (frame) => frame.controlGrant === true);
  assert.equal(Number(grantExpiresAtMs) - live.clock.now(), 120_000);
  assert.equal((await page.received.next('term.ctl.state')).state, 'granted');
});

test('a passkey older than the configured proof age mints no proof', async (t) => {
  const live = await liveRuntime(t, { REMOTE_MAX_STEP_UP_PROOF_AGE: '60' });
  await workstation(t, live, ['sess-1']);
  const page = await tab(t, live, 'sess-1');
  const { id, location } = await page.startCeremony();
  const callback = live.provider.approve(location, live.clock.now());
  await live.pass(61_000);
  const late = await live.request(callback);
  assert.equal(late.status, 401);
  assert.match(await late.text(), /step_up_expired/u);
  assert.equal((await page.retry(id)).state, 'step-up-pending', 'nothing was granted');
});

test('the broker refuses a proof whose passkey outlived the configured age before it was spent', async (t) => {
  const live = await liveRuntime(t, { REMOTE_MAX_STEP_UP_PROOF_AGE: '60' });
  await workstation(t, live, ['sess-1']);
  const page = await tab(t, live, 'sess-1');
  const { id, location } = await page.startCeremony();
  const callback = live.provider.approve(location, live.clock.now());
  // The proof is minted 40 s after the passkey, then presented 30 s later: the
  // proof itself is 30 s old, the authentication behind it 70 s.
  await live.pass(40_000);
  assert.equal((await live.request(callback)).status, 303);
  await live.pass(30_000);
  const verdict = await page.retry(id);
  assert.equal(verdict.state, 'refused-step-up-required');
  assert.equal(verdict.reason, 'step-up-expired');
});
