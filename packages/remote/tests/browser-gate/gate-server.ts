// RC3 browser gate: a self-contained, hand-composed Remote deployment that a
// real Chromium drives end to end. Everything is the production code — the
// RC2 broker, the trunk adapter, the live auth-hono site login, the step-up
// gate, the shared Cluster Mesh instance and its upgrade bridge, the built
// terminal UI — except the durable PostgreSQL stores, which run against the
// same in-process fake pools the acceptance tests use, and the IdP, which is
// a pinned-endpoint gate issuer intercepted in-process through the library's
// `fetchImpl` seam. The RC3 gate path is the production one:
// real browser → shared mesh (plugin + upgrade bridge + account authority) →
// broker → trunk → a real interactive bash on this host.
//
// Startup order matters: the broker generation is claimed and the predecessor
// barrier completes (r4 §4.3.9, ~7 s) BEFORE the workstation dials the trunk,
// so every ceremony below runs with the generation confirmed and authority
// renewable. The four ceremonies the driver executes:
//   1. success      — Take control → popup ceremony → grant → echo → release
//   2. refusal      — the workstation refuses the acquire after the proof
//   3. cancellation — the popup is closed mid-ceremony
//   4. expiry       — the acquire challenge outlives its 300 s TTL

import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign as edSign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { SiteLoginPolicy } from '@sentropic/auth-hono/site-login';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
// The Makefile copies the bridge closure (upgrade-bridge, mounts,
// namespace-registry) from the sibling cluster-mesh sources into `.cm/` with
// `.js` specifiers rewritten to `.ts` — same pattern as `test-remote`.
import { createClusterMeshUpgradeBridge } from '../../.cm/hono/upgrade-bridge.ts';
import { BrokerAudit } from '../../src/audit/broker.ts';
import type { BrokerReceipt } from '../../src/audit/broker.ts';
import { systemClock } from '../../src/broker/protocol.ts';
import { canonicalBytes, FrameDecoder, LinkSequence, TRUNK_RECORD_MAX_BYTES, encodeRecord } from '../../src/server/jcs-wire.ts';
import {
  brokerAdvanceWatermarkSql,
  brokerClaimSql,
  brokerCleanStopSql,
  brokerHeartbeatSql,
  brokerReleaseSql,
  createBrokerGeneration,
} from '../../src/server/broker-generation.ts';
import type { BrokerGenerationPool } from '../../src/server/broker-generation.ts';
import { InMemoryControlStateStore } from '../../src/server/control-state-store.ts';
import { createRemoteFeatureModule } from '../../src/server/feature.ts';
import { createRemoteNodeHandler } from '../../src/server/mesh.ts';
import { createRemoteMeshUpgrade } from '../../src/server/mesh-upgrade.ts';
import { createRemoteServer } from '../../src/server/remote.ts';
import { createSiteLoginAdapter } from '../../src/server/site-login-adapter.ts';
import { PgStepUpJtiStore, createStepUpGate, stepUpJtiConsumeSql, stepUpJtiPruneSql } from '../../src/server/step-up.ts';
import { mountControlRoutes, stepUpDonePath } from '../../src/server/control-routes.ts';
import { createStaticTrunkAdapter } from '../../src/server/trunk-v1-static.ts';
import type { StaticTrunkAdapter } from '../../src/server/trunk-v1-static.ts';
import { buildContentSecurityPolicy } from '../../src/main.ts';
import { buildSiteLoginPolicy, createLiveAuth } from '../../src/auth/site-login-live.ts';
import type { LiveAuth } from '../../src/auth/site-login-live.ts';
import type { ConsumedStepUpJtiRecord } from '../../src/ports/remote.ts';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const port = 8443;
const origin = `https://remote.gate.test:${port}`;
const cookieName = '__Host-remote_session';
const meshId = 'remote-preprod';
const tenantId = 'sentropic';
const ownerUserId = 'owner-sub';
const nodeId = 'ws-gate-1';
const enrolmentRef = 'gate-pinned-node';
const endpoint = `${origin}/trunk/v1`;
const issuer = `${origin}/idp`;
const clientId = 'remote-gate';
const clientSecret = 'gate-secret';
const redirectUri = `${origin}/auth/callback`;
const uiDistDir = resolve(process.cwd(), 'dist/ui');
const v1ExpiresAtMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
const log = (message: string) => { process.stdout.write(`[gate] ${message}\n`); };

