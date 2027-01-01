import { approvedKey } from './fixtures/approved-key.ts';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { AuditHttpSink } from '../src/audit/http-sink.ts';
import { AuditPgSink, auditReadinessProbeSql } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import {
  buildContentSecurityPolicy,
  createMondayRemoteRuntime,
  readMondayServerConfig,
} from '../src/main.ts';
import type { MondayRuntimeDeps } from '../src/main.ts';
import {
  brokerAdvanceWatermarkSql,
  brokerClaimSql,
  brokerHeartbeatMs,
  brokerHeartbeatSql,
} from '../src/server/broker-generation.ts';
import type { BrokerGenerationPool } from '../src/server/broker-generation.ts';
import {
  InMemoryControlStateStore, PgControlStateStore, controlStateRestrictSql, controlStatePermitSql,
} from '../src/server/control-state-store.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import type { SiteLoginBackend } from '../src/server/site-login-adapter.ts';
import { PgStepUpJtiStore, stepUpJtiConsumeSql, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import type { StepUpProof, StepUpProofSource } from '../src/server/step-up.ts';
import { passkeyFreshAcr } from '../src/ports/remote.ts';
import { fakeClaimedBrokerGeneration } from './fixtures/broker/claimed-generation.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { preprodConfig } from './fixtures/config/activation.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

const ed25519 = generateKeyPairSync('ed25519');
const publicPem = ed25519.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
const validExpiresAt = '2026-12-21T00:00:00.000Z';

function mondayEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    ...preprodConfig,
    REMOTE_AUDIT_BACKEND: 'postgres',
    REMOTE_TENANT_ID: 'sentropic',
    REMOTE_OWNER_USER_ID: 'owner-sub',
    REMOTE_PINNED_NODE_ID: 'ws-1',
    REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'preprod-pinned-node-pub',
    REMOTE_V1_EXPIRES_AT: validExpiresAt,
    REMOTE_PUBLIC_PORT: '0',
    REMOTE_HEALTH_PORT: '0',
    REMOTE_UTC_ERROR_BOUND_MS: '100',
    ...overrides,
  };
}

function readFakeCredential(path: string): string {
  if (path.endsWith('/REMOTE_PINNED_NODE_PUBLIC_KEY')) return publicPem;
  return 'postgres://stub@127.0.0.1:5432/stub';
}

const readySiteLoginBackend: SiteLoginBackend = {
  isAvailable: () => true,
  mount(root, routes) {
    root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
  },
  authorizeWebSocket: async () => null,
  authorizeRequest: async () => null,
};

const readyProofSource: StepUpProofSource = {
  isAvailable: () => true,
  readProof: async () => null,
};

test('should accept an absent REMOTE_V1_EXPIRES_AT, keep a given one within 14 days, reject calendar rollover and http audit, and require Ed25519', () => {
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  assert.equal(config.tenantId, 'sentropic');
  assert.equal(config.v1ExpiresAtMs, Date.parse(validExpiresAt));
  assert.equal(config.publicKey.asymmetricKeyType, 'ed25519');

  const endless = readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: undefined }), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  assert.equal(endless.v1ExpiresAtMs, Infinity);
  assert.equal(endless.base.v1ExpiresAt, undefined);
  for (const malformed of ['', 'never', 'Infinity']) {
    assert.throws(
      () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: malformed }), {
        readCredential: readFakeCredential,
        now: () => nowMs,
      }),
      /REMOTE_V1_EXPIRES_AT/,
    );
  }

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2027-01-15T00:00:00.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /14-day timebox/,
  );

  // Review #13: reject calendar rollover (Feb 31) and already-expired timestamps.
  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2026-02-31T00:00:00.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /calendar/,
  );
  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2026-12-07T11:59:59.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /14-day timebox/,
  );

  // Review #9: reject non-probing HTTP audit backend for Monday deployment.
  assert.throws(
    () => readMondayServerConfig(mondayEnv({
      REMOTE_AUDIT_BACKEND: 'http',
      REMOTE_AUDIT_APPEND_URL_REF: 'audit-url',
      REMOTE_AUDIT_APPEND_CREDENTIAL_REF: 'audit-cred',
    }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_AUDIT_BACKEND/,
  );

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_TENANT_ID: 'other/tenant' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_TENANT_ID/,
  );
});

test('should require the operator UTC bound and pin the live-auth allowlists (BLOCKER-5/6)', () => {
  const credential = { readCredential: readFakeCredential, now: () => nowMs };
  const config = readMondayServerConfig(mondayEnv(), credential);
  assert.equal(config.utcErrorBoundMs, 100);
  assert.deepEqual(config.auth.allowedUserIds, ['owner-sub']);
  assert.deepEqual(config.auth.allowedStepUpReturnPaths, ['/auth/step-up/done']);

  for (const bound of [undefined, '0', '251', 'abc', '10.5']) {
    assert.throws(
      () => readMondayServerConfig(mondayEnv({ REMOTE_UTC_ERROR_BOUND_MS: bound }), credential),
      /REMOTE_UTC_ERROR_BOUND_MS/,
      `bound ${String(bound)} must be refused`,
    );
  }
  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_AUTH_ALLOWED_USER_IDS: 'someone-else' }), credential),
    /REMOTE_AUTH_ALLOWED_USER_IDS/,
  );
  assert.throws(
    () => readMondayServerConfig(
      mondayEnv({ REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS: '/elsewhere' }), credential,
    ),
    /REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS/,
  );
  const multi = readMondayServerConfig(mondayEnv({
    REMOTE_AUTH_ALLOWED_USER_IDS: 'owner-sub,second-sub',
    REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS: '/auth/step-up/done,/auth/step-up/blank',
  }), credential);
  assert.deepEqual(multi.auth.allowedUserIds, ['owner-sub', 'second-sub']);
  assert.deepEqual(
    multi.auth.allowedStepUpReturnPaths,
    ['/auth/step-up/done', '/auth/step-up/blank'],
  );
});

test('live auth refuses construction without an application database credential', () => {
  const readCredential = (path: string) => {
    if (path.endsWith('/REMOTE_DB_URL')) return '';
    if (/\/(REMOTE_SESSION_KEY|REMOTE_REFRESH_NONCE_KEY)$/u.test(path)) {
      return Buffer.alloc(32, 1).toString('base64');
    }
    return readFakeCredential(path);
  };
  const config = readMondayServerConfig(mondayEnv(), { readCredential, now: () => nowMs });
  const construct = (reader: typeof readCredential) => createMondayRemoteRuntime(config, {
    useLiveAuth: true,
    readCredential: reader,
    auditSink: { isReady: () => true, append: async () => {} },
    stepUpJtiStore: { isReady: () => true, consumeOnce: async () => true },
    controlStateStore: new InMemoryControlStateStore(),
  });
  assert.throws(() => construct(readCredential), { message: 'Invalid Remote database credential' });
  assert.throws(() => construct((path) => {
    if (path.endsWith('/REMOTE_DB_URL')) throw new Error('not projected');
    return readCredential(path);
  }), { message: /^Remote credential unavailable: .*REMOTE_DB_URL$/u });
});

