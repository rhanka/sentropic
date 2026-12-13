// RM-E2 N1/N2/B4/M1: the step-up proof is bound to the RP client this
// authority serves (at mint AND at consumption, never to its own persisted
// copy), its authentication is bound to the verified issuance instant the
// trusted adapter recorded, freshness and expiry are revalidated inside the
// authorizing transaction, and a genuine trusted site-login mint approves.
import { describe, expect, it } from 'vitest';
import {
  SESSION, SITE_CLIENT_ID, T0_ISO, USER_ID, enrolNode, makeAssurance, makeAuthority,
  makeKey, makeProof, makeStore, mintProof, openCeremony,
} from './enrolment-testkit.js';
import {
  ENROL_APPROVE_PURPOSE, OWNER_STEP_UP_ACR, OWNER_STEP_UP_AMR,
  enrolApproveTargetId, mintOwnerStepUpProof,
} from '../../src/node-enrolment/index.js';

describe('RM-E2 proof client binding (N1/B4)', () => {
  it('refuses a proof issued for another RP client at mint and at consumption', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    // A second site on the same store: its tokens are issued to another client.
    const otherSite = await makeAuthority({ sharedStore: shared, ownerClientId: 'sentropic-pages' });
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const foreign = makeProof(fixture, {
        targetId: opened.ceremonyRef, client: 'sentropic-pages', jti: 'jti-foreign-client',
      });
      // Mint side: this authority never mints for a foreign RP client.
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: foreign,
        assurance: makeAssurance(),
        issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: false, code: 'step-up-client-mismatch' });
      // Consumption side: a genuine mint of the OTHER site is refused here even
      // though it matches its own persisted row field for field.
      const genuine = await mintProof(otherSite, {
        targetId: opened.ceremonyRef, client: 'sentropic-pages', jti: 'jti-foreign-valid',
      });
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: genuine,
      })).toEqual({ ok: false, code: 'step-up-client-mismatch' });
      expect((await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-1',
      }))).toBeNull();
    } finally {
      otherSite.close();
      fixture.close();
    }
  });
});

