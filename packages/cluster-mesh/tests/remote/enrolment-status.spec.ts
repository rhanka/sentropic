// RM-E2 R22: POST /enrolment/v1/status is a read-only, node-key-signed
// authoritative status route. It binds a fresh never-replayed nonce and the
// exact tuple by signature, mutates nothing — not even on a cold start — and
// answers active, revoked (with revokedAt and reason) or unknown without
// leaking an oracle.
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  BINDING, SESSION, USER_ID, enrolNode, makeAuthority, makeCountedStore, makeKey, mintProof,
  type AuthorityFixture, type TestKey,
} from './enrolment-testkit.js';
import {
  createEnrolmentRouter, enrolRevokeTargetId, signEnrolmentPayload,
} from '../../src/node-enrolment/index.js';

type RecordRef = { readonly enrolmentRef: string; readonly nodeId: string };

let nonceCounter = 0;

const statusBody = (
  fixture: AuthorityFixture, key: TestKey, record: RecordRef,
  signKey: TestKey = key, overrides: Record<string, string> = {},
) => {
  nonceCounter += 1;
  const core = {
    meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
    enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
    nonce: `status-nonce-fresh-${nonceCounter}`, clientTime: fixture.clock.nowIso(), ...overrides,
  };
  return { ...core, sig: signEnrolmentPayload(signKey.privateKey, fixture.authority.statusPayload(core)) };
};

const mountApp = async (fixture: AuthorityFixture) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
  }));
  // The host owns the lifecycle and awaits the pass assembling the router
  // started, so no sweep can land in the middle of a measurement.
  await fixture.authority.start();
  return app;
};

const postStatus = (app: Hono, body: unknown, headers: Record<string, string> = {}) => app.request(
  '/enrolment/v1/status',
  { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) },
);

