import { describe, expect, it } from 'vitest';

import type { SiteLoginFixture } from './__fixtures__/site-login/boot.js';
import {
  SESSION_COOKIE,
  bootSiteLogin,
  completeStepUp,
  connection,
  consumeProof,
  sessionRequest,
} from './__fixtures__/site-login/boot.js';

// RV-1148 r7 B3 (full fix): consumption is decided by the selected LIVE
// proof's jti, not by (user, purpose, targetId). After a proof is consumed for
// a target, a fresh valid step-up for the SAME target stays consumable; only
// a replay of the same jti is refused. Consumed records are TTL-pruned once
// past maxStepUpProofAge (+ skew).

const TARGET = 'target-1';

const verifyOnTarget = (fixture: SiteLoginFixture, targetId = TARGET) =>
  fixture.login.verifyStepUpProof(sessionRequest(fixture, `${SESSION_COOKIE}=${fixture.cookie}`), {
    purpose: 'operate-acquire',
    targetId,
  });

describe('r7 B3 — re-step-up for the same target after a consume', () => {
  it('consumes the fresh proof, reports it to verify, and still refuses the replay of the first jti', async () => {
    const fixture = await bootSiteLogin();

    await completeStepUp(fixture, { jti: 'su-r7-1', targetId: TARGET });
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toMatchObject({ ok: true });

    // A fresh valid step-up for the SAME target mints a new proof...
    const second = await completeStepUp(fixture, { jti: 'su-r7-2', targetId: TARGET });
    expect(second.status).toBe(303);

    // ...verify sees the live fresh proof, not the consumed older one...
    await expect(verifyOnTarget(fixture)).resolves.toMatchObject({
      ok: true,
      proof: expect.objectContaining({ jti: 'su-r7-2' }),
    });

    // ...and consuming it is ok (RED before the fix: step-up-already-consumed).
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toMatchObject({
      authorization: expect.objectContaining({ jti: 'su-r7-2' }),
      ok: true,
    });

    // Replaying a consumed proof for this target is still refused on the same
    // binding, and verify reports the target as already-consumed again.
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toEqual({
      code: 'step-up-already-consumed',
      ok: false,
    });
    await expect(verifyOnTarget(fixture)).resolves.toEqual({ code: 'step-up-already-consumed', ok: false });
  });

  it('keeps the opaque step-up-required for a stolen cookie on another binding', async () => {
    const fixture = await bootSiteLogin();

    await completeStepUp(fixture, { jti: 'su-r7-3', targetId: TARGET });
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toMatchObject({ ok: true });

    // No live proof and the consumed record is bound to conn-A: another
    // binding learns nothing and gets the generic refusal.
    await expect(consumeProof(fixture, { binding: connection('conn-B'), targetId: TARGET })).resolves.toEqual({
      code: 'step-up-required',
      ok: false,
    });
    expect(fixture.login.isStepUpAuthorized(fixture.session.siteSessionId, connection('conn-B'))).toBe(false);
  });
});

describe('r7 — consumed records are TTL-pruned past maxStepUpProofAge (+ skew)', () => {
  it('forgets the consumed record once past 300 s + 5 s skew and falls back to step-up-required', async () => {
    const fixture = await bootSiteLogin(); // defaults: maxStepUpProofAgeSeconds 300, clockSkewSeconds 5

    await completeStepUp(fixture, { jti: 'su-r7-4', targetId: TARGET });
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toMatchObject({ ok: true });
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toEqual({
      code: 'step-up-already-consumed',
      ok: false,
    });

    fixture.clock.advance((300 + 5) * 1000); // exactly at the TTL: not past yet
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toEqual({
      code: 'step-up-already-consumed',
      ok: false,
    });

    fixture.clock.advance(1); // now past maxStepUpProofAge + skew: the record is pruned
    await expect(consumeProof(fixture, { targetId: TARGET })).resolves.toEqual({
      code: 'step-up-required',
      ok: false,
    });
    await expect(verifyOnTarget(fixture)).resolves.toEqual({ code: 'step-up-required', ok: false });
  });
});