test('serving requires configured auth and keeps emergency stops reachable without an audit writer', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });
  const makePgAudit = () => new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        // PR 46 readiness proves append capability: the privilege probe must
        // answer a real boolean column, not a bare `select 1` row.
        if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const makeJtiStore = () => new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) =>
        sql === stepUpJtiSchemaCheckSql
          ? { rows: [{ exists: true }], rowCount: 1 }
          : { rows: [{ '?column?': 1 }], rowCount: 1 }) as never,
    },
  });

  // 1. Default placeholder siteLoginBackend & stepUpProofSource -> 503.
  const rtPlaceholder = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    auditSink: makePgAudit(),
    stepUpJtiStore: makeJtiStore(),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    brokerGeneration: { ...fakeClaimedBrokerGeneration(clock), claim: async () => ({ kind: 'unavailable' }) },
    host: '127.0.0.1',
  });
  const ports1 = await rtPlaceholder.start();
  t.after(() => rtPlaceholder.stop());
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/startupz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/readyz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/livez`)).status, 200);

  const chat = `http://127.0.0.1:${ports1.publicPort}/api/v1/chat/sessions/remote-session-1`;
  const blockedAnswer = await fetch(`${chat}/answers`, { method: 'POST' });
  assert.equal(blockedAnswer.status, 503);
  assert.equal(blockedAnswer.headers.get('Retry-After'), '2');
  assert.deepEqual(await blockedAnswer.json(), { reason: 'unavailable' });
  const blockedMessage = await fetch(`${chat}/messages`, { method: 'POST' });
  assert.equal(blockedMessage.status, 503);
  assert.equal(await blockedMessage.text(), '');

  // 2. AuditHttpSink without a probe keeps startup available. R3-X1: /readyz stays 200 so
  // the pod is never removed from the Service on an audit failure.
  const rtHttpAudit = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink: new AuditHttpSink<BrokerReceipt>({ url: 'https://audit.invalid/append', credential: 'tok' }),
    stepUpJtiStore: makeJtiStore(),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports2 = await rtHttpAudit.start();
  t.after(() => rtHttpAudit.stop());
  assert.equal((await fetch(`http://127.0.0.1:${ports2.healthPort}/startupz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports2.healthPort}/readyz`)).status, 200);
  const control2 = await (await fetch(`http://127.0.0.1:${ports2.healthPort}/healthz/control`)).json() as { audit: boolean };
  assert.equal(control2.audit, false);
});

test('should boot dual listeners with AuditPgSink fail-closed, strict UI CSP, popup HTML, and timebox health gate', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const scratchRoot = join(process.cwd(), '.tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const uiDir = mkdtempSync(join(scratchRoot, 'ui-'));
  t.after(() => rmSync(uiDir, { recursive: true, force: true }));
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>remote</body></html>', 'utf8');

  let auditHealthy = true;
  let schemaPresent = true;
  const auditSink = new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        if (!auditHealthy) throw new Error('audit unreachable');
        if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const jtiStore = new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: schemaPresent }], rowCount: 1 };
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });

  const config = readMondayServerConfig(mondayEnv({ REMOTE_UI_DIST_DIR: uiDir }), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });
  const runtime = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    brokerGeneration: fakeClaimedBrokerGeneration(clock),
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(async () => {
    const stopping = runtime.stop();
    clock.advance(5_000);
    await stopping;
  });

  // Static UI on public port with strict CSP; /readyz is 404 on public port.
  const index = await fetch(`http://127.0.0.1:${ports.publicPort}/`, { redirect: 'manual' });
  assert.equal(index.status, 302);
  assert.equal(index.headers.get('location'), '/auth/login');
  assert.equal(
    index.headers.get('content-security-policy'),
    buildContentSecurityPolicy(config.base.publicOrigin),
  );
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/readyz`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/../package.json`)).status, 404);

  // Popup step-up HTML routes serve CSP-clean HTML with zero inline scripts.
  // S1: the r2 navigable launcher `GET /auth/step-up/launch` is deleted (404).
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/auth/step-up/launch?targetId=x`)).status, 404);
  for (const path of ['/auth/step-up/blank', '/auth/step-up/done']) {
    const res = await fetch(`http://127.0.0.1:${ports.publicPort}${path}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), buildContentSecurityPolicy(config.base.publicOrigin));
    const html = await res.text();
    assert.match(html, /<html lang="fr" data-st-theme="entropic">/);
    assert.match(html, /<meta name="viewport"/);
    assert.match(html, /<link rel="stylesheet" href="\/assets\/entropic.css">/);
    assert.match(html, path.endsWith('blank') ? /Préparation de la confirmation/ : /Confirmation enregistrée/);
    const english = await fetch(`http://127.0.0.1:${ports.publicPort}${path}`, {
      headers: { 'Accept-Language': 'fr;q=0.4, en-CA' },
    });
    const body = await english.text();
    assert.match(body, /<html lang="en" data-st-theme="entropic">/);
    assert.match(body, path.endsWith('blank') ? /Preparing confirmation/ : /Confirmation recorded/);
    assert.doesNotMatch(body + html, /\{\{|<style| style=/iu);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/iu);
  }

  // Health probes on private port reflect schema, AuditPgSink, and timebox fail-closed.
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

  // A missing step-up schema must not restart the emergency listener.
  // a database failure never turns /readyz 503 — the pod stays in the Service.
  schemaPresent = false;
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);
  schemaPresent = true;

  // AuditPgSink outage: /readyz stays 200 once the readiness cache expires
  // (R3-X1) and /healthz/control reports `audit: false`; /livez stays 200.
  auditHealthy = false;
  clock.advance(10_000);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);
  const controlOutage = await (await fetch(`http://127.0.0.1:${ports.healthPort}/healthz/control`)).json() as { audit: boolean };
  assert.equal(controlOutage.audit, false);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200);

  auditHealthy = true;
  clock.advance(10_000);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

  // Past REMOTE_V1_EXPIRES_AT, /readyz fails closed as well.
  clock.advance(config.v1ExpiresAtMs - clock.now() + 1);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
});

test('should fail closed on real /trunk/v1 and /ws/v1 dials past REMOTE_V1_EXPIRES_AT', async (t) => {
  const clock = new Clock();
  clock.advance(Date.parse(validExpiresAt) + 1);
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  const auditSink = new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const jtiStore = new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) =>
        sql === stepUpJtiSchemaCheckSql
          ? { rows: [{ exists: true }], rowCount: 1 }
          : { rows: [{ '?column?': 1 }], rowCount: 1 }) as never,
    },
  });
  const runtime = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(async () => {
    const stopping = runtime.stop();
    clock.advance(5_000);
    await stopping;
  });

  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
  const trunkWs = new WebSocket(`ws://127.0.0.1:${ports.publicPort}/trunk/v1`);
  t.after(() => trunkWs.terminate());
  // Bounded: a missing refusal must fail the test (t.after then stops the
  // runtime), never leave node --test waiting forever. The deadline timer is
  // cleared once the race settles, so a prompt close leaves no pending timer.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const trunkCloseCode = await Promise.race([
    new Promise<number>((resolve) => {
      trunkWs.once('close', (code) => resolve(code));
      trunkWs.on('error', () => undefined);
    }),
    new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('timed out waiting for trunk close')), 5_000);
    }),
  ]).finally(() => clearTimeout(deadline));
  assert.equal(trunkCloseCode, 1008);
  assert.equal(runtime.trunk.activeLinkCount(), 0);
});