// The pinned workstation key pair: the trunk adapter verifies with the public
// half, the in-process workstation driver signs with the private half.
const nodeKeys = generateKeyPairSync('ed25519');
// The gate issuer key pair for the hand-rolled EdDSA id_token.
const idpKeys = generateKeyPairSync('ed25519');
const idpKid = 'gate-kid-1';

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** Raw 32-byte Ed25519 public key (SPKI DER trailer). */
function rawEd25519Public(key: KeyObject): Buffer {
  const der = key.export({ type: 'spki', format: 'der' });
  return Buffer.from(der.subarray(der.length - 32));
}

// ---------------------------------------------------------------------------
// In-process driver state, exposed through the gate routes
// ---------------------------------------------------------------------------

interface GateEvent { readonly at: number; readonly t: string; readonly [key: string]: unknown }
const events: GateEvent[] = [];
function recordEvent(t: string, fields: Record<string, unknown> = {}): void {
  events.push({ at: Date.now(), t, ...fields });
  if (events.length > 1_000) events.splice(0, events.length - 1_000);
}

let refuseAcquire = false;
let driverReady = false;

// ---------------------------------------------------------------------------
// Fake durable stores: one dispatching pool shared by the generation module
// and the step-up JTI store (r3-acceptance patterns, no I/O).
// ---------------------------------------------------------------------------

const controlRow: {
  broker_generation: number;
  boot_id: string | null;
  killed: boolean;
  quarantined: boolean;
  recovery_required: boolean;
  revoked_node_fingerprints: string[];
  run_state: 'running' | 'clean';
  state_generation: number;
  fenced_through_generation: number;
} = {
  broker_generation: 0,
  boot_id: null,
  killed: false,
  quarantined: false,
  recovery_required: false,
  revoked_node_fingerprints: [],
  run_state: 'clean',
  state_generation: 0,
  fenced_through_generation: 0,
};
const consumedJti = new Set<string>();
const fullRow = () => ({ ...controlRow });