describe('RM-E2 authentication freshness against verified issuance (N2)', () => {
  it('refuses an authentication more than 5 s before the issuance it rides on', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const register = (authTimeOffsetSec: number, issuedAt: string) => (
        fixture.authority.registerMintedStepUpProof({
          proof: makeProof(fixture, {
            targetId: opened.ceremonyRef,
            authTime: fixture.clock.nowSec() + authTimeOffsetSec,
            jti: `jti-issuance-${authTimeOffsetSec}-${issuedAt}`,
          }),
          assurance: makeAssurance(),
          issuedAt,
        })
      );
      const nowIso = fixture.clock.nowIso();
      // 6 s before issuance: the retained skew bound refuses it.
      expect(await register(-6, nowIso)).toEqual({ ok: false, code: 'step-up-auth-time-invalid' });
      // Exactly 5 s before issuance is inside the inter-pod skew.
      expect((await register(-5, nowIso)).ok).toBe(true);
      // Issuance metadata is authoritative only when it is itself current.
      const futureIso = new Date(Date.parse(nowIso) + 6_000).toISOString();
      expect(await register(0, futureIso)).toEqual({ ok: false, code: 'step-up-issued-at-invalid' });
      const staleIso = new Date(Date.parse(nowIso) - 301_000).toISOString();
      expect(await register(0, staleIso)).toEqual({ ok: false, code: 'step-up-proof-expired' });
      expect(await register(0, 'not-an-instant')).toEqual({ ok: false, code: 'step-up-issued-at-invalid' });
    } finally {
      fixture.close();
    }
  });

  it('revalidates expiry inside the authorizing transaction', async () => {
    const fixture = await makeAuthority({
      // A slow transaction: the clock moves past the proof expiry after the
      // proof was verified and before the act commits.
      decorateStore: (store, clock) => new Proxy(store, {
        get(target, property, receiver) {
          if (property !== 'transaction') {
            return Reflect.get(target, property, receiver);
          }
          return async (operation: (tx: never) => Promise<unknown>) => target.transaction(async (tx) => {
            clock.advanceMs(301_000);
            return operation(tx as never) as Promise<never>;
          });
        },
      }) as typeof store,
    });
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key, nodeId: 'node-slow' });
      const proof = await mintProof(fixture, { targetId: opened.ceremonyRef, jti: 'jti-slow-tx' });
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof,
      })).toEqual({ ok: false, code: 'step-up-proof-expired' });
      // Nothing committed: the ceremony is still pending and the jti unspent.
      expect((await fixture.authority.store.findCeremony(opened.ceremonyRef))?.status).toBe('pending');
      expect(await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-slow',
      })).toBeNull();
      expect(await fixture.authority.store.consumeStepUpJti({
        jti: proof.jti, purpose: proof.purpose, targetId: proof.targetId,
        siteSessionId: proof.siteSessionId, userId: proof.userId,
        consumedAt: fixture.clock.nowIso(), expiresAt: '2027-12-09T10:00:00.000Z',
      })).toEqual({ ok: true });
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E2 genuine trusted site-login mint (M1/B4)', () => {
  const claims = (overrides: Record<string, unknown> = {}) => ({
    sub: USER_ID,
    clientId: SITE_CLIENT_ID,
    tenantId: 'sentropic',
    siteSessionId: SESSION.siteSessionId,
    acr: OWNER_STEP_UP_ACR,
    amr: OWNER_STEP_UP_AMR,
    ...overrides,
  });

  it('mints from a verified ID token and approves an enrolment with it', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, { key: makeKey() });
      const mint = mintOwnerStepUpProof({
        claims: claims({
          authTime: fixture.clock.nowSec() - 10,
          issuedAtSec: fixture.clock.nowSec() - 10,
        }) as never,
        purpose: ENROL_APPROVE_PURPOSE,
        targetId: enrolApproveTargetId(opened.ceremonyRef),
        jti: 'jti-adapter-approved',
        nowMs: Date.parse(fixture.clock.nowIso()),
        expectedClientId: SITE_CLIENT_ID,
      });
      expect(mint.ok).toBe(true);
      if (!mint.ok) return;
      // Issuance is the verified token `iat`, never the local minting instant.
      expect(mint.issuedAt).toBe(new Date((fixture.clock.nowSec() - 10) * 1000).toISOString());
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: mint.proof, assurance: mint.assurance, issuedAt: mint.issuedAt,
      })).toEqual({ ok: true, value: { registered: true } });
      expect((await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: mint.proof,
      })).ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-1',
      });
      expect(stored?.approval.jti).toBe('jti-adapter-approved');
      expect(stored?.approval.authTime).toBe(
        new Date((fixture.clock.nowSec() - 10) * 1_000).toISOString(),
      );
    } finally {
      fixture.close();
    }
  });

  it('refuses a mint without verified token issuance metadata (N2)', () => {
    const opener = {
      purpose: ENROL_APPROVE_PURPOSE, targetId: 'cerem_adapter', jti: 'jti-adapter-iat',
      nowMs: Date.parse(T0_ISO), expectedClientId: SITE_CLIENT_ID,
    };
    const base = { authTime: Date.parse(T0_ISO) / 1000 };
    // No verified `iat`: the local minting instant vouches for nothing, so the
    // adapter must not substitute its own clock for issuance metadata.
    expect(mintOwnerStepUpProof({
      ...opener, claims: claims(base) as never,
    })).toEqual({ ok: false, code: 'step-up-issued-at-invalid' });
    // Authentication long before the token was issued is not the step-up the
    // issuance vouches for.
    expect(mintOwnerStepUpProof({
      ...opener,
      claims: claims({ authTime: base.authTime - 120, issuedAtSec: base.authTime }) as never,
    })).toEqual({ ok: false, code: 'step-up-auth-time-invalid' });
    // Issuance claimed in the future beyond the skew bound is refused.
    expect(mintOwnerStepUpProof({
      ...opener,
      claims: claims({ ...base, issuedAtSec: base.authTime + 60 }) as never,
    })).toEqual({ ok: false, code: 'step-up-issued-at-invalid' });
  });

  it('refuses a token for another RP client and a service principal', async () => {
    const opener = { purpose: ENROL_APPROVE_PURPOSE, targetId: 'cerem_adapter', jti: 'jti-adapter-x', nowMs: 1_797_000_000_000 };
    expect(mintOwnerStepUpProof({
      ...opener,
      claims: claims({ authTime: 1_796_999_990, clientId: 'another-rp' }) as never,
      expectedClientId: SITE_CLIENT_ID,
    })).toEqual({ ok: false, code: 'owner-client-mismatch' });
    // A client-credentials principal has `sub === client_id`: never a human.
    expect(mintOwnerStepUpProof({
      ...opener,
      claims: claims({ authTime: 1_796_999_990, sub: SITE_CLIENT_ID }) as never,
      expectedClientId: SITE_CLIENT_ID,
    })).toEqual({ ok: false, code: 'owner-human-session-required' });
    // A bearer credential cannot carry the passkey-fresh ACR.
    expect(mintOwnerStepUpProof({
      ...opener,
      claims: claims({ authTime: 1_796_999_990, acr: 'urn:sentropic:loa:bearer' }) as never,
      expectedClientId: SITE_CLIENT_ID,
    })).toEqual({ ok: false, code: 'step-up-assurance-refused' });
  });
});
