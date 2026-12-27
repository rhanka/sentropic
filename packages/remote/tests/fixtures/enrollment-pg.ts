import {
  signEnrolmentStatusRequest, signRefreshRequest, parseEnrolmentStatusOutcome,
  parseRefreshChallengeOutcome, parseRefreshOutcome,
} from '@sentropic/cluster-mesh/node-enrolment';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type pg from 'pg';
import { computeKeyFingerprint } from '../../src/server/control-state-store.ts';
import { createEnrollmentStore } from '../../src/server/enrollment-store.ts';
import { canonicalBytes } from '../../src/server/jcs-wire.ts';
import { liveRuntime } from './live/runtime.ts';
import { workstation } from './live/peers.ts';

export async function exerciseEnrollment(t: TestContext, db: pg.Client, database: { app: string; writer: string }) {
  const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: resolve('src/ui/shell') }, database);
  const { config, publicPort, request, clock, provider } = live;
  const { meshId, endpoint, publicOrigin } = config.base;
  const key = generateKeyPairSync('ed25519');
  const publicKey = key.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const nodeId = 'desktop';
  const laptop = generateKeyPairSync('ed25519');
  const signed = (step: string, body: Record<string, unknown>, invalid = false, signer = key) => {
    const sig = sign(null, canonicalBytes({ action: 'enrol.ceremony-' + step, ...body }),
      invalid ? live.privateKey : signer.privateKey).toString('base64');
    return fetch('http://127.0.0.1:' + publicPort + '/enrolment/v1/ceremony/' + step, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, sig }),
    });
  };
  const open = (bad = false, signer = key, id = nodeId, overrides = {}) => signed('open', {
    meshId, endpoint, userId: config.ownerUserId, tenantId: config.tenantId, nodeId: id,
    publicKey: signer.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
    deviceName: 'h2a-desktop', clientMeta: { clientVersion: '1.0', platform: 'linux', arch: 'x64' },
    usages: ['sessions.observe', 'sessions.operate'], instances: [], workspaceScope: 'personal', ...overrides,
  }, bad, signer);
  const poll = async ({ ceremonyRef, pollNonce }: { ceremonyRef: string; pollNonce: string }, invalid = false, signer = key) =>
    (await signed('poll', { ceremonyRef, pollNonce }, invalid, signer)).json();
  assert.equal((await open(true)).status, 401);
  for (const change of [
    { usages: ['sessions.observe'] },
    { usages: ['sessions.operate'] },
    { usages: ['sessions.observe', 'sessions.observe'] },
    { usages: ['sessions.observe', 'sessions.operate', 'artifacts.publish'] },
    { instances: [{ instanceId: 'i1', instancePublicKey: publicKey }] },
    { workspaceScope: 'all' },
    { tenantId: 'other' },
    { userId: 'other' },
  ]) {
    assert.equal((await open(false, key, nodeId, change)).status, 400);
  }
  // The swarm fans out one signed request per workstation, with no shared grant.
  const [opened, second] = await Promise.all([open(), open(false, laptop, 'laptop')]);
  const other = await second.json();
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  const challenge = await opened.json();
  const { ceremonyRef, code, fingerprint } = challenge;
  assert.notEqual(other.ceremonyRef, ceremonyRef);
  assert.notEqual(other.fingerprint, fingerprint);
  assert.deepEqual(await poll(other), { status: 'unknown' });
  assert.match(code, /^[A-Z2-7]{10}$/u);
  assert.match(fingerprint, /^([A-Z2-7]{4}-){3}[A-Z2-7]{4}$/u);
  assert.equal(Date.parse(challenge.expiresAt), clock.now() + 600000);
  const path = '/enrolment/approve?ceremonyRef=' + ceremonyRef;
  assert.equal(challenge.approvalUrl, publicOrigin + path);
  const guest = await fetch('http://127.0.0.1:' + publicPort + path, { redirect: 'manual' });
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get('location'), '/auth/login?return_to=' + encodeURIComponent(path));
  const shell = await request(path);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('referrer-policy'), 'same-origin');
  assert.equal((await request('/')).headers.get('referrer-policy'), 'no-referrer');
  assert.match(shell.headers.get('content-security-policy')!, /style-src 'self'/u);
  assert.doesNotMatch(await shell.text(), /style=|<style|https?:\/\//iu);
  assert.deepEqual(await poll(challenge, true), { status: 'unknown' });
  const replies = await Promise.all([poll(challenge), poll(challenge)]);
  const pending = replies.find(r => r.status === 'pending');
  assert.ok(pending?.pollNonce && pending.pollNonce !== challenge.pollNonce);
  assert.deepEqual(replies.find(r => r !== pending), { status: 'unknown' });
  assert.deepEqual(await poll(challenge), { status: 'unknown' });
  const post = (action: string, input = challenge, headers = {}) =>
    request('/api/v1/enrollment/' + action, { method: 'POST', headers,
      body: new URLSearchParams({ ceremonyRef: input.ceremonyRef, code: input.code,
        ...(action.endsWith('approve') ? { service: 'remote' } : {}) }) });
  assert.equal((await post('view', challenge, { origin: 'https://other.example' })).status, 403);
  assert.equal((await post('view', { ...challenge, code: 'WRONG' })).status, 403);
  assert.deepEqual(await (await post('view')).json(), {
    publicOrigin, deviceName: 'h2a-desktop', fingerprint, usages: ['sessions.observe', 'sessions.operate'],
  });
  for (const services of [[], ['pages'], ['remote', 'pages']]) {
    const body = new URLSearchParams({ ceremonyRef, code });
    for (const service of services) body.append('service', service);
    for (const action of ['start-approve', 'approve']) {
      assert.equal((await request('/api/v1/enrollment/' + action, { method: 'POST', body })).status, 400);
    }
  }
  const decide = async (action: string, input = challenge) => {
    assert.equal((await post(action, input)).status, 403);
    const start = await post('start-' + action, input);
    assert.equal(start.status, 303);
    assert.equal((await request(provider.approve(start.headers.get('location')!, clock.now()))).status, 303);
    assert.equal((await post(action === 'approve' ? 'deny' : 'approve', input)).status, 403);
    if (action === 'approve') assert.equal((await post('approve', other)).status, 403);
    const decision = await post(action, input);
    assert.equal(decision.status, 200, await decision.text());
    assert.equal((await post(action, input)).status, 410);
  };
  await decide('approve');
  const approved = await poll({ ceremonyRef, pollNonce: pending.pollNonce });
  assert.equal(approved.status, 'enrolled');
  assert.match(approved.enrolmentRef, /^er_[A-Za-z0-9_-]+$/u);
  const stillPending = await poll(other, false, laptop);
  assert.equal(stillPending.status, 'pending');
  await decide('deny', other);
  assert.equal((await poll({ ...other, pollNonce: stillPending.pollNonce }, false, laptop)).status, 'denied');
  const grants = await db.query(
    'select node_id, accepted_services, usages::jsonb as usages from remote.cme_enrolments where node_id=any($1)',
    [[nodeId, 'laptop']]);
  assert.deepEqual(grants.rows, [{ node_id: nodeId, accepted_services: ['remote'], usages: ['sessions.observe', 'sessions.operate'] }]);
  const policy = await db.query('select usages_enabled::jsonb as usages from remote.cme_tenant_policies where tenant_id=$1', [config.tenantId]);
  assert.deepEqual(policy.rows, [{ usages: ['sessions.observe', 'sessions.operate'] }]);
  const reader = createEnrollmentStore(config, database.app,
    { isReady: () => true, append: async () => {} }, clock.now, () => {});
  try {
    assert.equal((await reader.lookup(nodeId, approved.enrolmentRef))?.operate, true);
  } finally {
    await reader.close();
  }
  const postNode = (path: string, body: unknown, headers = {}) =>
    fetch('http://127.0.0.1:' + publicPort + '/enrolment/v1/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
  const binding = { meshId, endpoint, tenantId: config.tenantId, nodeId, enrolmentRef: approved.enrolmentRef };
  const clientTime = new Date(clock.now()).toISOString();
  const statusRequest = (nonce: string, signer = key) =>
    signEnrolmentStatusRequest({ ...binding, nonce, clientTime }, signer.privateKey);
  const status = async (payload: unknown) => {
    const reply = await postNode('status', payload);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    return parseEnrolmentStatusOutcome(await reply.json())?.status;
  };
  const first = statusRequest('status-00000000001');
  for (const headers of [{ authorization: 'Bearer invalid' }, { cookie: 'test=1' }, { origin: publicOrigin }]) {
    assert.equal((await postNode('status', first, headers)).status, 400);
  }
  assert.equal(await status(statusRequest('status-00000000001', laptop)), 'unknown');
  assert.equal(await status(first), 'active');
  assert.equal(await status(first), 'unknown');
  const lease = parseRefreshChallengeOutcome(await (await postNode('refresh/challenge', binding)).json());
  assert.ok(lease);
  const renewal = { ...binding, clientTime, refreshNonce: lease.refreshNonce,
    clientMeta: { clientVersion: '1.0', platform: 'linux', arch: 'x64' } };
  assert.equal((await postNode('refresh', signRefreshRequest(renewal, laptop.privateKey))).status, 401);
  const signedRenewal = signRefreshRequest(renewal, key.privateKey);
  await db.query('update remote.v1_control_state set killed=true, revoked_node_fingerprints=array[$1]::text[]',
    [computeKeyFingerprint(key.publicKey)]);
  assert.equal((await postNode('refresh', signedRenewal)).status, 403);
  await db.query("update remote.v1_control_state set revoked_node_fingerprints='{}', quarantined=true");
  assert.equal((await postNode('refresh', signedRenewal)).status, 403);
  await db.query("update remote.v1_control_state set quarantined=false, killed=true");
  const held = await postNode('refresh', signedRenewal);
  assert.equal(held.status, 503);
  assert.equal(held.headers.get('retry-after'), '5');
  assert.deepEqual(await held.json(), { code: 'refresh-unavailable', retryable: true, retryAfterSec: 5 });
  await db.query("update remote.v1_control_state set killed=false");
  const renewed = parseRefreshOutcome(await (await postNode('refresh', signedRenewal)).json());
  assert.ok(renewed);
  assert.equal(renewed.hardExpiresAt, approved.hardExpiresAt);
  assert.equal(renewed.stepUpRequired, false);
  assert.equal((await postNode('refresh', signedRenewal)).status, 401);
  const peer = (ref: string) => ({ ...live, privateKey: key.privateKey, config: { ...config, nodeId, enrollmentRef: ref } });
  await workstation(t, peer('er_unknown'), [], 'err');
  await workstation(t, live, []);
  const active = await workstation(t, peer(approved.enrolmentRef), []);
  const [ready] = active.all('ready');
  const hard = Math.min(config.v1ExpiresAtMs, Date.parse(renewed.hardExpiresAt), Date.parse(renewed.refreshExpiresAt));
  assert.ok(Date.parse(renewed.linkAuthExpiresAt) < hard);
  assert.equal(Date.parse(ready.hardExpiresAt), hard, 'a renewable link deadline cannot end the worker');
  assert.ok(ready.authorityExpiresAtMs <= Date.parse(renewed.linkAuthExpiresAt));
  const sql = 'update remote.cme_enrolments set accepted_services=$1 where node_id=$2';
  await db.query(sql, [['pages'], nodeId]);
  assert.equal(await status(statusRequest('status-00000000002')), 'unknown');
  assert.equal((await postNode('refresh', signedRenewal)).status, 403);
  assert.equal((await active.next('err')).code, 'public-key-revoked');
  await workstation(t, peer(approved.enrolmentRef), [], 'err');
  const normal = createEnrollmentStore({ ...config, base: { ...config.base, profile: 'enterprise' } }, database.app,
    { isReady: () => true, append: async () => {} }, clock.now, () => {});
  try {
    await normal.initialize();
    assert.equal((await normal.authority.enrolmentStatus(first)).status, 'unknown', 'a second process rejects replay');
    assert.equal(await normal.lookup(config.nodeId, config.enrollmentRef), undefined);
    assert.equal(await normal.lookup(nodeId, approved.enrolmentRef), undefined);
  } finally {
    await normal.close();
  }
  await db.query(sql, [['remote'], nodeId]);
  const denied = await (await open()).json();
  await decide('deny', denied);
  assert.equal((await poll(denied)).status, 'denied');
  const trace = await db.query("select payload from audit.events where event='enrollment' order by id");
  for (const outcome of ['approved', 'denied']) {
    assert.ok(trace.rows.some(({ payload }) => payload.decision === outcome &&
      payload.userId === config.ownerUserId && payload.fingerprint === fingerprint && Date.parse(payload.occurredAt)));
  }
  // A mesh revocation can predate canonical public key encoding.
  const alternateEncoding = Buffer.from(publicKey, 'base64').toString('base64url');
  await db.query('insert into remote.cme_revoked_public_keys (public_key, fingerprint, revoked_at, reason) values ($1,$2,$3,$4)',
    [alternateEncoding, fingerprint, new Date(clock.now()).toISOString(), 'owner']);
  await workstation(t, peer(approved.enrolmentRef), [], 'err');
  await db.query('delete from remote.cme_revoked_public_keys where fingerprint=$1', [fingerprint]);
  await db.query("update remote.cme_enrolments set status='revoked' where node_id=$1", [nodeId]);
  await workstation(t, peer(approved.enrolmentRef), [], 'err');
  await db.query("update remote.cme_enrolments set status='revoked' where node_id=$1", [config.nodeId]);
  const restarted = createEnrollmentStore(config, database.app,
    { isReady: () => true, append: async () => {} }, clock.now, () => {});
  try {
    await restarted.initialize();
    assert.equal(await restarted.lookup(config.nodeId, config.enrollmentRef), undefined);
    await workstation(t, live, [], 'err');
  } finally {
    await restarted.close();
  }
  const expired = await (await open()).json();
  clock.advance(600001);
  assert.equal((await poll(expired)).status, 'expired');
  assert.equal((await post('view', expired)).status, 410);
  const probe = (path: string) => fetch('http://127.0.0.1:' + live.healthPort + path);
  assert.equal((await probe('/startupz')).status, 200);
  await db.query('alter table remote.cme_enrolments rename accepted_services to missing');
  try {
    assert.equal((await probe('/startupz')).status, 200);
    assert.equal((await (await probe('/healthz/control')).json()).pg, false);
    assert.equal((await probe('/readyz')).status, 200, 'emergency controls remain reachable');
  } finally {
    await db.query('alter table remote.cme_enrolments rename missing to accepted_services');
  }
}

export type RenewalDenial = 'none' | 'revoked' | 'mesh-ban' | 'corrupt-fingerprint' | 'site-ban' | 'lookup-throws';

/**
 * §2 matrix. A signed renewal of the site's pinned enrolment, minted while the
 * site is healthy, then the control singleton is removed (except for the
 * thrown lookup) and one independent denial applied. A denial gives 403, a
 * healthy key the retryable 503, and neither consumes the nonce nor extends
 * the link. The healthy request succeeds once the saved row is restored.
 */
export async function exerciseRenewalWithoutControl(t: TestContext, db: pg.Client,
  database: { app: string; writer: string }, denial: RenewalDenial) {
  const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: resolve('src/ui/shell') }, database);
  const { config, publicPort, clock } = live;
  const { meshId, endpoint } = config.base;
  const postNode = (path: string, body: unknown) => fetch('http://127.0.0.1:' + publicPort + '/enrolment/v1/' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const binding = { meshId, endpoint, tenantId: config.tenantId, nodeId: config.nodeId, enrolmentRef: config.enrollmentRef };
  // The first workstation dial initializes the enrolment store and its seed.
  await workstation(t, live, []);
  const lease = parseRefreshChallengeOutcome(await (await postNode('refresh/challenge', binding)).json());
  assert.ok(lease);
  const signed = signRefreshRequest({ ...binding, clientTime: new Date(clock.now()).toISOString(), refreshNonce: lease.refreshNonce,
    clientMeta: { clientVersion: '1.0', platform: 'linux', arch: 'x64' } }, live.privateKey);
  const facts = async () => ({
    enrolment: (await db.query('select link_auth_expires_at, last_refreshed_at from remote.cme_enrolments where enrolment_ref=$1',
      [config.enrollmentRef])).rows,
    nonces: Number((await db.query('select count(*) from remote.cme_consumed_refresh_nonces')).rows[0].count),
  });
  const before = await facts();
  const [saved] = (await db.query('select to_jsonb(c) as row from remote.v1_control_state c')).rows;
  assert.ok(saved);
  if (denial !== 'lookup-throws') await db.query('delete from remote.v1_control_state');
  const fp = computeKeyFingerprint(config.publicKey);
  if (denial === 'revoked') await db.query("update remote.cme_enrolments set status='revoked' where enrolment_ref=$1", [config.enrollmentRef]);
  if (denial === 'mesh-ban') {
    const [row] = (await db.query('select public_key, fingerprint from remote.cme_enrolments where enrolment_ref=$1', [config.enrollmentRef])).rows;
    await db.query('insert into remote.cme_revoked_public_keys (public_key, fingerprint, revoked_at, reason) values ($1,$2,$3,$4)',
      [Buffer.from(row.public_key, 'base64').toString('base64url'), row.fingerprint, new Date(clock.now()).toISOString(), 'owner']);
  }
  if (denial === 'corrupt-fingerprint') {
    await db.query("update remote.cme_enrolments set fingerprint='corrupt' where enrolment_ref=$1", [config.enrollmentRef]);
  }
  // A ban this process merged earlier survives the loss of the row.
  if (denial === 'site-ban') live.controlState.mergeRow?.({ revoked_node_fingerprints: [fp] });
  if (denial === 'lookup-throws') await db.query('alter table remote.cme_enrolments rename accepted_services to missing');
  try {
    const reply = await postNode('refresh', signed);
    if (denial === 'none' || denial === 'lookup-throws') {
      assert.equal(reply.status, 503);
      assert.equal(reply.headers.get('retry-after'), '5');
      assert.deepEqual(await reply.json(), { code: 'refresh-unavailable', retryable: true, retryAfterSec: 5 });
    } else {
      assert.equal(reply.status, 403);
      assert.deepEqual(await reply.json(), { code: 'refresh-refused' });
    }
  } finally {
    if (denial === 'lookup-throws') await db.query('alter table remote.cme_enrolments rename missing to accepted_services');
  }
  assert.deepEqual(await facts(), before, 'a refusal neither consumes the nonce nor extends the link');
  if (denial === 'revoked') {
    const reader = createEnrollmentStore(config, database.app, { isReady: () => true, append: async () => {} }, clock.now, () => {});
    try {
      assert.equal(await reader.lookup(config.nodeId, config.enrollmentRef), undefined);
    } finally {
      await reader.close();
    }
  }
  if (denial !== 'none') return;
  await db.query('insert into remote.v1_control_state select * from jsonb_populate_record(null::remote.v1_control_state, $1)', [saved.row]);
  const renewed = await postNode('refresh', signed);
  assert.equal(renewed.status, 200);
  assert.ok(parseRefreshOutcome(await renewed.json()));
  const spent = await facts();
  assert.equal(spent.nonces, before.nonces + 1);
  // The replay is refused and changes nothing.
  assert.ok([401, 403].includes((await postNode('refresh', signed)).status), 'the restored request is spent once');
  assert.deepEqual(await facts(), spent);
}