test('should keep recovery reachable and notify the page when the audit probe commits without restoring a grant', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const origin = 'https://preprod.remote.sent-tech.ca';
  const cookie = '__Host-remote_session=owner-tok';
  let auditMode: 'ok' | 'hang' | 'down' = 'ok';
  const consumed = new Set<string>();
  // r4 §2.4: the targetId is server-derived (`${meshId}:${connectionId}:${acquireChallengeId}`)
  // and never travels on the wire, so the fake IdP mints the proof for whatever
  // target the broker asks about once the ceremony is armed.
  let armedProof: Omit<StepUpProof, 'targetId'> | null = null;

  const auditSink = new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        // PR 46 readiness proves append capability: the privilege probe must
        // answer a real boolean column. In hang/down mode the probe reads
        // not-ready, exactly like a stalled or revoked backend.
        if (sql === auditReadinessProbeSql) {
          return { rows: [{ has_table_privilege: auditMode === 'ok' }], rowCount: 1 };
        }
        if (auditMode === 'down') throw new Error('pg audit down');
        if (auditMode === 'hang') {
          if (sql.includes('insert into audit.events')) return new Promise(() => {});
          throw new Error('pg audit slow/down');
        }
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const jtiStore = new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string, values: unknown[] = []) => {
        if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: true }], rowCount: 1 };
        if (sql === stepUpJtiConsumeSql) {
          const jti = values[0] as string;
          if (consumed.has(jti)) return { rows: [], rowCount: 0 };
          consumed.add(jti);
          return { rows: [{ jti }], rowCount: 1 };
        }
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });
  const runtime = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    verifyWorkspace: async ({ workspaceId }) => (workspaceId === 'ws-main' ? { workspaceId, name: 'Main' } : null),
    siteLoginBackend: {
      isAvailable: () => true,
      mount(root, routes) {
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (req) =>
        req.headers.get('cookie') === cookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: clock.now() + 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: 'owner-sub',
              passkeyVerified: true,
            }
          : null,
    },
    stepUpProofSource: {
      isAvailable: () => true,
      readProof: async (req) => (armedProof ? { ...armedProof, targetId: req.targetId } : null),
    },
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    brokerGeneration: fakeClaimedBrokerGeneration(clock),
    // r4 §4.3.2 M5: the host clocksource (often `tsc`) is deliberately not a
    // qualified source, so the Linux adapter refuses to sample and the data
    // plane would fail closed. Inject an explicitly verified qualified clock.
    qualifiedClock: {
      sample: () => ({ bootTimeMs: 1_000, utcMs: clock.now(), utcErrorBoundMs: 10 }),
    },
    termInBatchMs: 0,
    auditTimeoutMs: 30,
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(async () => {
    const stopping = runtime.stop();
    clock.advance(5_000);
    await stopping;
  });

  // Populate AuditPgSink's 10 s readiness cache with `true`.
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

  // A missing forward must fail the test, never hang the suite: every wait is
  // bounded, so a regression surfaces as an assertion failure (t.after then
  // stops the runtime) instead of a pending promise that keeps node --test
  // alive forever.
  const withDeadline = <T>(p: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 5_000);
    });
    return Promise.race([p, expired]).finally(() => clearTimeout(timer));
  };

  // Connect a trunk and complete the r4 §4.3.9 handshake. The audit fence
  // closes every trunk link on the audit-unavailable transition, so the M8
  // re-acquire at the end of this test runs over a reconnected trunk.
  const openTrunk = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ports.publicPort}/trunk/v1`);
    t.after(() => ws.terminate());
    const decoder = new FrameDecoder();
    const received: Record<string, unknown>[] = [];
    const waiters: ((rec: Record<string, unknown>) => void)[] = [];
    let seq = 0;
    const send = (rec: Record<string, unknown>) =>
      ws.send(encodeRecord({ v: 1, s: ++seq, ...rec }, 32_768), { binary: true });
    const wait = (pred: (rec: Record<string, unknown>) => boolean) => {
      const hit = received.find(pred);
      if (hit) return Promise.resolve(hit);
      return withDeadline(new Promise<Record<string, unknown>>((resolve) => {
        const check = (rec: Record<string, unknown>) => {
          if (pred(rec)) resolve(rec);
          else waiters.push(check);
        };
        waiters.push(check);
      }), 'trunk frame');
    };
    ws.on('message', (data) => {
      for (const rec of decoder.push(new Uint8Array(data as Buffer))) {
        received.push(rec);
        waiters.shift()?.(rec);
      }
    });
    const hello = await wait((r) => r.t === 'hello');
    const authPayload = {
      nonce: hello.nonce,
      meshId: hello.meshId,
      endpoint: hello.endpoint,
      tenantId: hello.tenantId,
      serverTime: hello.serverTime,
      nodeId: 'ws-1',
      enrolmentRef: 'remote-pinned-node',
      protocolVersions: [1, 2],
      clientTime: hello.serverTime,
    };
    send({
      // r4 §4.3.9: the trunk must negotiate protocol revision 2 (authority support).
      t: 'auth', ch: 0, nodeId: 'ws-1', enrolmentRef: 'remote-pinned-node', protocolVersions: [1, 2],
      clientTime: hello.serverTime, signature: sign(null, canonicalBytes(authPayload), ed25519.privateKey).toString('base64'),
    });
    const stateBegin = await wait((r) => r.t === 'state.begin');
    await wait((r) => r.t === 'state.end');
    const sha = createHash('sha256').update(canonicalBytes(stateBegin)).digest('hex');
    send({ t: 'state.applied', ch: 0, syncGeneration: 1, stateRevision: 0, imageSha256: sha });
    await wait((r) => r.t === 'state.active');
    return { ws, send, wait, received };
  };
  const trunk = await openTrunk();
  const sendTrunk = trunk.send;
  const waitTrunk = trunk.wait;

  // Connect browser, open terminal, acquire control from the sign-in session.
  const browserWs = new WebSocket(`ws://127.0.0.1:${ports.publicPort}/ws/v1`, { headers: { origin, cookie } });
  t.after(() => browserWs.terminate());
  const browserReceived: Record<string, unknown>[] = [];
  const browserWaiters: ((rec: Record<string, unknown>) => void)[] = [];
  let browserSeq = 0;
  const sendBrowser = (rec: Record<string, unknown>) =>
    browserWs.send(JSON.stringify({ v: 1, s: ++browserSeq, ...rec }));
  const waitBrowser = (pred: (rec: Record<string, unknown>) => boolean) => {
    const hit = browserReceived.find(pred);
    if (hit) return Promise.resolve(hit);
    return withDeadline(new Promise<Record<string, unknown>>((resolve) => {
      const check = (rec: Record<string, unknown>) => {
        if (pred(rec)) resolve(rec);
        else browserWaiters.push(check);
      };
      browserWaiters.push(check);
    }), 'browser frame');
  };
  browserWs.on('message', (data) => {
    const rec = JSON.parse(String(data)) as Record<string, unknown>;
    browserReceived.push(rec);
    browserWaiters.shift()?.(rec);
  });
  await withDeadline(new Promise<void>((resolve) => browserWs.once('open', resolve)), 'browser socket open');
  await waitTrunk((r) => r.t === 'watch.start');
  await waitTrunk((r) => r.t === 'credit' && r.ch === 1);
  sendBrowser({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  sendTrunk({
    t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
    rows: [{
      sid: 'sess-1', name: 'main', workspaceId: 'ws-main', workspaceLabel: 'repo', cliHost: 'claude',
      workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-07T12:00:00.000Z', operable: true,
      // r4 §4.3.4: the SHARED predicate requires the exact current identity.
      generation: 1, incarnation: 'inc-1',
    }],
  });
  sendTrunk({ t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1', partCount: 1, totalRows: 1, truncatedRows: 0 });
  await waitBrowser((r) => r.t === 'cat.snapshot.end');
  sendBrowser({ t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const openFrame = await waitTrunk((r) => r.t === 'term.open');
  const trunkCh = openFrame.ch as number;
  sendTrunk({
    t: 'term.opened', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  await waitBrowser((r) => r.t === 'term.opened');

  sendBrowser({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await waitTrunk((r) => r.t === 'term.ctl' && r.action === 'acquire');
  sendTrunk({ t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1', state: 'granted', epoch: 1 });
  await waitBrowser((r) => r.t === "term.ctl.state" && r.state === "granted");

  // Trigger a write-ahead audit hang (> 30 ms) while AuditPgSink's readiness cache is still warm!
  auditMode = 'hang';
  sendBrowser({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: Buffer.from('a').toString('base64'),
  });
  const refusal = await waitBrowser((r) => r.t === "term.in.ack" && r.reason === "audit-unavailable");
  assert.equal(refusal.result, 'refused');
  // r4 §3.5 D6: an audit failure never removes the emergency plane from the
  // Service — /readyz stays 200 (listener valid, neither draining nor
  // superseded). The outage is reported on /readyz/control (503) and
  // /healthz/control (`audit: false`) without waiting for the 10 s cache.
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  const controlDown = await (await fetch(`http://127.0.0.1:${ports.healthPort}/healthz/control`)).json() as { audit: boolean };
  assert.equal(controlDown.audit, false);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz/control`)).status, 503);
  const restricted = await waitBrowser(r => r.t === 'conn.state' && r.reason === 'audit-unavailable');
  assert.equal(restricted.controlGrant, false);
  const beforeProbe = browserReceived.length;

  // The background writer probe reopens data without an HTTP startup probe.
  auditMode = 'ok';
  clock.advance(10_000);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  await waitBrowser(r => browserReceived.indexOf(r) >= beforeProbe && r.t === 'conn.state' && r.mode === 'full');
  const controlUp = await (await fetch(`http://127.0.0.1:${ports.healthPort}/healthz/control`)).json() as { audit: boolean };
  assert.equal(controlUp.audit, true);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz/control`)).status, 200);
  const reopened = await waitBrowser(r => browserReceived.indexOf(r) >= beforeProbe &&
    r.t === 'conn.state' && r.mode === 'full');
  assert.equal(reopened.controlGrant, false);
  // r4 §4.3.5 / §4.3.8 M8: the transition into audit-unavailable invalidated the
  // connection grant, and audit recovery does NOT restore it by itself. The
  // saturation fence also closed the trunk link and unmapped the browser
  // channel, so the workstation reconnects (the re-admitted link re-opens
  // the terminal mapping) before an explicit re-acquire re-issues the grant
  // from the still-live sign-in session and forwards it to the trunk.
  const trunk2 = await openTrunk();
  const reopen = await trunk2.wait((r) => r.t === 'term.open');
  trunk2.send({
    t: 'term.opened', ch: reopen.ch as number, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  await waitBrowser((r) => r.t === 'term.opened' && browserReceived.filter((x) => x.t === 'term.opened').length >= 2);

  sendBrowser({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await trunk2.wait((r) => r.t === 'term.ctl' && r.action === 'acquire');
  assert.equal(
    trunk2.received.filter((r) => r.t === 'term.ctl' && r.action === 'acquire').length,
    1,
    'the re-acquire is forwarded only after audit recovery re-issues the grant',
  );
  const reGranted = await waitBrowser((r) => r.t === 'conn.state' && r.controlGrant === true &&
    browserReceived.indexOf(r) >= beforeProbe);
  assert.equal(reGranted.controlFromSiteSession, true);
});

test('r4 §3.5 D6: /healthz/control carries the full r4 control-plane fields (decimal-string generations) and the clean-stop marker is forbidden while a restriction is unpersisted', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const okPool = {
    query: (async (sql: string) => {
      if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
      if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: true }], rowCount: 1 };
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as never,
  };
  const auditSink = new AuditPgSink<BrokerReceipt>({ now: () => clock.now(), pool: okPool });
  const jtiStore = new PgStepUpJtiStore({ now: () => clock.now(), pool: okPool });
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });

  let cleanMarkers = 0;
  const receipts: BrokerReceipt[] = [];
  const append = auditSink.append.bind(auditSink);
  t.mock.method(auditSink, 'append', async (receipt: BrokerReceipt) => {
    receipts.push(receipt);
    await append(receipt);
  });
  const spiedGeneration = (): BrokerGeneration => {
    const inner = fakeClaimedBrokerGeneration(clock);
    return {
      ...inner,
      markCleanStop: async () => {
        cleanMarkers += 1;
        return true;
      },
    };
  };
  const qualifiedClock = {
    sample: () => ({ bootTimeMs: 1_000, utcMs: clock.now(), utcErrorBoundMs: 10 }),
  };
  const makeRuntime = (controlStateStore: InMemoryControlStateStore) => createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore,
    brokerGeneration: spiedGeneration(),
    qualifiedClock,
    host: '127.0.0.1',
  });

  // 1. A claimed, barrier-complete generation: /healthz/control reports every
  //    r4 field, with all generations as canonical decimal strings.
  const store1 = new InMemoryControlStateStore({ now: () => clock.now() });
  const runtime1 = makeRuntime(store1);
  t.after(() => runtime1.stop());
  const ports1 = await runtime1.start();
  const control = await (await fetch(`http://127.0.0.1:${ports1.healthPort}/healthz/control`)).json() as Record<string, unknown>;
  assert.equal(control.pg, true);
  assert.equal(control.audit, true);
  assert.equal(control.clockQualified, true);
  assert.equal(typeof control.brokerGenerationConfirmedAgeMs, 'number');
  assert.equal(control.brokerGeneration, '1', 'brokerGeneration is a decimal string');
  assert.equal(typeof control.stateGeneration, 'string', 'stateGeneration is a decimal string');
  assert.equal(typeof control.fencedThroughGeneration, 'string', 'fencedThroughGeneration is a decimal string');
  assert.equal(control.brokerFencePending, false);
  assert.deepEqual(control.latches, []);
  assert.equal(control.pendingRestrictive, false);
  assert.equal(control.runState, 'running');
  assert.equal(control.superseded, false);

  // 2. Clean drain with zero pending restriction writes the marker exactly once.
  const stopping1 = runtime1.stop();
  clock.advance(5_000);
  await stopping1;
  assert.equal(cleanMarkers, 1, 'a clean drain writes the conditional clean-stop marker');
  assert.equal(receipts.find(r => r.event === 'clean-stop')?.outcome, 'applied');

  // 3. A pending/unpersisted restrictive transition forbids the marker: the
  //    replacement must start locked (fail-closed), never clean.
  const store2 = new InMemoryControlStateStore({ now: () => clock.now() });
  store2.setDbAvailable(false);
  await store2.restrict('killed', { reason: 'owner-kill' });
  assert.equal(store2.pendingRestrictive(), true);
  const runtime2 = makeRuntime(store2);
  t.after(() => runtime2.stop());
  const ports2 = await runtime2.start();
  const control2 = await (await fetch(`http://127.0.0.1:${ports2.healthPort}/healthz/control`)).json() as Record<string, unknown>;
  assert.deepEqual(control2.latches, ['killed']);
  assert.equal(control2.pendingRestrictive, true);
  const stopping2 = runtime2.stop();
  clock.advance(5_000);
  await stopping2;
  assert.equal(cleanMarkers, 1, 'no clean-stop marker while restrictive persistence is pending or ambiguous');
  const missed = receipts.filter(r => r.event === 'clean-stop' && r.outcome === 'refused');
  assert.equal(missed.length, 1);
  assert.equal(missed[0].reason, 'pending-restriction');
});

for (const failure of ['false', 'throw']) {
  test(`a clean-stop marker failure (${failure}) records a sanitized reason once`, async t => {
    const receipts: BrokerReceipt[] = [];
    const logs: string[] = [];
    const config = readMondayServerConfig(mondayEnv(), { readCredential: readFakeCredential, now: () => nowMs });
    const clock = new Clock();
    clock.advance(nowMs);
    const runtime = createMondayRemoteRuntime(config, {
      readCredential: readFakeCredential, clock, host: '127.0.0.1', log: line => logs.push(line),
      controlStateStore: new InMemoryControlStateStore(),
      auditSink: { isReady: () => true, append: async receipt => { receipts.push(receipt); } },
      stepUpJtiStore: { isReady: () => true, consumeOnce: async () => true },
      brokerGeneration: {
        ...fakeClaimedBrokerGeneration(clock),
        async markCleanStop() {
          if (failure === 'throw') throw new Error('secret-dsn');
          return false;
        },
      },
    });
    await runtime.start();
    t.after(() => runtime.stop());
    await Promise.all([runtime.stop(), runtime.stop()]);
    assert.deepEqual(receipts.filter(r => r.event === 'clean-stop').map(r => [r.outcome, r.reason]),
      [['uncertain', 'marker-unconfirmed']]);
    assert.ok(logs.some(line => line.includes('clean-stop') && line.includes('marker-unconfirmed')));
    assert.doesNotMatch(JSON.stringify([receipts, logs]), /secret-dsn/u);
  });
}

interface RuntimeGenRow {
  broker_generation: number; boot_id: string | null; killed: boolean; quarantined: boolean;
  recovery_required: boolean; overlap_observed: boolean; revoked_node_fingerprints: string[];
  state_generation: number; fenced_through_generation: number; run_state: 'running' | 'clean';
}

function fakeGenerationPool(initial: Partial<RuntimeGenRow> = {}) {
  const row: RuntimeGenRow = {
    broker_generation: 0, boot_id: null, killed: false, quarantined: false,
    recovery_required: false, overlap_observed: false, revoked_node_fingerprints: [],
    state_generation: 0, fenced_through_generation: 0, run_state: 'clean',
    ...initial,
  };
  /** Set `fail = true` to simulate a PostgreSQL outage on the heartbeat leg. */
  const heartbeatFailure = { fail: false };
  const pool: BrokerGenerationPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (heartbeatFailure.fail && sql === brokerHeartbeatSql) throw new Error('pg down');
      if (sql === brokerClaimSql) {
        row.broker_generation += 1;
        row.boot_id = values[0] as string;
        row.run_state = 'running';
        row.state_generation += 1;
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql === brokerHeartbeatSql) {
        if (row.broker_generation !== Number(values[0]) || row.boot_id !== values[1]) return { rows: [], rowCount: 0 };
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql === brokerAdvanceWatermarkSql) {
        row.fenced_through_generation = Math.max(row.fenced_through_generation, Number(values[2]) - 1);
      }
      return { rows: [{ ...row }], rowCount: 1 };
    }) as BrokerGenerationPool['query'],
  };
  return { pool, row, heartbeatFailure };
}

for (const scenario of [4, 10, 60, 'quarantine', 'another stop', 'legacy bit', 'expired',
  'revocation', 'refresh', 'heartbeat failure', 'superseded', 'permit race', 'permit conflict'] as const) {
  const reopens = typeof scenario === 'number' || scenario === 'permit race' || scenario === 'legacy bit';
  test(scenario === 'permit race' ? 'a heartbeat observing the committed permit does not invalidate its own challenge'
    : scenario === 'legacy bit' ? 'an obsolete restart bit cannot veto an owner release'
    : reopens ? `should reopen after an owner stop and a ${scenario} s passkey wait`
    : `should refuse the pending recovery after an owner stop: ${scenario}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { pool, row, heartbeatFailure } = fakeGenerationPool();
    const queries = t.mock.method(pool, 'query');
    const heartbeats = () => queries.mock.calls.filter(({ arguments: args }) => args[0] === brokerHeartbeatSql).length;
    const receipts: BrokerReceipt[] = [];
    const controlStateStore = ['refresh', 'permit race', 'permit conflict'].includes(String(scenario))
      ? new PgControlStateStore({ now: Date.now, pool: {
        query: (async (sql: string, values: unknown[]) => {
          if (sql === controlStateRestrictSql) {
            row.killed = true;
            row.state_generation++;
            Object.assign(row, { control_orders: { [String(values[2])]: {
              operation: 'killed', generation: String(row.state_generation), outcome: 'applied', revoked: [],
            } } });
          }
          if (sql === controlStatePermitSql('killed')) {
            row.state_generation++;
            if (scenario === 'permit conflict') {
              row.quarantined = true;
              return { rows: [] }; // The CAS lost. Its own reload observes the new restriction.
            }
            row.killed = false;
            await advance(brokerHeartbeatMs); // Commit is visible before the CAS response.
          }
          return { rows: [{ ...row }] };
        }) as BrokerGenerationPool['query'],
      } })
      : new InMemoryControlStateStore({ now: Date.now });
    const live = await liveRuntime(t, {}, undefined, {
      // Run the production claim, barrier and heartbeat against the fixture's row.
      brokerGeneration: undefined, brokerGenerationPool: pool, controlStateStore,
      qualifiedClock: { sample: () => ({ bootTimeMs: Date.now(), utcMs: Date.now(), utcErrorBoundMs: 10 }) },
      auditSink: { isReady: () => true, append: async (receipt) => { receipts.push(receipt); } },
    });
    const advance = async (ms: number) => {
      for (let left = ms; left > 0; left -= brokerHeartbeatMs) {
        const step = Math.min(left, brokerHeartbeatMs);
        t.mock.timers.tick(step);
        live.clock.advance(step);
        await setImmediate(); // Let the asynchronous heartbeat merge and rearm.
      }
    };
    await advance(8_000); // Cross the predecessor barrier.
    const stop = await live.request('/api/v1/kill', { method: 'POST' });
    assert.equal(stop.status, 200);
    row.killed = true;
    row.state_generation = Number((await stop.json() as { stateGeneration: string }).stateGeneration);

    const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
    t.after(() => socket.terminate());
    const receive = async () => {
      const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
      return JSON.parse(String(data));
    };
    assert.deepEqual((await receive()).latches, ['killed']);
    socket.send(JSON.stringify({ v: 1, s: 1, t: 'ctl.recover', ch: 0, op: 'reactivate' }));
    const challenge = await receive();
    assert.equal(challenge.t, 'ctl.recover.state');
    assert.equal(challenge.state, 'step-up-required');
    const start = await live.request('/auth/step-up/start', {
      method: 'POST', body: new URLSearchParams({ startTicket: challenge.startTicket }),
    });
    assert.equal(start.status, 303);

    const before = heartbeats();
    if (scenario === 'quarantine') row.quarantined = true;
    if (scenario === 'quarantine' || scenario === 'another stop') row.state_generation++;
    // A newly merged latch must also fence independently of the generation check.
    if (scenario === 'legacy bit') row.recovery_required = true;
    if (scenario === 'revocation') row.revoked_node_fingerprints = ['revoked-only'];
    if (scenario === 'refresh') {
      row.state_generation++;
      assert.equal(await controlStateStore.refresh(), true);
    }
    if (scenario === 'heartbeat failure') {
      heartbeatFailure.fail = true;
      await advance(brokerHeartbeatMs);
      heartbeatFailure.fail = false;
      row.state_generation++;
    }
    const replacement = scenario === 'superseded' ? receive() : undefined;
    if (scenario === 'superseded') row.boot_id = 'other-boot';
    const wait = scenario === 'expired' ? challenge.expiresAtMs - live.clock.now() + 1 :
      (typeof scenario === 'number' ? scenario : 4) * 1_000;
    await advance(wait);
    if (replacement) assert.equal((await replacement).reason, 'broker-superseded');
    const expected = scenario === 'superseded' ? 1 : Math.floor(wait / brokerHeartbeatMs) + (scenario === 'heartbeat failure' ? 2 : 0);
    assert.equal(heartbeats() - before, expected);
    assert.equal(controlStateStore.snapshot().killed, true);
    const callback = live.provider.approve(start.headers.get('location')!, live.clock.now());
    const confirmation = await live.request(callback);
    assert.equal(confirmation.status, 303);
    const response = await live.request('/api/v1/reactivate', {
      method: 'POST', body: JSON.stringify({ recoveryChallengeId: challenge.recoveryChallengeId }),
    });
    assert.equal(response.status, reopens ? 200 : 409);
    assert.equal(controlStateStore.snapshot().killed, !reopens);
    const body = await response.json() as { control?: string; latches?: string[]; code?: string };
    if (reopens) {
      assert.equal(body.control, 'active');
      assert.deepEqual(body.latches, []);
    } else {
      assert.equal(body.code, 'refused-state-changed');
    }
    const discoveries = receipts.filter((r) =>
      r.event === 'authorizations-invalidated' && r.reason === 'durable-restriction-discovered');
    assert.equal(discoveries.length, reopens || scenario === 'expired' || scenario === 'superseded' ? 0 : 1);
    if (scenario === 'superseded') assert.ok(receipts.some(r => r.event === 'broker-superseded'));
  });
}

class RuntimePeer {
  readonly bytes: Uint8Array[] = [];
  readonly closeCodes: number[] = [];
  #message = (_chunk: Uint8Array) => {};
  #close = () => {};

  write(bytes: Uint8Array) { this.bytes.push(bytes); return true; }
  flush = () => Promise.resolve();
  close = (code = 1000) => { this.closeCodes.push(code); this.#close(); };
  onMessage(listener: (chunk: Uint8Array) => void) { this.#message = listener; }
  onClose(listener: () => void) { this.#close = listener; }
  send(record: unknown) { this.#message(encodeRecord(record, 32_768)); }
  records(): Record<string, unknown>[] {
    const decoder = new FrameDecoder();
    return this.bytes.flatMap((chunk) => decoder.push(chunk));
  }
  last(t: string): Record<string, unknown> {
    const rec = this.records().filter((f) => f.t === t).at(-1);
    assert.ok(rec, `expected ${t} in ${JSON.stringify(this.records().map((f) => f.t))}`);
    return rec;
  }
}

const upgradeHeaders = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

function runtimeHandshake(runtime: ReturnType<typeof createMondayRemoteRuntime>, peer: RuntimePeer) {
  const accepted = runtime.trunk.dial(
    new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: upgradeHeaders }), peer,
  );
  assert.ok(accepted, 'dial must accept while the generation is confirmed');
  const hello = peer.last('hello');
  const payload = {
    nonce: hello.nonce, meshId: hello.meshId, endpoint: hello.endpoint, tenantId: hello.tenantId,
    serverTime: hello.serverTime, nodeId: 'ws-1', enrolmentRef: 'remote-pinned-node',
    protocolVersions: [1, 2], clientTime: hello.serverTime,
  };
  const signature = sign(null, canonicalBytes(payload), ed25519.privateKey).toString('base64');
  peer.send({ v: 1, t: 'auth', ch: 0, s: 1, nodeId: 'ws-1', enrolmentRef: 'remote-pinned-node', protocolVersions: [1, 2], clientTime: hello.serverTime, signature });
  const sha = createHash('sha256').update(canonicalBytes(peer.last('state.begin'))).digest('hex');
  assert.equal(peer.last('state.end').imageSha256, sha);
  peer.send({ v: 1, t: 'state.applied', ch: 0, s: 2, syncGeneration: 1, stateRevision: 0, imageSha256: sha });
  return 3;
}

async function runtimeWithFakeGeneration(
  t: { after: (fn: () => unknown) => void },
  v1ExpiresAtMs: number,
  initialRow: Partial<RuntimeGenRow> = {},
  env: Record<string, string> = {},
) {
  const clock = new Clock();
  clock.advance(nowMs);
  const { pool, row, heartbeatFailure } = fakeGenerationPool(initialRow);
  const auditEvents: string[] = [];
  const okPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (sql.includes('insert into audit.events')) auditEvents.push(String(values[0]));
      return sql === auditReadinessProbeSql ? { rows: [{ has_table_privilege: true }], rowCount: 1 } :
        sql === stepUpJtiSchemaCheckSql ? { rows: [{ exists: true }], rowCount: 1 } :
        { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as never,
  };
  const qualifiedClock = {
    sample: () => ({ bootTimeMs: 1_000 + (clock.now() - nowMs), utcMs: clock.now(), utcErrorBoundMs: 100 }),
  };
  const controlStateStore = new InMemoryControlStateStore({ now: () => clock.now() });
  const config = readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: new Date(v1ExpiresAtMs).toISOString(), ...env }), {
    readCredential: readFakeCredential, now: () => nowMs,
  });
  const deps: MondayRuntimeDeps = {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential, clock, qualifiedClock,
    auditSink: new AuditPgSink<BrokerReceipt>({ now: () => clock.now(), pool: okPool }),
    stepUpJtiStore: new PgStepUpJtiStore({ now: () => clock.now(), pool: okPool }),
    controlStateStore, siteLoginBackend: readySiteLoginBackend, stepUpProofSource: readyProofSource,
    host: '127.0.0.1', log: () => {}, brokerGenerationPool: pool,
  };
  const runtime = createMondayRemoteRuntime(config, deps);
  await runtime.start();
  t.after(async () => { const stopping = runtime.stop(); clock.advance(5_000); await stopping; });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { runtime, clock, row, controlStateStore, heartbeatFailure, auditEvents, qualifiedClock, flush };
}

for (const setting of [undefined, 'off'] as const) {
  test(`the trunk hello ${setting ? 'drops' : 'offers'} the link question with REMOTE_TRUNK_LINK_QUERY ${setting ?? 'unset'}`, async (t) => {
    const { runtime, clock, flush } = await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt), {},
      setting ? { REMOTE_TRUNK_LINK_QUERY: setting } : {});
    for (let i = 0; i < 8; i++) { clock.advance(1_500); await flush(); }
    const peer = new RuntimePeer();
    assert.ok(runtime.trunk.dial(new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: upgradeHeaders }), peer));
    const hello = peer.last('hello');
    assert.equal(hello.linkQuery, setting ? undefined : 1);
    const asked = { nodeId: 'ws-1', enrolmentRef: 'remote-pinned-node', protocolVersions: [1, 2], clientTime: hello.serverTime };
    const signature = sign(null, canonicalBytes({ t: 'link.query', nonce: hello.nonce, meshId: hello.meshId,
      endpoint: hello.endpoint, tenantId: hello.tenantId, serverTime: hello.serverTime, ...asked }), ed25519.privateKey).toString('base64');
    peer.send({ v: 1, t: 'link.query', ch: 0, s: 1, ...asked, signature });
    await flush();
    if (setting) assert.equal(peer.last('err').code, 'unexpected-record-before-active');
    else assert.equal(peer.last('link.state').state, 'clear');
  });
}

test('losing the qualified clock records the cause on the lease receipt', async t => {
  const { runtime, clock, qualifiedClock, flush } = await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt));
  const records = t.mock.method(runtime.audit, 'record');
  t.mock.method(qualifiedClock, 'sample', () => null);
  for (let i = 0; i < 4; i++) { clock.advance(1_500); await flush(); }
  const loss = records.mock.calls.find(call => call.arguments[0] === 'broker-generation-unconfirmed');
  assert.equal(loss?.arguments[2]?.reason, 'clock');
});

test('should announce the end of the predecessor barrier to a page opened during the barrier', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const { pool, heartbeatFailure } = fakeGenerationPool();
  const okPool = {
    query: (async (sql: string) => {
      if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
      if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: true }], rowCount: 1 };
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as never,
  };
  const origin = 'https://preprod.remote.sent-tech.ca';
  const cookie = '__Host-remote_session=owner-tok';
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  const runtime = createMondayRemoteRuntime(config, {
    lookupApprovedKey: approvedKey(config),
    readCredential: readFakeCredential,
    clock,
    qualifiedClock: {
      sample: () => ({ bootTimeMs: 1_000 + (clock.now() - nowMs), utcMs: clock.now(), utcErrorBoundMs: 100 }),
    },
    siteLoginBackend: {
      isAvailable: () => true,
      mount(root, routes) {
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (req) =>
        req.headers.get('cookie') === cookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: clock.now() + 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: 'owner-sub',
            }
          : null,
    },
    stepUpProofSource: readyProofSource,
    auditSink: new AuditPgSink<BrokerReceipt>({ now: () => clock.now(), pool: okPool }),
    stepUpJtiStore: new PgStepUpJtiStore({ now: () => clock.now(), pool: okPool }),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1', log: () => {}, brokerGenerationPool: pool,
  });
  const ports = await runtime.start();
  t.after(async () => { const stopping = runtime.stop(); clock.advance(5_000); await stopping; });

  const browserWs = new WebSocket(`ws://127.0.0.1:${ports.publicPort}/ws/v1`, { headers: { origin, cookie } });
  t.after(() => browserWs.terminate());
  const received: Record<string, unknown>[] = [];
  browserWs.on('message', (data) => {
    received.push(JSON.parse(String(data)) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    browserWs.once('open', resolve);
    browserWs.once('error', reject);
  });
  const connStates = () => received.filter((r) => r.t === 'conn.state');
  const until = async (pred: () => boolean, what: string) => {
    const deadline = Date.now() + 5_000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await until(() => connStates().length >= 1, 'the first conn.state');
  assert.equal(connStates()[0].mode, 'restricted', 'the page opened during the barrier is restricted');
  assert.equal(connStates()[0].brokerFencePending, true);

  // Cross the 7 s predecessor barrier on the boot clock, watchdog tick by tick.
  for (let i = 0; i < 8; i++) { clock.advance(1_500); await new Promise((r) => setTimeout(r, 10)); }

  await until(
    () => connStates().some((r) => r.mode === 'full' && r.brokerFencePending === false),
    'a full conn.state after the barrier',
  );
  const full = connStates().findIndex((r) => r.mode === 'full' && r.brokerFencePending === false);
  assert.ok(full > 0, 'the full hint is a second conn.state, not the open-time one');

  // A page can also arrive after a single heartbeat error but before lease expiry.
  heartbeatFailure.fail = true;
  clock.advance(brokerHeartbeatMs);
  await setImmediate();
  const second = new WebSocket(browserWs.url, { headers: { origin, cookie } });
  t.after(() => second.terminate());
  const states: Record<string, unknown>[] = [];
  second.on('message', data => {
    const frame = JSON.parse(String(data));
    if (frame.t === 'conn.state') states.push(frame);
  });
  await until(() => states.length > 0, 'a page opened during a failed heartbeat');
  assert.equal(states[0].reason, 'broker-generation-unconfirmed');
  heartbeatFailure.fail = false;
  clock.advance(brokerHeartbeatMs);
  await until(() => states.at(-1)?.mode === 'full', 'reconfirmation without a reload');
  assert.equal(states.at(-1)?.lastStop, undefined);
});

test('R2 fix2 B1: watchdog in the bound window sends the hard-expiry notice, no recovery latch', async (t) => {
  const v1 = nowMs + 60_100;
  const { runtime, clock, controlStateStore, flush } = await runtimeWithFakeGeneration(t, v1);
  for (let i = 0; i < 8; i++) { clock.advance(1_500); await flush(); }
  const peer = new RuntimePeer();
  let seq = runtimeHandshake(runtime, peer);
  let ponged = 0;
  for (let i = 0; i < 32; i++) {
    clock.advance(1_500);
    await flush();
    const pings = peer.records().filter((f) => f.t === 'ping' && typeof f.probeId !== 'string');
    while (ponged < pings.length) { const p = pings[ponged++]; peer.send({ v: 1, t: 'pong', ch: 0, s: seq++, at: p.at }); }
  }
  // Fake time is now v1-100ms: the watchdog tick fired with utcUpper >= v1,
  // before the trunk monotonic timer (due at v1) could run.
  assert.equal(clock.now(), v1 - 100);
  assert.equal(
    peer.records().some((f) => f.t === 'err' && f.code === 'broker-generation-unconfirmed'), false,
    'the watchdog path must not close 1008 without the hard-expiry notice',
  );
  assert.equal(peer.last('enrol.lifecycle').kind, 'hard-expired');
  assert.deepEqual(peer.closeCodes, [1008]);
  assert.equal(controlStateStore.snapshot().mode, 'active', 'hard expiry must not latch recovery-required');
});

test('a site stop written by another broker closes the trunk silently', async (t) => {
  const { runtime, clock, row, controlStateStore, auditEvents, flush } =
    await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt));
  for (let i = 0; i < 8; i++) { clock.advance(1_500); await flush(); }
  const peer = new RuntimePeer();
  runtimeHandshake(runtime, peer);
  const before = peer.records();
  auditEvents.length = 0;
  // Another broker kills the node; the next heartbeat merges the full row.
  row.killed = true;
  row.state_generation += 1;
  clock.advance(2_000);
  await flush();
  await flush();
  // M1-r2: the kill is already durable in PostgreSQL, so this broker must
  // not write a second restrictive transition or a second audit receipt.
  assert.equal(
    controlStateStore.snapshot().stateGeneration, row.state_generation,
    'cross-broker kill discovery must not bump state_generation a second time',
  );
  assert.equal(
    auditEvents.filter((e) => e === 'site-kill-all').length, 0,
    'cross-broker kill discovery must not record a second site-kill-all',
  );
  assert.deepEqual(peer.records(), before);
  assert.deepEqual(peer.closeCodes, [1000]);
});

test('R2 fix3 M1-r2: a local kill is not re-fired by the next heartbeat', async (t) => {
  const { runtime, clock, row, controlStateStore, auditEvents, flush } =
    await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt));
  for (let i = 0; i < 8; i++) { clock.advance(1_500); await flush(); }
  // The local owner kill, exactly as siteLogin.kill drives the trunk: one
  // restrictive transition, one site-kill-all receipt.
  await runtime.trunk.killAll({ reason: 'owner-kill' });
  await flush();
  assert.equal(controlStateStore.snapshot().killed, true);
  const genAfterLocalKill = controlStateStore.snapshot().stateGeneration;
  assert.equal(auditEvents.filter((e) => e === 'site-kill-all').length, 1);
  // PostgreSQL now holds the same durable row; the next heartbeat merges it.
  row.killed = true;
  row.state_generation = genAfterLocalKill;
  auditEvents.length = 0;
  clock.advance(2_000);
  await flush();
  await flush();
  assert.equal(
    controlStateStore.snapshot().stateGeneration, genAfterLocalKill,
    'the heartbeat after a local kill must not bump state_generation again',
  );
  assert.equal(
    auditEvents.filter((e) => e === 'site-kill-all').length, 0,
    'the heartbeat after a local kill must not record a second site-kill-all',
  );
});

test('R2 fix3 M1-r2: booting against a killed row writes no restrict and no site-kill-all', async (t) => {
  const { clock, row, controlStateStore, auditEvents, flush } =
    await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt), { killed: true });
  await flush();
  await flush();
  assert.equal(controlStateStore.snapshot().killed, true, 'the claim row is merged');
  assert.equal(
    controlStateStore.snapshot().stateGeneration, row.state_generation,
    'boot must not bump state_generation behind the durable row',
  );
  assert.equal(
    auditEvents.filter((e) => e === 'site-kill-all').length, 0,
    'boot must not record a site-kill-all',
  );
  clock.advance(2_000);
  await flush();
  assert.equal(
    auditEvents.filter((e) => e === 'site-kill-all').length, 0,
    'the first heartbeat at boot must not record a site-kill-all either',
  );
});

test('PG silence fences the link until the same boot answers without creating a recovery latch', async (t) => {
  const { runtime, clock, controlStateStore, heartbeatFailure, flush } =
    await runtimeWithFakeGeneration(t, Date.parse(validExpiresAt));
  for (let i = 0; i < 7; i++) { clock.advance(1_500); await flush(); }
  clock.advance(1_600);
  await flush();
  const peer = new RuntimePeer();
  let nextSeq = runtimeHandshake(runtime, peer);
  let ponged = 0;
  const step = async () => {
    clock.advance(1_500);
    await flush();
    const pings = peer.records().filter((f) => f.t === 'ping' && typeof f.probeId !== 'string');
    while (ponged < pings.length) { const p = pings[ponged++]; peer.send({ v: 1, t: 'pong', ch: 0, s: nextSeq++, at: p.at }); }
  };
  // PostgreSQL goes down on the heartbeat leg, far from the timebox ceiling:
  // the authority watchdog must classify this as a non-hard loss.
  heartbeatFailure.fail = true;
  for (let i = 0; i < 12 && peer.closeCodes.length === 0; i++) await step();
  assert.equal(
    peer.records().some((f) => f.t === 'err' && f.code === 'broker-generation-unconfirmed'), true,
    'a non-hard authority loss closes with broker-generation-unconfirmed',
  );
  assert.equal(
    peer.records().some((f) => f.t === 'enrol.lifecycle'), false,
    'a non-hard authority loss sends no hard-expired notice',
  );
  assert.deepEqual(peer.closeCodes, [1008]);
  assert.equal(peer.last('err').retryable, true);
  assert.equal(controlStateStore.snapshot().mode, 'active');
  heartbeatFailure.fail = false;
  await step();
  await step();
  runtimeHandshake(runtime, new RuntimePeer());
  assert.equal(runtime.trunk.activeLinkCount(), 1);
});

test('R2 fix3 m3-r2: explicit hardExpiry:false wins over the clock fallback in the final window', async (t) => {
  const v1 = nowMs + 60_100;
  const { runtime, clock, controlStateStore, heartbeatFailure, flush } =
    await runtimeWithFakeGeneration(t, v1);
  for (let i = 0; i < 7; i++) { clock.advance(1_500); await flush(); }
  clock.advance(1_600);
  await flush();
  const peer = new RuntimePeer();
  let nextSeq = runtimeHandshake(runtime, peer);
  let ponged = 0;
  const step = async () => {
    clock.advance(1_500);
    await flush();
    const pings = peer.records().filter((f) => f.t === 'ping' && typeof f.probeId !== 'string');
    while (ponged < pings.length) { const p = pings[ponged++]; peer.send({ v: 1, t: 'pong', ch: 0, s: nextSeq++, at: p.at }); }
  };
  // Keep heartbeats succeeding until the last pre-outage sample is anchored
  // at rel 53_100 (window rel 58_800 < v1, never clamped): the watchdog then
  // fires inside [v1-100, v1) with hardExpiry:false. The clock fallback must
  // not override the explicit false into the hard-expiry path.
  while (clock.now() < nowMs + 54_100) await step();
  heartbeatFailure.fail = true;
  while (peer.closeCodes.length === 0 && clock.now() < v1 + 5_000) await step();
  assert.equal(
    peer.records().some((f) => f.t === 'err' && f.code === 'broker-generation-unconfirmed'), true,
    'the explicit hardExpiry:false path closes with broker-generation-unconfirmed',
  );
  assert.equal(
    peer.records().some((f) => f.t === 'enrol.lifecycle'), false,
    'the clock fallback must not turn a non-hard loss into hard expiry',
  );
  assert.deepEqual(peer.closeCodes, [1008]);
  assert.equal(controlStateStore.snapshot().mode, 'active', 'silence is not an unclean restart');
});

test('fix A: the broker label adopts only committed generations, never an unpersisted memory restriction', async (t) => {
  const clock = new Clock();
  const store = new InMemoryControlStateStore({ now: clock.now });
  const adopted: number[] = [];
  const generation = fakeClaimedBrokerGeneration(clock);
  const adopt = generation.adoptStateGeneration.bind(generation);
  await liveRuntime(t, {}, undefined, {
    clock, controlStateStore: store,
    brokerGeneration: { ...generation, adoptStateGeneration: (n: number) => { adopted.push(n); adopt(n); } },
  });
  adopted.length = 0;
  store.setDbAvailable(false);
  await store.restrict('quarantined', { reason: 'test' });
  assert.deepEqual(adopted, [], 'an unpersisted local transition never reaches ready or renewal');
  store.setDbAvailable(true);
  await store.restrict('killed', { reason: 'owner-kill' });
  const stopped = store.snapshot().stateGeneration;
  assert.deepEqual(adopted, [stopped]);
  assert.equal(generation.state().stateGeneration, stopped);
});

test('§4 retry: a released order is lifted under a later stop, current orders need a confirmed read', async (t) => {
  const clock = new Clock();
  const store = new InMemoryControlStateStore({ now: clock.now });
  const live = await liveRuntime(t, {}, undefined, { clock, controlStateStore: store });
  const stop = async (id: string) => {
    const reply = await live.request('/api/v1/kill', { method: 'POST', headers: { 'Idempotency-Key': id } });
    return { status: reply.status, retryAfter: reply.headers.get('retry-after'), body: await reply.json() as Record<string, unknown> };
  };
  const a = 'order-aaaaaaaaaaaaaaaa';
  const b = 'order-bbbbbbbbbbbbbbbb';
  const c = 'order-cccccccccccccccc';
  assert.equal((await stop(a)).status, 200);
  const stopped = store.snapshot().stateGeneration;
  assert.equal((await store.permit('reactivate', stopped, 'other', undefined, 'release-aaaaaaaaaaaa')).ok, true);
  // An older site stops again without a receipt.
  store.mergeRow({ killed: true, state_generation: stopped + 2, control_orders: {
    [a]: store.receipt(a)!, 'release-aaaaaaaaaaaa': store.receipt('release-aaaaaaaaaaaa')! } });
  const lifted = await stop(a);
  assert.equal(lifted.status, 409);
  assert.deepEqual(lifted.body, { code: 'order-lifted', orderId: a, fenced: true, persisted: false, enforced: false, ok: false,
    stateGeneration: String(stopped + 2) });
  assert.equal(store.snapshot().stateGeneration, stopped + 2, 'a known retired order has no effect');
  // A release receipt is never a stop.
  assert.equal((await stop('release-aaaaaaaaaaaa')).body.code, 'order-conflict');
  // Two stops after the same release are both current.
  assert.equal((await stop(b)).status, 200);
  assert.equal((await stop(c)).status, 200);
  assert.equal((await stop(b)).status, 200);
  assert.equal(store.snapshot().orderId, c);
  // Without a confirmed read, a known current order is pending, never done.
  t.mock.method(store, 'refresh', async () => false);
  const pending = await stop(b);
  assert.deepEqual([pending.status, pending.retryAfter, pending.body.code, pending.body.persisted], [503, '2', 'stop-pending', false]);
});
