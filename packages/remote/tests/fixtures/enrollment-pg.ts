import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type pg from 'pg';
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
  const signed = (step: string, body: Record<string, unknown>, invalid = false) => {
    const sig = sign(null, canonicalBytes({ action: 'enrol.ceremony-' + step, ...body }),
      invalid ? live.privateKey : key.privateKey).toString('base64');
    return fetch('http://127.0.0.1:' + publicPort + '/enrolment/v1/ceremony/' + step, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, sig }),
    });
  };
  const open = (bad = false) => signed('open', {
    meshId, endpoint, userId: config.ownerUserId, tenantId: config.tenantId, nodeId, publicKey,
    deviceName: 'h2a-desktop', clientMeta: { clientVersion: '1.0', platform: 'linux', arch: 'x64' },
    usages: ['sessions.observe'], instances: [], workspaceScope: 'personal',
  }, bad);
  const poll = async ({ ceremonyRef, pollNonce }: { ceremonyRef: string; pollNonce: string }, invalid = false) =>
    (await signed('poll', { ceremonyRef, pollNonce }, invalid)).json();
  assert.equal((await open(true)).status, 401);
  const opened = await open();
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  const challenge = await opened.json();
  const { ceremonyRef, code, fingerprint } = challenge;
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
  assert.deepEqual(await (await post('view')).json(), { publicOrigin, deviceName: 'h2a-desktop', fingerprint });
  const decide = async (action: string, input = challenge) => {
    assert.equal((await post(action, input)).status, 403);
    const start = await post('start-' + action, input);
    assert.equal(start.status, 303);
    assert.equal((await request(provider.approve(start.headers.get('location')!, clock.now()))).status, 303);
    assert.equal((await post(action === 'approve' ? 'deny' : 'approve', input)).status, 403);
    const decision = await post(action, input);
    assert.equal(decision.status, 200, await decision.text());
    assert.equal((await post(action, input)).status, 410);
  };
  await decide('approve');
  const approved = await poll({ ceremonyRef, pollNonce: pending.pollNonce });
  assert.equal(approved.status, 'enrolled');
  assert.match(approved.enrolmentRef, /^er_[A-Za-z0-9_-]+$/u);
  const peer = (ref: string) => ({ ...live, privateKey: key.privateKey, config: { ...config, nodeId, enrollmentRef: ref } });
  await workstation(t, peer('er_unknown'), [], 'err');
  await workstation(t, live, []);
  const active = await workstation(t, peer(approved.enrolmentRef), []);
  const sql = 'update remote.cme_enrolments set accepted_services=$1 where node_id=$2';
  await db.query(sql, [[], nodeId]);
  assert.equal((await active.next('err')).code, 'public-key-revoked');
  await workstation(t, peer(approved.enrolmentRef), [], 'err');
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
    assert.equal((await probe('/startupz')).status, 503);
    assert.equal((await probe('/readyz')).status, 200, 'emergency controls remain reachable');
  } finally {
    await db.query('alter table remote.cme_enrolments rename missing to accepted_services');
  }
}
