// RM-E2 N3/B5: a signed, single-use nonce is retained until the instant its
// OWN signed timestamp can no longer pass validation (signed `clientTime` plus
// the ±300 s window and the 5 s skew), never from the receipt instant, and the
// in-process cache sits behind the replay-guard port that the cluster-mesh
// mesh-wide `replay-guard` capability replaces at assembly time.
// Scope note: distributed (multi-replica, restart-surviving) replay protection
// is NOT delivered here; L2 stays open for the replay-guard capability.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  BINDING, enrolNode, makeAuthority, type AuthorityFixture, type TestKey,
} from './enrolment-testkit.js';
import {
  REPLAY_MAX_HORIZON_MS, createEnrolmentRouter, createProcessLocalReplayGuard,
  signEnrolmentPayload, type ReplayAdmission, type ReplayGuardPort,
} from '../../src/node-enrolment/index.js';

type RecordRef = { readonly enrolmentRef: string; readonly nodeId: string };

let nonceCounter = 0;

const statusBody = (
  fixture: AuthorityFixture, key: TestKey, record: RecordRef,
  overrides: Record<string, string> = {},
) => {
  nonceCounter += 1;
  const core = {
    meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
    enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
    nonce: `status-nonce-replay-${nonceCounter}`, clientTime: fixture.clock.nowIso(), ...overrides,
  };
  return { ...core, sig: signEnrolmentPayload(key.privateKey, fixture.authority.statusPayload(core)) };
};

const mountApp = (fixture: AuthorityFixture) => {
  const app = new Hono();
  app.route('/', createEnrolmentRouter({
    authority: fixture.authority, publicOrigin: 'https://remote.sent-tech.ca',
  }));
  return app;
};

const postStatus = (app: Hono, body: unknown) => app.request('/enrolment/v1/status', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('RM-E2 replay retention covers the signed acceptance window (N3)', () => {
  it('keeps a nonce until its signed deadline, not 305 s from receipt', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // Signed 250 s in the future: inside the ±300 s acceptance window, so the
      // request stays valid until clientTime + 300 s (+5 s skew).
      const futureIso = new Date(Date.parse(fixture.clock.nowIso()) + 250_000).toISOString();
      const body = statusBody(fixture, key, record, { clientTime: futureIso });
      expect((await (await postStatus(app, body)).json()).status).toBe('active');
      // 500 s after receipt the same signature is STILL inside its own window.
      fixture.clock.advanceMs(500_000);
      expect((await (await postStatus(app, body)).json()).status).toBe('unknown');
      // Past the signed deadline the request is stale for its own reason.
      fixture.clock.advanceMs(60_000);
      expect((await (await postStatus(app, body)).json()).status).toBe('unknown');
    } finally {
      fixture.close();
    }
  });

  it('retains a nonce signed at the future acceptance boundary to its signed deadline', async () => {
    const fixture = await makeAuthority();
    try {
      const app = mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // Signed exactly at the +300 s future boundary: its final acceptance
      // deadline is receipt + 600 s (plus the 5 s skew), so retention must
      // run to the signed instant + 305 s, never receipt + 305 s.
      const futureIso = new Date(Date.parse(fixture.clock.nowIso()) + 300_000).toISOString();
      const body = statusBody(fixture, key, record, { clientTime: futureIso });
      expect((await (await postStatus(app, body)).json()).status).toBe('active');
      fixture.clock.advanceMs(590_000);
      expect((await (await postStatus(app, body)).json()).status).toBe('unknown');
      fixture.clock.advanceMs(20_000);
      expect((await (await postStatus(app, body)).json()).status).toBe('unknown');
    } finally {
      fixture.close();
    }
  });

  it('asks the replay-guard port with the signed acceptance deadline', async () => {
    const admissions: ReplayAdmission[] = [];
    const gate: ReplayGuardPort = {
      consume: (admission) => {
        admissions.push(admission);
        return 'accepted';
      },
    };
    const fixture = await makeAuthority({ replayGuard: gate });
    try {
      const app = mountApp(fixture);
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const futureIso = new Date(Date.parse(fixture.clock.nowIso()) + 250_000).toISOString();
      await postStatus(app, statusBody(fixture, key, record, { clientTime: futureIso }));
      expect(admissions).toHaveLength(1);
      expect(admissions[0]?.acceptUntilMs).toBe(Date.parse(futureIso) + 305_000);
      expect(admissions[0]?.namespace).toContain('enrolment-status');
      expect(admissions[0]?.nowMs).toBe(Date.parse(fixture.clock.nowIso()));
      // A refusal from the port is a refusal of the signed request.
      const refusing: ReplayGuardPort = { consume: () => 'unavailable' };
      const refused = await makeAuthority({ replayGuard: refusing });
      try {
        const refusedApp = mountApp(refused);
        const other = await enrolNode(refused);
        expect((await (await postStatus(refusedApp, statusBody(
          refused, other.key, other.approved.enrolment,
        ))).json()).status).toBe('unknown');
      } finally {
        refused.close();
      }
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E2 process-local replay guard (B5/L2 default only)', () => {
  it('accepts a nonce once inside its deadline and refuses the replay', () => {
    const guard = createProcessLocalReplayGuard();
    const admission = { namespace: 'n', nonce: 'nonce-1', acceptUntilMs: 1_305_000, nowMs: 1_000_000 };
    expect(guard.consume(admission)).toBe('accepted');
    expect(guard.consume(admission)).toBe('replay');
    // Another namespace is another uniqueness domain.
    expect(guard.consume({ ...admission, namespace: 'm' })).toBe('accepted');
  });

  it('refuses an admission whose own deadline has already passed', () => {
    const guard = createProcessLocalReplayGuard();
    expect(guard.consume({ namespace: 'n', nonce: 'n1', acceptUntilMs: 1_000_000, nowMs: 1_000_000 })).toBe('expired');
    expect(guard.consume({ namespace: 'n', nonce: '', acceptUntilMs: 1_001_000, nowMs: 1_000_000 })).toBe('invalid');
  });

  it('refuses a retention claim beyond the qualified horizon', () => {
    const guard = createProcessLocalReplayGuard();
    expect(guard.consume({
      namespace: 'n', nonce: 'n1', acceptUntilMs: 1_000_000 + REPLAY_MAX_HORIZON_MS + 1, nowMs: 1_000_000,
    })).toBe('invalid');
    expect(guard.consume({
      namespace: 'n', nonce: 'n2', acceptUntilMs: 1_000_000 + REPLAY_MAX_HORIZON_MS, nowMs: 1_000_000,
    })).toBe('accepted');
  });

  it('refuses instead of evicting a live entry when capacity is exhausted', () => {
    const guard = createProcessLocalReplayGuard({ capacity: 2 });
    expect(guard.consume({ namespace: 'n', nonce: 'a', acceptUntilMs: 1_100_000, nowMs: 1_000_000 })).toBe('accepted');
    expect(guard.consume({ namespace: 'n', nonce: 'b', acceptUntilMs: 1_100_000, nowMs: 1_000_000 })).toBe('accepted');
    expect(guard.consume({ namespace: 'n', nonce: 'c', acceptUntilMs: 1_100_000, nowMs: 1_000_000 })).toBe('unavailable');
    // Expired entries are dropped first, so capacity comes back.
    expect(guard.consume({
      namespace: 'n', nonce: 'c', acceptUntilMs: 1_200_000, nowMs: 1_100_001,
    })).toBe('accepted');
  });
});
