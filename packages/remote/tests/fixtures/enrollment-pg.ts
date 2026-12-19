import {
  signEnrolmentStatusRequest, signRefreshRequest, parseEnrolmentStatusOutcome,
  parseRefreshChallengeOutcome, parseRefreshOutcome,
} from '@sentropic/cluster-mesh/node-enrolment';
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
    usages: ['sessions.observe'], instances: [], workspaceScope: 'personal', ...overrides,
  }, bad, signer);
  const poll = async ({ ceremonyRef, pollNonce }: { ceremonyRef: string; pollNonce: string }, invalid = false, signer = key) =>
    (await signed('poll', { ceremonyRef, pollNonce }, invalid, signer)).json();
  assert.equal((await open(true)).status, 401);
  for (const change of [{ usages: ['sessions.operate'] }, { workspaceScope: 'all' }, { tenantId: 'other' }, { userId: 'other' }]) {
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
  assert.deepEqual(await (await post('view')).json(), { publicOrigin, deviceName: 'h2a-desktop', fingerprint });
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
  assert.deepEqual(grants.rows, [{ node_id: nodeId, accepted_services: ['remote'], usages: ['sessions.observe'] }]);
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
  const renewed = parseRefreshOutcome(await (await postNode('refresh', signedRenewal)).json());
  assert.ok(renewed);
  assert.equal(renewed.hardExpiresAt, approved.hardExpiresAt);
  assert.equal(renewed.stepUpRequired, false);
  assert.equal((await postNode('refresh', signedRenewal)).status, 401);
  const peer = (ref: string) => ({ ...live, privateKey: key.privateKey, config: { ...config, nodeId, enrollmentRef: ref } });
  await workstation(t, peer('er_unknown'), [], 'err');
  await workstation(t, live, []);
  const scoped = createEnrollmentStore(config, database.app,
    { isReady: () => true, append: async () => {} }, clock.now, () => {});
  const source = { ...binding, userId: config.ownerUserId };
  const owner = { ...source, siteSessionId: 'owner-session', expiresAt: clock.now() + 60000 };
  const proposal = { requestId: 'request-a', localWorkspaceId: 'ws:' + 'a'.repeat(64) };
  const otherWorkspace = { requestId: 'request-b', localWorkspaceId: 'ws:' + 'b'.repeat(64) };
  const { propose, decide: choose, reserve } = scoped.workspaces;
  try {
    await scoped.initialize();
    await assert.rejects(propose({ ...source, tenantId: 'foreign' }, proposal), /Wrong workspace/);
    await assert.rejects(propose(source, { ...proposal, localWorkspaceId: '/home/project' }), /Invalid/);
    await assert.rejects(choose(source, owner, proposal, { decision: 'create' }), /proposal required/);
    assert.equal((await propose(source, proposal)).decision, null);
    await assert.rejects(propose(source, { ...otherWorkspace, requestId: proposal.requestId }), /conflict/);
    for (const invalid of [{ ...owner, userId: 'foreign' }, { ...owner, expiresAt: clock.now() }]) {
      await assert.rejects(choose(source, invalid, proposal, { decision: 'create' }), /owner required/);
    }
    const review = (body: Record<string, string>, headers = {}) => request('/api/v1/enrollment/workspace', {
      method: 'POST', headers, body: new URLSearchParams({ enrolmentRef: approved.enrolmentRef, ...body }),
    });
    const pendingDevices = await (await request('/api/v1/enrollment/workstations', { method: 'POST' })).json();
    assert.equal(pendingDevices[0].workspacePending, true);
    const list = await review({});
    assert.equal(list.status, 200);
    assert.equal(list.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await list.json(), { proposal, targets: ['personal:' + source.userId] });
    const submit = { ...proposal, decision: 'create' };
    assert.equal((await review(submit, { origin: 'https://foreign.example' })).status, 403);
    assert.equal((await review({ ...submit, nodeId })).status, 400);
    assert.equal((await review({ ...submit, requestId: 'absent' })).status, 409);
    assert.equal((await review({ ...submit, enrolmentRef: 'er_unknown' })).status, 403);
    assert.equal((await review({ ...submit, decision: 'link', workspaceId: 'foreign' })).status, 409);
    const created = await (await review(submit)).json();
    assert.equal((await (await review({})).json()).proposal, null);
    assert.equal(typeof created.bindingId, 'string');
    assert.deepEqual(await choose(source, owner, proposal, { decision: 'create' }), created);
    await propose(source, otherWorkspace);
    assert.equal((await (await review({ ...otherWorkspace, decision: 'cancel' })).json()).bindingId, null);
    await assert.rejects(choose(source, owner, otherWorkspace, { decision: 'create' }), /already decided/);
    assert.deepEqual(await propose(source, proposal), created);
    const retry = { ...otherWorkspace, requestId: 'request-c' };
    await propose(source, retry);
    const link = (workspaceId: string) => choose(source, owner, retry, { decision: 'link', workspaceId });
    await assert.rejects(link('foreign'), /owner required/);
    const linked = await (await review({ ...retry, decision: 'link', workspaceId: 'personal:' + source.userId })).json();
    assert.equal(linked.workspaceId, 'personal:' + source.userId);
    assert.notEqual(linked.bindingId, created.bindingId);
    const reservation = { requestId: 'pair-a', bindingId: String(created.bindingId),
      bindingVersion: 1, runId: 'run_' + 'a'.repeat(43) };
    await assert.rejects(reserve(source, { ...reservation, runId: 'desktop' }), /Invalid/);
    await assert.rejects(reserve(source, { ...reservation, bindingVersion: 2 }), /binding required/);
    const [one, two] = await Promise.all([reserve(source, reservation), reserve(source, reservation)]);
    assert.deepEqual(one, two);
    assert.equal(one.workspaceId, created.workspaceId);
    assert.equal(typeof one.siteThreadId, 'string');
    assert.deepEqual(await reserve(source, { ...reservation, requestId: 'pair-b' }), { ...one, requestId: 'pair-b' });
    const otherRun = { ...reservation, runId: 'run_' + 'b'.repeat(43) };
    await assert.rejects(reserve(source, otherRun), /conflict/);
    assert.equal((await db.query('select 1 from remote.private_run_pairs')).rowCount, 1);
    const next = await reserve(source, { ...otherRun, requestId: 'pair-c' });
    assert.notEqual(next.siteThreadId, one.siteThreadId);
    assert.notEqual(next.pairId, one.pairId);
    const { confirm, allows } = scoped.pairs;
    const shareRevision = 'a'.repeat(22);
    const pair = { ...one, sid: 'session', generation: 'gen', incarnation: 'inc',
      shareRevision, liveChatRevision: shareRevision, operate: true };
    const policy = { revision: 'v1', observe: true, operate: true, expiresAt: clock.now() + 30000 };
    const live = () => ({ pair, policy });
    assert.equal(await allows(source, owner, pair, live), false, 'reservation grants nothing');
    assert.equal(await confirm(source, owner, pair, { ...pair, runId: next.runId }, policy), 'denied');
    assert.equal(await confirm(source, owner, pair, pair, policy), 'denied', 'a refusal is final');
    const current = { ...pair, requestId: 'pair-b', shareRevision: 'b'.repeat(22), liveChatRevision: 'b'.repeat(22) };
    const snapshot = () => ({ pair: current, policy });
    assert.equal(await confirm(source, owner, current, current, policy), 'sessions.operate');
    assert.equal(await allows(source, owner, current, snapshot), true);
    assert.equal(await allows(source, owner, current, live), false);
    assert.equal(await allows(source, owner, current, () => undefined), false);
    assert.equal(await allows(source, owner, { ...current, siteThreadId: next.siteThreadId }, snapshot), false);
    assert.equal(await allows(source, owner, current, () => ({ ...snapshot(), policy: { ...policy, revision: 'v2' } })), false);
    assert.equal(await allows(source, { ...owner, userId: 'other' }, current, snapshot), false);
    const writer = {
      connectionId: 'browser', clockQualified: true, active: true,
      grant: { ...owner, connectionId: 'browser', grantedAtMs: clock.now(), expiresAtMs: policy.expiresAt,
        brokerGeneration: 1, bootId: 'boot', authorizationFence: 1, jti: 'proof' },
      control: { t: 'term.ctl.state', ch: 2, sid: current.sid, generation: current.generation, incarnation: current.incarnation,
        shareRevision: current.shareRevision, state: 'granted', epoch: 7 },
      lease: { sid: current.sid, epoch: 7, connectionId: 'browser', leaseExpiresAtMs: policy.expiresAt },
    };
    const send = (changes = {}, rules = policy) => allows(source, owner, current, () => ({
      pair: current, policy: rules, writer: { ...writer, ...changes },
    }), 'sessions.operate');
    assert.equal(await allows(source, owner, current, snapshot, 'sessions.operate'), false);
    assert.equal(await send(), true);
    for (const changed of [{ clockQualified: false }, { active: false }, { connectionId: 'other' },
      { grant: { ...writer.grant, siteSessionId: 'other' } }, { grant: { ...writer.grant, expiresAtMs: clock.now() } }, { lease: { ...writer.lease, epoch: 8 } },
      { lease: { ...writer.lease, leaseExpiresAtMs: clock.now() } },
      { control: { ...writer.control, state: 'released' } }]) assert.equal(await send(changed), false);
    assert.equal(await send({}, { ...policy, operate: false }), false);
    assert.equal(await confirm(source, owner, { ...current, ...next }, { ...current, ...next }, policy), 'denied');
    const last = await reserve(source, { ...otherRun, requestId: 'pair-d' });
    const view = { ...current, ...last, shareRevision: 'c'.repeat(22), liveChatRevision: 'c'.repeat(22) };
    assert.equal(await confirm(source, owner, { ...view, pairVersion: 2 }, view, policy), 'denied');
    const readOnly = { ...policy, operate: false };
    assert.equal(await confirm(source, owner, view, view, readOnly), 'sessions.observe');
    assert.equal(await allows(source, owner, view, () => ({ pair: view, policy: readOnly })), true);
    assert.equal(await allows(source, owner, view, () => ({ pair: view, policy, writer }), 'sessions.operate'), false);
  } finally {
    await scoped.close();
  }
  const active = await workstation(t, peer(approved.enrolmentRef), []);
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
    await assert.rejects(normal.workspaces.propose(source, proposal), /Inactive workstation/);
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
  const ref = approved.enrolmentRef;
  const ownerAction = (action: string, target = ref) => request('/enrolment/v1/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enrolmentRef: target }),
  });
  const devices = async () =>
    (await request('/api/v1/enrollment/workstations', { method: 'POST' })).json();
  const verifyOwner = async (action: string, challengeId?: string) => {
    const start = await request('/api/v1/enrollment/start-' + action, {
      method: 'POST', body: new URLSearchParams({ enrolmentRef: ref, ...(challengeId ? { challengeId } : {}) }),
    });
    assert.equal(start.status, 303);
    assert.equal((await request(provider.approve(start.headers.get('location')!, clock.now()))).status, 303);
  };
  const refreshChangedDevice = async () => {
    const nonce = await (await postNode('refresh/challenge', binding)).json();
    const input = signRefreshRequest({ ...renewal, refreshNonce: nonce.refreshNonce,
      clientMeta: { ...renewal.clientMeta, arch: 'arm64' } }, key.privateKey);
    return (await postNode('refresh', input)).json();
  };
  const beforeHold = await workstation(t, peer(ref), []);
  assert.equal((await refreshChangedDevice()).stepUpRequired, true);
  assert.equal((await beforeHold.next('err')).code, 'public-key-revoked');
  await workstation(t, peer(ref), [], 'err');
  const view = await ownerAction('step-up/view');
  assert.equal(view.status, 200);
  assert.equal((await view.json()).snapshot.clientMeta.arch, 'arm64');
  assert.equal((await ownerAction('step-up/confirm')).status, 403);
  clock.advance(1500);
  assert.equal((await request('/api/v1/enrollment/workspace', { method: 'POST',
    body: new URLSearchParams({ enrolmentRef: ref }) })).status, 403);
  const [held] = await devices();
  assert.equal(held.enrolmentRef, ref);
  assert.equal(held.clientMeta.arch, 'arm64');
  assert.equal((await request('/api/v1/enrollment/start-verify', {
    method: 'POST', body: new URLSearchParams({ enrolmentRef: ref, challengeId: 'stale' }),
  })).status, 409);
  await verifyOwner('verify', held.challengeId);
  assert.equal((await ownerAction('revoke')).status, 403);
  assert.equal((await (await ownerAction('step-up/confirm')).json()).cleared, true);
  assert.equal((await ownerAction('step-up/confirm')).status, 403);
  assert.equal((await refreshChangedDevice()).stepUpRequired, false);
  assert.equal((await ownerAction('revoke')).status, 403);
  const beforeRevoke = await workstation(t, peer(ref), []);
  await verifyOwner('revoke');
  assert.equal((await ownerAction('revoke', config.enrollmentRef)).status, 403);
  assert.deepEqual(await (await ownerAction('revoke')).json(), { revoked: true, enrolmentRef: ref });
  assert.equal((await ownerAction('revoke')).status, 403);
  assert.equal((await beforeRevoke.next('err')).code, 'public-key-revoked');
  assert.equal(await status(statusRequest('status-00000000003')), 'revoked');
  assert.deepEqual(await devices(), []);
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
  assert.equal((await open()).ok, false, 'the revoked public key cannot be enrolled again');
  const newRequest = await open(false, laptop, 'laptop');
  assert.equal(newRequest.status, 200);
  const expired = await newRequest.json();
  clock.advance(600001);
  assert.equal((await poll(expired, false, laptop)).status, 'expired');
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