describe('RM-E2 enrolment status (R22)', () => {
  it('answers active for a valid signature and mutates nothing', async () => {
    const fixture = await makeAuthority();
    try {
      const app = await mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const warm = await postStatus(app, statusBody(fixture, key, record));
      expect(warm.status).toBe(200);
      expect((await warm.json()).status).toBe('active');
      const before = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const auditBefore = fixture.audit.events.length;
      const habitBefore = await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      });
      const valid = await postStatus(app, statusBody(fixture, key, record));
      const validJson = await valid.json() as Record<string, unknown>;
      expect(validJson).toMatchObject({ status: 'active', enrolmentRef: record.enrolmentRef, stepUpRequired: false });
      // Wrong signer, tampered nonce and a stale clientTime all answer unknown.
      const wrongKey = await postStatus(app, statusBody(fixture, key, record, makeKey()));
      expect((await wrongKey.json()).status).toBe('unknown');
      const tampered = { ...statusBody(fixture, key, record), nonce: 'status-nonce-tampered' };
      const tamperedResponse = await postStatus(app, tampered);
      expect((await tamperedResponse.json()).status).toBe('unknown');
      const staleIso = new Date(Date.parse(fixture.clock.nowIso()) - 3_600_000).toISOString();
      const stale = await postStatus(app, statusBody(fixture, key, record, key, { clientTime: staleIso }));
      expect((await stale.json()).status).toBe('unknown');
      const unknownRef = await postStatus(app, statusBody(fixture, key, {
        enrolmentRef: 'er_unknown', nodeId: record.nodeId,
      }));
      expect((await unknownRef.json()).status).toBe('unknown');
      // Zero mutation: record, habits and audit are byte-identical afterwards.
      expect(await fixture.authority.store.findEnrolment(record.enrolmentRef)).toEqual(before);
      expect(await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      })).toEqual(habitBefore);
      expect(fixture.audit.events.length).toBe(auditBefore);
    } finally {
      fixture.close();
    }
  });

  it('answers revoked with revokedAt and reason after revocation', async () => {
    const fixture = await makeAuthority();
    try {
      const app = await mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(record.enrolmentRef),
        }),
      })).ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const response = await postStatus(app, statusBody(fixture, key, record));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'revoked', revokedAt: stored?.revokedAt, reason: 'user',
      });
    } finally {
      fixture.close();
    }
  });

  it('honours a signed status body exactly once and refuses its replay', async () => {
    const fixture = await makeAuthority();
    try {
      const app = await mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const body = statusBody(fixture, key, record);
      expect((await (await postStatus(app, body)).json()).status).toBe('active');
      // The same signed body is a replay: the nonce is already spent.
      const replay = await postStatus(app, body);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ status: 'unknown' });
      // A distinct nonce is accepted again, and the spent one stays refused.
      expect((await (await postStatus(app, statusBody(fixture, key, record))).json()).status).toBe('active');
      expect(await (await postStatus(app, body)).json()).toMatchObject({ status: 'unknown' });
    } finally {
      fixture.close();
    }
  });

  it('serves the first status request of a cold process without starting or writing', async () => {
    const counted = await makeCountedStore();
    const fixture = await makeAuthority({ sharedStore: counted });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // The record is already hard-expired when the router is assembled: the
      // startup rewrite and the sweeps have their chance at it, and a lazy
      // route would take that chance on the probe itself.
      fixture.clock.advanceDays(91);
      const startSpy = vi.spyOn(fixture.authority, 'start');
      // Startup is the host lifecycle's: assembling the router starts the
      // pass, with no request in sight.
      const app = new Hono();
      app.route('/', createEnrolmentRouter({
        authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
      }));
      expect(startSpy).toHaveBeenCalledTimes(1);
      // Deterministically join the pass the assembly already started.
      await fixture.authority.start();
      const before = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const auditBefore = fixture.audit.events.length;
      const habitBefore = await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      });
      counted.resetWrites();
      // The very first HTTP request this process serves is the status probe.
      const response = await postStatus(app, statusBody(fixture, key, record));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'hard-expired' });
      // Zero writes at the driver, not merely an unchanged snapshot.
      expect(counted.writes()).toBe(0);
      expect(await fixture.authority.store.findEnrolment(record.enrolmentRef)).toEqual(before);
      expect(await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      })).toEqual(habitBefore);
      expect(fixture.audit.events.length).toBe(auditBefore);
      // The probe neither started a pass nor rejoined one: only the two calls
      // this test made (assembly, then the join above) reached the authority.
      expect(startSpy).toHaveBeenCalledTimes(2);
    } finally {
      fixture.close();
    }
  });

  it('recovers through the same router after a failed startup pass (N9)', async () => {
    let sweepFailuresLeft = 0;
    let sweepAttempts = 0;
    const fixture = await makeAuthority({
      decorateStore: (store) => new Proxy(store, {
        get(target, property, receiver) {
          if (property !== 'sweepExpiredCeremonies') {
            return Reflect.get(target, property, receiver);
          }
          return async (...args: unknown[]) => {
            sweepAttempts += 1;
            if (sweepFailuresLeft > 0) {
              sweepFailuresLeft -= 1;
              throw new Error('sweep-down');
            }
            return (target.sweepExpiredCeremonies as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        },
      }) as typeof store,
    });
    try {
      const app = new Hono();
      sweepFailuresLeft = 1;
      app.route('/', createEnrolmentRouter({
        authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
      }));
      const poll = () => app.request('/enrolment/v1/ceremony/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ceremonyRef: 'cerem_unknown', pollNonce: 'nonce-1', sig: 'sig' }),
      });
      const failed = await poll();
      expect(failed.status).toBe(503);
      expect((await failed.json()).code).toBe('enrolment-not-ready');
      const attemptsAfterFailure = sweepAttempts;
      expect(attemptsAfterFailure).toBeGreaterThanOrEqual(1);
      // The same router retries startup: the latch it awaits is the
      // authority's, not the rejected assembly promise it captured.
      const recovered = await poll();
      expect(recovered.status).toBe(200);
      expect((await recovered.json()).status).toBe('unknown');
      expect(sweepAttempts).toBeGreaterThan(attemptsAfterFailure);
    } finally {
      fixture.close();
    }
  });

  it('answers status while the startup pass is still pending (N15)', async () => {
    let holdSweeps = false;
    let releaseStartup: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseStartup = resolve; });
    // Entry is a signal of its own, independent of the gate being armed: a pass
    // that was never started never reaches the held sweep, so this resolves
    // only once the assembly-time pass is provably suspended inside it.
    let sweepsEntered = 0;
    let onSweepEntered: () => void = () => undefined;
    const sweepEntered = new Promise<void>((resolve) => { onSweepEntered = resolve; });
    const fixture = await makeAuthority({
      decorateStore: (store) => new Proxy(store, {
        get(target, property, receiver) {
          if (property !== 'sweepExpiredCeremonies') {
            return Reflect.get(target, property, receiver);
          }
          return async (...args: unknown[]) => {
            if (holdSweeps) {
              sweepsEntered += 1;
              onSweepEntered();
              await gate;
            }
            return (target.sweepExpiredCeremonies as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        },
      }) as typeof store,
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      fixture.clock.advanceDays(91);
      holdSweeps = true;
      const passSpy = vi.spyOn(fixture.authority, 'runSweeps');
      const app = new Hono();
      app.route('/', createEnrolmentRouter({
        authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
      }));
      // Assembly is what starts the pass. Join it up to the held sweep before
      // any request exists, so the probe below is measured against a pass that
      // began and is still suspended — not against a latch nobody entered.
      await sweepEntered;
      expect(sweepsEntered).toBe(1);
      expect(passSpy).toHaveBeenCalledTimes(1);
      const outcome = await Promise.race([
        postStatus(app, statusBody(fixture, key, record))
          .then(async (r) => ({ status: r.status, body: await r.json() as Record<string, unknown> })),
        new Promise<string>((resolve) => { setTimeout(() => resolve('pending'), 250); }),
      ]);
      expect(outcome).not.toBe('pending');
      if (typeof outcome !== 'string') {
        expect(outcome.status).toBe(200);
        expect(outcome.body.status).toBe('hard-expired');
      }
      // The probe neither awaited nor joined the suspended pass.
      expect(passSpy).toHaveBeenCalledTimes(1);
      expect(sweepsEntered).toBe(1);
    } finally {
      holdSweeps = false;
      releaseStartup();
      // Release and join the pass before the store is torn down, including when
      // an assertion above failed: no sweep may outlive the fixture.
      await fixture.authority.start().catch(() => undefined);
      fixture.close();
    }
  });

  it('reports hard expiry without marking the record', async () => {
    const fixture = await makeAuthority();
    try {
      const app = await mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // The startup pass is already complete, so only the status call itself
      // is measured against the stored row after the clock advances.
      expect((await (await postStatus(app, statusBody(fixture, key, record))).json()).status).toBe('active');
      fixture.clock.advanceDays(91);
      const response = await postStatus(app, statusBody(fixture, key, record));
      expect((await response.json()).status).toBe('hard-expired');
      expect((await fixture.authority.store.findEnrolment(record.enrolmentRef))?.status).toBe('live');
    } finally {
      fixture.close();
    }
  });

  it('bounds body size, browser headers and concurrent requests', async () => {
    const fixture = await makeAuthority();
    try {
      const app = await mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const withCookie = await postStatus(app, statusBody(fixture, key, record), { cookie: 'a=1' });
      expect(withCookie.status).toBe(400);
      expect((await withCookie.json()).code).toBe('non-browser-header-forbidden');
      const oversize = await postStatus(app, { blob: 'x'.repeat(5000) });
      expect(oversize.status).toBe(413);
      for (let index = 0; index < 64; index += 1) {
        expect(fixture.authority.noteStatusEnter()).toBe(true);
      }
      expect(fixture.authority.noteStatusEnter()).toBe(false);
      const busy = await postStatus(app, statusBody(fixture, key, record));
      expect(busy.status).toBe(429);
      expect((await busy.json()).code).toBe('status-busy');
      for (let index = 0; index < 64; index += 1) {
        fixture.authority.noteStatusExit();
      }
    } finally {
      fixture.close();
    }
  });
});
