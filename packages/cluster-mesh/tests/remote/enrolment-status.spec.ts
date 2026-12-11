// RM-E2 R22: POST /enrolment/v1/status is a read-only, node-key-signed
// authoritative status route. It binds a fresh never-replayed nonce and the
// exact tuple by signature, mutates nothing — not even on a cold start — and
// answers active, revoked (with revokedAt and reason) or unknown without
// leaking an oracle.
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  BINDING, SESSION, USER_ID, enrolNode, makeAuthority, makeKey, mintProof,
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

const mountApp = (fixture: AuthorityFixture) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
  }));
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
      const app = mountApp(fixture);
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
      const app = mountApp(fixture);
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
      const app = mountApp(fixture);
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
    const fixture = await makeAuthority();
    try {
      const startSpy = vi.spyOn(fixture.authority, 'start');
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const app = mountApp(fixture);
      const before = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const auditBefore = fixture.audit.events.length;
      const habitBefore = await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      });
      // The very first HTTP request this process serves is the status probe.
      const response = await postStatus(app, statusBody(fixture, key, record));
      expect(response.status).toBe(200);
      expect((await response.json()).status).toBe('active');
      expect(startSpy).not.toHaveBeenCalled();
      expect(await fixture.authority.store.findEnrolment(record.enrolmentRef)).toEqual(before);
      expect(await fixture.authority.store.readHabitProfile({
        meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
      })).toEqual(habitBefore);
      expect(fixture.audit.events.length).toBe(auditBefore);
      // An expired persisted record is the case a startup sweep would rewrite;
      // the status probe still reports it without mutating anything.
      fixture.clock.advanceDays(91);
      const expired = await postStatus(app, statusBody(fixture, key, record));
      expect(expired.status).toBe(200);
      expect((await expired.json()).status).toBe('hard-expired');
      expect(startSpy).not.toHaveBeenCalled();
      expect(await fixture.authority.store.findEnrolment(record.enrolmentRef)).toEqual(before);
      expect(fixture.audit.events.length).toBe(auditBefore);
    } finally {
      fixture.close();
    }
  });

  it('reports hard expiry without marking the record', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // Warm the router startup sweep first, so only the status call itself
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
      const app = mountApp(fixture);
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