const fakePool = {
  query: (async (sql: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    if (sql === brokerClaimSql) {
      controlRow.broker_generation += 1;
      controlRow.boot_id = values[0] as string;
      controlRow.recovery_required = controlRow.recovery_required || controlRow.run_state === 'running';
      controlRow.run_state = 'running';
      controlRow.state_generation += 1;
      return { rows: [fullRow()], rowCount: 1 };
    }
    if (sql === brokerHeartbeatSql) {
      if (controlRow.broker_generation !== Number(values[0]) || controlRow.boot_id !== values[1] ||
          controlRow.run_state !== 'running') {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [fullRow()], rowCount: 1 };
    }
    if (sql === brokerAdvanceWatermarkSql) {
      if (controlRow.broker_generation !== Number(values[0]) || controlRow.boot_id !== values[1] ||
          controlRow.run_state !== 'running') {
        return { rows: [], rowCount: 0 };
      }
      controlRow.fenced_through_generation = Math.max(controlRow.fenced_through_generation, Number(values[2]) - 1);
      return { rows: [fullRow()], rowCount: 1 };
    }
    if (sql === brokerCleanStopSql) {
      if (controlRow.broker_generation === Number(values[0]) && controlRow.boot_id === values[1] &&
          controlRow.run_state === 'running') {
        controlRow.run_state = 'clean';
        return { rows: [fullRow()], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql === brokerReleaseSql) return { rows: [], rowCount: 0 };
    if (sql === 'select 1') return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.startsWith('insert into remote.step_up_jti')) {
      const jti = String(values[0]).toLowerCase();
      if (consumedJti.has(jti)) return { rows: [], rowCount: 0 };
      consumedJti.add(jti);
      return { rows: [{ jti }], rowCount: 1 };
    }
    if (sql === stepUpJtiPruneSql) return { rows: [{ purged: 0 }], rowCount: 1 };
    throw new Error('gate fake pool: unexpected SQL: ' + sql);
  }) as BrokerGenerationPool['query'],
  on(_event: 'error', _listener: (error: Error) => void): unknown { return undefined; },
  async end(): Promise<void> {},
} as unknown as BrokerGenerationPool;

// ---------------------------------------------------------------------------
// Broker audit (in-memory sink), control state and broker generation
// ---------------------------------------------------------------------------

const auditReceipts: BrokerReceipt[] = [];
const audit = new BrokerAudit({
  log: () => undefined,
  metric: () => undefined,
  audit: { isReady: () => true, append: async (receipt: BrokerReceipt) => { auditReceipts.push(receipt); } },
});

const clock = systemClock;
const controlState = new InMemoryControlStateStore({ now: () => clock.now() });

let trunk: StaticTrunkAdapter;
let server: ReturnType<typeof createRemoteServer>;

const brokerGeneration = createBrokerGeneration({
  pool: fakePool,
  clock,
  hooks: {
    onSuperseded: () => { log('broker superseded: fencing'); server?.invalidateAuthorizations('superseded'); },
    onGenerationLost: () => { log('broker generation lost: fencing'); server?.invalidateAuthorizations('generation-unconfirmed'); },
    onAuthorityExpired: () => { log('broker authority expired: fencing'); server?.invalidateAuthorizations('authority-expired'); },
    onHeartbeatRow: (row) => {
      controlState.mergeRow?.(row);
      const st = brokerGeneration.state();
      if (brokerGeneration.barrierComplete() && brokerGeneration.authorityValid() &&
          st.brokerGeneration !== null && st.bootId !== null && st.authorityExpiresAtMs !== null) {
        trunk?.renewAuthority({
          brokerGeneration: st.brokerGeneration,
          bootId: st.bootId,
          stateGeneration: st.stateGeneration,
          trunkId: '',
          authorityExpiresAtMs: st.authorityExpiresAtMs,
        });
      }
    },
    onBarrierComplete: () => { audit.record('predecessor-barrier-complete'); log('predecessor barrier complete'); },
  },
});

trunk = createStaticTrunkAdapter({
  meshId,
  endpoint,
  tenantId,
  userId: ownerUserId,
  nodeId,
  enrolmentRef,
  publicKey: nodeKeys.publicKey,
  v1ExpiresAtMs,
  clock,
  audit,
  controlState,
  generationConfirmed: () => brokerGeneration.isConfirmed(),
  barrierComplete: () => brokerGeneration.barrierComplete(),
  authority: () => {
    const st = brokerGeneration.state();
    if (st.brokerGeneration === null || st.bootId === null || st.authorityExpiresAtMs === null) return undefined;
    return {
      brokerGeneration: st.brokerGeneration,
      bootId: st.bootId,
      stateGeneration: st.stateGeneration,
      trunkId: '',
      authorityExpiresAtMs: st.authorityExpiresAtMs,
    };
  },
  onFenceLocal: (reason) => { server?.invalidateAuthorizations(reason); },
});

// ---------------------------------------------------------------------------
// Gate issuer: pinned-endpoint OIDC answered in-process through fetchImpl.
// The library pins discovery, JWKS and the token endpoint byte for byte
// (auth-hono 0.19.2 oidc-client.ts); the authorize page is a real
// browser-navigated page served by the gate routes below.
// ---------------------------------------------------------------------------

const idpRawPublic = rawEd25519Public(idpKeys.publicKey);
const idpJwk = {
  kty: 'OKP', crv: 'Ed25519', x: b64url(idpRawPublic), alg: 'EdDSA', kid: idpKid, use: 'sig',
};

function mintIdToken(nonce: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'EdDSA', kid: idpKid, typ: 'JWT' };
  const payload = {
    iss: issuer,
    aud: clientId,
    sub: ownerUserId,
    acr: 'urn:sentropic:loa:passkey-fresh',
    amr: ['hwk', 'user', 'mfa'],
    auth_time: nowSec,
    jti: randomUUID(),
    nonce,
    tid: tenantId,
    email: 'owner@sentropic.test',
    email_verified: true,
    iat: nowSec,
    exp: nowSec + 600,
  };
  const signingInput = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(Buffer.from(JSON.stringify(payload)))}`;
  const signature = edSign(null, Buffer.from(signingInput), idpKeys.privateKey);
  return `${signingInput}.${b64url(signature)}`;
}

const authorizePath = '/idp/api/v1/auth/oauth/authorize';
const tokenPath = '/idp/api/v1/auth/oauth/token';

function gateIssuerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const respond = (body: unknown): Response => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
  if (url === `${issuer}/.well-known/openid-configuration`) {
    return Promise.resolve(respond({
      issuer,
      authorization_endpoint: `${issuer}/api/v1/auth/oauth/authorize`,
      token_endpoint: `${issuer}/api/v1/auth/oauth/token`,
      jwks_uri: `${issuer}/.well-known/jwks.json`,
    }));
  }
  if (url === `${issuer}/.well-known/jwks.json`) {
    return Promise.resolve(respond({ keys: [idpJwk] }));
  }
  if (url === `${issuer}/api/v1/auth/oauth/token`) {
    const body = String(init?.body ?? '');
    const params = new URLSearchParams(body);
    const code = params.get('code') ?? '';
    let nonce = '';
    let minted = false;
    try {
      const decoded = JSON.parse(Buffer.from(code, 'base64url').toString('utf8')) as { nonce?: string };
      if (typeof decoded.nonce === 'string') nonce = decoded.nonce;
      minted = true;
    } catch { /* a code the gate did not mint answers a token error */ }
    if (!minted || !nonce) {
      return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      }));
    }
    return Promise.resolve(respond({ id_token: mintIdToken(nonce), token_type: 'Bearer' }));
  }
  return Promise.resolve(new Response(null, { status: 404 }));
}

// ---------------------------------------------------------------------------
// Live auth-hono site login, step-up gate and site-login adapter
// ---------------------------------------------------------------------------

const sessionKey = randomBytes(32);
const jtiStore = new PgStepUpJtiStore({ pool: fakePool as never, now: () => clock.now() });

const basePolicy = buildSiteLoginPolicy({
  publicOrigin: origin,
  meshId,
  tenantId,
  issuer,
  clientId,
  clientSecret,
  redirectUri,
  cookieName: cookieName as `__Host-${string}`,
  sessionKey,
  allowedUserIds: [ownerUserId],
  allowedStepUpReturnPaths: [stepUpDonePath],
  stepUpJtiStore: {
    markConsumed: (jti: string, record?: ConsumedStepUpJtiRecord) => jtiStore.markConsumed(jti, record),
  },
  now: () => clock.now(),
});
const policy: SiteLoginPolicy = { ...basePolicy, fetchImpl: gateIssuerFetch as typeof fetch };
const liveAuth: LiveAuth = createLiveAuth(policy);

const stepUpGate = createStepUpGate({
  proofSource: liveAuth.proofSource,
  jtiStore,
  clock,
  log,
  libraryConsume: async (request) => {
    const consumed = await liveAuth.handle.consumeStepUpProof({
      siteSessionId: request.siteSessionId,
      userId: request.userId,
      purpose: request.purpose,
      targetId: request.targetId,
      binding: { kind: request.binding.kind, value: request.binding.value },
    });
    if (!consumed.ok) return { ok: false, code: consumed.code };
    return {
      ok: true,
      jti: consumed.proof.jti,
      expiresAtMs: consumed.proof.expiresAt,
      authorizationExpiresAtMs: consumed.authorization.expiresAt,
    };
  },
});

const siteLogin = createSiteLoginAdapter({
  backend: liveAuth.backend,
  origin,
  cookieName,
  meshId,
  tenantId,
  ownerUserId,
  audit,
  onLogout: (siteSessionId) => { liveAuth.forgetSession(siteSessionId); server.logout(siteSessionId); },
  kill: async () => ({
    fenced: true,
    persisted: true,
    workstationAcked: false,
    stateGeneration: String(controlState.snapshot().stateGeneration),
  }),
});

// ---------------------------------------------------------------------------
// Remote root: control routes (popup HTML + recovery) then the broker server.
// The site-login router mounts at /auth inside createRemoteServer.
// ---------------------------------------------------------------------------

const app = new Hono();
const csp = buildContentSecurityPolicy(origin);

mountControlRoutes(app, {
  origin,
  meshId,
  tenantId,
  keyFingerprint: trunk.keyFingerprint,
  uiDistDir,
  csp,
  audit,
  controlState,
  stepUpGate,
  stepUpCeremony: liveAuth.ceremony,
  recovery: {
    reserveRecoveryChallenge: (id) => server.reserveRecoveryChallenge(id),
    releaseRecoveryChallenge: (id) => server.releaseRecoveryChallenge(id),
    completeRecoveryChallenge: (id, outcome) => server.completeRecoveryChallenge(id, outcome),
    isRecoveryChallengeContended: (id) => server.isRecoveryChallengeContended(id),
    authorizationFence: () => server.authorizationFence(),
    refreshConnState: () => server.refreshConnState(),
    isConnectionLive: (connectionId, siteSessionId) => server.isConnectionLive(connectionId, siteSessionId),
    redeemStartTicket: (ticket) => server.redeemStartTicket(ticket),
  },
  isGenerationConfirmed: () => brokerGeneration.isConfirmed(),
  barrierComplete: () => brokerGeneration.barrierComplete(),
  authorityValid: () => brokerGeneration.authorityValid(),
  authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
  clockQualified: () => true,
  brokerCaller: () => {
    const st = brokerGeneration.state();
    return st.brokerGeneration !== null && st.bootId !== null
      ? { brokerGeneration: st.brokerGeneration, bootId: st.bootId }
      : undefined;
  },
  verifyOwnerSession: (request) => siteLogin.verifyOwnerSession(request),
  clock,
  auditTimeoutMs: 500,
});

const gateUpgrades = createRemoteMeshUpgrade({ origin, cookieName, audit, trunk });

server = createRemoteServer({
  root: app,
  origin,
  cookieName,
  siteLogin,
  browser: gateUpgrades.browserPort,
  trunk,
  audit,
  clock,
  stepUpGate,
  durableAudit: true,
  termInBatchMs: 5,
  auditTimeoutMs: 500,
  v1ExpiresAtMs,
  controlState,
  isGenerationConfirmed: () => brokerGeneration.isConfirmed(),
  clockQualified: () => true,
  authorityValid: () => brokerGeneration.authorityValid(),
  authorityExpiresAtMs: () => brokerGeneration.state().authorityExpiresAtMs,
  barrierComplete: () => brokerGeneration.barrierComplete(),
  brokerIdentity: () => {
    const st = brokerGeneration.state();
    return st.brokerGeneration !== null && st.bootId !== null
      ? { brokerGeneration: st.brokerGeneration, bootId: st.bootId }
      : undefined;
  },
  revokeStepUpAuthorizations: (siteSessionId) => {
    void liveAuth.ceremony.revokeStepUpAuthorizations(siteSessionId).catch(() => undefined);
  },
  pinnedKeyFingerprint: trunk.keyFingerprint,
  canMutate: async () => true,
});

// ---------------------------------------------------------------------------
// Shared Cluster Mesh: the same runtime/plugin/bridge composition as the RC2
// loopback, carrying the remote namespace and both upgrade paths.
// ---------------------------------------------------------------------------

const meshReceipts: unknown[] = [];
const runtime = createClusterMeshRuntime({
  generationId: 'remote-gate-generation',
  config: { capacity: { poolSize: 1 } },
  context: {
    verify: async (input) => ({
      invocationId: input.invocationId,
      correlationId: input.correlationId,
      generationId: 'remote-gate-generation',
      principal: { principalId: ownerUserId, kind: 'human' as const, verifierId: 'gate' },
      workspace: { bindingId: 'gate-binding', workspaceId: 'gate-ws', revision: '1' },
      scopes: ['remote.control'],
      policyRevision: 'policy-1',
      issuedAt: new Date().toISOString(),
    }),
  },
  registration: {
    authorize: async () => { throw new Error('gate: cluster registration is not part of this gate'); },
  },
  receipts: { append: async (receipt) => { meshReceipts.push(receipt); } },
});

const feature = createRemoteFeatureModule({
  enabled: true,
  generationId: 'remote-gate-generation',
  claims: ['/api/v1'],
  createHandler: () => createRemoteNodeHandler(app, { origin }),
  createUpgrade: () => gateUpgrades.upgrade,
  unverifiedRefusals: { record() { /* refusals are expected for unverified probes */ } },
});

const plugin = createClusterMeshPlugin({ runtime, namespaces: [feature], mounts: { '/apps': '/' } });
const bridge = createClusterMeshUpgradeBridge({
  namespaces: [feature],
  mounts: { '/apps': '/' },
  context: runtime.context,
  receipts: runtime.receiptPort,
  generationId: runtime.generation.generationId,
});

// ---------------------------------------------------------------------------
// Gate-owned surface: the issuer authorize page, driver controls, and the
// static terminal UI — everything the mesh cannot claim ('/' is not a
// namespace claim by design).
// ---------------------------------------------------------------------------

const gateApp = new Hono();

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// The authorize page both ceremonies navigate to. CSP forbids inline script,
// so the state and nonce travel through a plain form POST.
gateApp.get(authorizePath, (context) => {
  const state = context.req.query('state');
  const nonce = context.req.query('nonce');
  if (!state || !nonce) return new Response(null, { status: 400 });
  return htmlResponse(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<title>Gate passkey</title></head><body><main id="gate-authorize">' +
    '<h1>Gate passkey confirmation</h1>' +
    '<form method="POST" action="/gate/idp/approve">' +
    `<input type="hidden" name="state" value="${escapeHtml(state)}">` +
    `<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">` +
    '<button type="submit" id="gate-approve">Confirm the passkey</button>' +
    '</form></main></body></html>',
  );
});

gateApp.post('/gate/idp/approve', async (context) => {
  const form = await context.req.raw.formData();
  const state = String(form.get('state') ?? '');
  const nonce = String(form.get('nonce') ?? '');
  if (!state || !nonce) return new Response(null, { status: 400 });
  const code = b64url(Buffer.from(JSON.stringify({ state, nonce })));
  recordEvent('idp-approve');
  return new Response(null, {
    status: 303,
    headers: {
      location: `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      'cache-control': 'no-store',
    },
  });
});

gateApp.get('/gate/ping', () => Response.json({
  ok: true,
  barrierComplete: brokerGeneration.barrierComplete(),
  confirmed: brokerGeneration.isConfirmed(),
  driver: driverReady,
}));

gateApp.get('/gate/events', () => Response.json({ events }));

gateApp.post('/gate/driver/op', async (context) => {
  const body = await context.req.raw.json().catch(() => ({})) as Record<string, unknown>;
  if (body.refuse === 'refused-recent-human') refuseAcquire = true;
  else refuseAcquire = false;
  return Response.json({ ok: true, refuseAcquire });
});

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

gateApp.get('*', async (context) => {
  const pathname = new URL(context.req.url).pathname;
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/u, '');
  const rootDir = resolve(uiDistDir);
  const target = resolve(rootDir, relativePath);
  if (target !== rootDir && !target.startsWith(rootDir + sep)) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  let body: Buffer;
  try {
    body = await readFile(target);
  } catch {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const ext = extname(target).toLowerCase();
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'content-type': contentTypes[ext] ?? 'application/octet-stream',
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    },
  });
});

// The mesh router reads the @hono/node-server bindings (incoming/outgoing)
// from context.env, so the listener's env argument threads through to both
// surfaces exactly as getRequestListener hands it to a bare app.fetch.
const dispatchFetch = async (request: Request, env?: unknown): Promise<Response> => {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/' || pathname.startsWith('/assets/') ||
      pathname.startsWith('/idp/') || pathname.startsWith('/gate/')) {
    return gateApp.fetch(request, env as never);
  }
  return plugin.fetch(request, env as never);
};

// ---------------------------------------------------------------------------
// Workstation driver: dials the trunk as the pinned node and serves one live
// interactive bash, using the real wire codec (canonical JCS frames).
// ---------------------------------------------------------------------------

interface DriverChannel {
  readonly ch: number;
  readonly sid: string;
  readonly generation: number | string;
  readonly incarnation: string;
  readonly shell: ReturnType<typeof spawn>;
  outSeq: number;
}

function startWorkstationDriver(): Promise<void> {
  return new Promise((resolveDriver, rejectDriver) => {
    const socket = new WebSocket(endpoint, { rejectUnauthorized: false });
    const decoder = new FrameDecoder();
    const inbound = new LinkSequence();
    const channels = new Map<number, DriverChannel>();
    const ledgers = new Map<number, { seq: number; bytes: number; limitSeq: number; limitBytes: number }>();
    const queues = new Map<number, { record: Record<string, unknown>; bytes: number }[]>();
    let outSeq = 0;
    let cataloguePending = false;
    // The trunk read-model requires catSeq to advance by exactly one per
    // record for the whole link (read-model.ts: lastCatSeq + 1), and a fresh
    // snapId per snapshot — a re-published catalogue starts where the last
    // one ended, never at 1 again.
    let catSeq = 0;
    let snapCounter = 0;
    let nextEpoch = 0;

    const ledger = (ch: number) => {
      let entry = ledgers.get(ch);
      if (!entry) {
        entry = { seq: 0, bytes: 0, limitSeq: 0, limitBytes: 0 };
        ledgers.set(ch, entry);
      }
      return entry;
    };
    const flush = (ch: number) => {
      const queue = queues.get(ch);
      if (!queue) return;
      while (queue.length > 0) {
        const entry = ledger(ch);
        const next = queue[0];
        if (entry.seq >= entry.limitSeq || entry.bytes + next.bytes > entry.limitBytes) return;
        queue.shift();
        entry.seq += 1;
        entry.bytes += next.bytes;
        send(next.record);
      }
    };
    const sendQueued = (record: Record<string, unknown>) => {
      const bytes = canonicalBytes(record).length;
      const entry = ledger(record.ch as number);
      if (entry.seq < entry.limitSeq && entry.bytes + bytes <= entry.limitBytes) {
        entry.seq += 1;
        entry.bytes += bytes;
        send(record);
      } else {
        const queue = queues.get(record.ch as number) ?? [];
        queue.push({ record, bytes });
        queues.set(record.ch as number, queue);
      }
    };
    const send = (record: Record<string, unknown>) => {
      socket.send(encodeRecord({ ...record, v: 1, s: ++outSeq }, TRUNK_RECORD_MAX_BYTES));
    };
    const publishCatalogue = () => {
      const snapId = `snap-${++snapCounter}`;
      sendQueued({
        t: 'cat.snapshot.part', ch: 1, catSeq: ++catSeq, nodeId, snapId, part: 0,
        rows: [{
          sid: 'gate-shell', operable: true, generation: 1, incarnation: 'inc-1',
          name: 'Gate shell', workStatus: 'working', cliHost: 'gate-host',
        }],
      });
      sendQueued({
        t: 'cat.snapshot.end', ch: 1, catSeq: ++catSeq, nodeId, snapId,
        partCount: 1, totalRows: 1, truncatedRows: 0,
      });
    };
    const replyTermOut = (channel: DriverChannel, data: Buffer) => {
      if (data.byteLength === 0 || socket.readyState !== WebSocket.OPEN) return;
      channel.outSeq += 1;
      recordEvent('term-out', { ch: channel.ch, bytes: data.byteLength, seq: channel.outSeq });
      sendQueued({
        t: 'term.out', ch: channel.ch, sid: channel.sid, incarnation: channel.incarnation,
        firstSeq: channel.outSeq, lastSeq: channel.outSeq, seg: 0, segLast: true,
        dataB64: data.toString('base64'),
      });
    };

    const fail = (message: string) => {
      recordEvent('driver-error', { message });
      socket.terminate();
      rejectDriver(new Error('workstation driver: ' + message));
    };

    socket.on('error', (error) => { fail(String(error)); });
    socket.on('open', () => { /* the trunk speaks first: hello */ });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) return fail('text frame on the trunk');
      let records: Record<string, unknown>[];
      try {
        records = decoder.push(new Uint8Array(data as Buffer));
      } catch {
        return fail('invalid frame');
      }
      for (const record of records) {
        if (!inbound.accept(record)) return fail('sequence error');
        const t = record.t;
        if (t === 'hello') {
          const payload = {
            nonce: record.nonce, meshId, endpoint, tenantId, serverTime: record.serverTime,
            nodeId, enrolmentRef, protocolVersions: [1, 2], clientTime: Date.now(),
          };
          const signature = edSign(null, canonicalBytes(payload), nodeKeys.privateKey);
          send({
            t: 'auth', ch: 0, nodeId, enrolmentRef, protocolVersions: [1, 2],
            clientTime: payload.clientTime, signature: signature.toString('base64'),
          });
          continue;
        }
        if (t === 'ready' || t === 'state.end' || t === 'state.active') {
          if (t === 'state.active') { driverReady = true; recordEvent('driver-active'); resolveDriver(); }
          continue;
        }
        if (t === 'state.begin') {
          const imageSha256 = createHash('sha256').update(canonicalBytes(record)).digest('hex');
          send({ t: 'state.applied', ch: 0, syncGeneration: 1, stateRevision: 0, imageSha256 });
          continue;
        }
        if (t === 'credit') {
          const entry = ledger(record.ch as number);
          entry.limitSeq = Math.max(entry.limitSeq, record.sendLimitSeq as number);
          entry.limitBytes = Math.max(entry.limitBytes, record.sendLimitBytes as number);
          flush(record.ch as number);
          continue;
        }
        if (t === 'watch.start') {
          recordEvent('watch-start');
          cataloguePending = true;
          publishCatalogue();
          continue;
        }
        if (t === 'watch.stop') { recordEvent('watch-stop'); continue; }
        if (t === 'ping') {
          const pong: Record<string, unknown> = { t: 'pong', ch: 0, at: record.at };
          if (typeof record.probeId === 'string') pong.probeId = record.probeId;
          send(pong);
          continue;
        }
        if (t === 'cat.refresh') { recordEvent('cat-refresh'); publishCatalogue(); continue; }
        if (t === 'err' || t === 'revoked' || t === 'bye' || t === 'enrol.lifecycle') {
          recordEvent(String(t), { code: record.code, reason: record.reason });
          continue;
        }
        const ch = record.ch as number;
        if (t === 'term.open') {
          recordEvent('term-open', { ch, sid: record.sid });
          const shell = spawn('/bin/bash', ['--norc', '--noediting', '-i'], { stdio: ['pipe', 'pipe', 'pipe'] });
          const channel: DriverChannel = {
            ch,
            sid: record.sid as string,
            generation: record.generation as number,
            incarnation: record.incarnation as string,
            shell,
            outSeq: 0,
          };
          channels.set(ch, channel);
          shell.stdout?.on('data', (chunk: Buffer) => replyTermOut(channel, chunk));
          shell.stderr?.on('data', (chunk: Buffer) => replyTermOut(channel, chunk));
          shell.on('exit', () => { recordEvent('shell-exit', { ch }); });
          shell.on('error', (error) => { recordEvent('shell-error', { ch, message: String(error) }); });
          send({
            t: 'term.opened', ch, sid: channel.sid, generation: channel.generation,
            incarnation: channel.incarnation,
            ...(record.shareRevision !== undefined ? { shareRevision: record.shareRevision } : {}),
            status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0,
            holderKind: 'none', size: { cols: 80, rows: 24 },
          });
          continue;
        }
        const channel = channels.get(ch);
        if (!channel) continue;
        if (t === 'term.in') {
          const raw = Buffer.from(record.dataB64 as string, 'base64');
          // Pipe-backed bash has no PTY line discipline (ICRNL), so translate CR -> LF.
          for (let i = 0; i < raw.length; i += 1) {
            if (raw[i] === 0x0d) raw[i] = 0x0a;
          }
          recordEvent('term-in', { ch, inSeq: record.inSeq, bytes: raw.byteLength });
          channel.shell.stdin?.write(raw);
          send({ t: 'term.in.ack', ch, inSeq: record.inSeq, result: 'applied' });
          continue;
        }
        if (t === 'term.ctl') {
          recordEvent('term-ctl', { ch, action: record.action, refused: refuseAcquire });
          if (record.action === 'acquire') {
            if (refuseAcquire) {
              send({
                t: 'term.ctl.state', ch, sid: channel.sid, generation: channel.generation,
                incarnation: channel.incarnation, state: 'refused-recent-human',
              });
            } else {
              send({
                t: 'term.ctl.state', ch, sid: channel.sid, generation: channel.generation,
                incarnation: channel.incarnation, state: 'granted', epoch: ++nextEpoch,
              });
            }
          }
          continue;
        }
        if (t === 'term.close') {
          recordEvent('term-close', { ch, sid: record.sid });
          try { channel.shell.kill('SIGTERM'); } catch { /* already gone */ }
          channel.shell.stdin?.end();
          channels.delete(ch);
          continue;
        }
        if (t === 'term.stop' || t === 'term.resize' || t === 'term.in.sync') {
          recordEvent(String(t), { ch });
          continue;
        }
        recordEvent('driver-unhandled', { t, ch });
      }
    });

    socket.on('close', () => { recordEvent('driver-socket-close'); });
  });
}

// ---------------------------------------------------------------------------
// TLS listener and boot
// ---------------------------------------------------------------------------

const tlsKey = process.env.GATE_TLS_KEY;
const tlsCert = process.env.GATE_TLS_CRT;
if (!tlsKey || !tlsCert) {
  process.stderr.write('gate-server: GATE_TLS_KEY and GATE_TLS_CRT are required\n');
  process.exit(1);
}

const tls = createServer({ key: readFileSync(tlsKey), cert: readFileSync(tlsCert) }, getRequestListener(dispatchFetch));
tls.on('upgrade', bridge.handle);

async function main(): Promise<void> {
  const claim = await brokerGeneration.claim();
  if (claim.kind !== 'claimed') throw new Error('gate: broker generation claim unavailable');
  if (claim.claim.recoveryRequired) throw new Error('gate: fake control row reported recovery required');
  brokerGeneration.start();
  await controlState.load().catch(() => false);
  const barrierDeadline = Date.now() + 30_000;
  while (!brokerGeneration.barrierComplete()) {
    if (Date.now() > barrierDeadline) throw new Error('gate: predecessor barrier never completed');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await new Promise<void>((resolve) => tls.listen(port, '0.0.0.0', () => resolve()));
  setInterval(() => { server.sweep(); }, 1_000).unref();
  // The workstation dials only after the barrier completed (an early dial is
  // refused 'broker-fence-pending'); the browser driver waits for /gate/ping
  // to report the trunk live before it starts.
  void startWorkstationDriver().then(
    () => { recordEvent('driver-ready'); log('workstation trunk live'); },
    (error) => {
      process.stderr.write(`gate-server: ${(error as Error).message}\n`);
      process.exit(1);
    },
  );
  recordEvent('gate-listening', { port, origin });
  log(`listening on ${origin} (barrier complete)`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`gate-server: ${(error as Error).message}\n`);
  process.exit(1);
});
