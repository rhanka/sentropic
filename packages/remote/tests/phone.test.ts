import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import { systemClock, type BrowserFrame, type BrowserSession, type TrunkFrame } from '../src/broker/protocol.ts';
import { mountPhone } from '../src/server/phone-route.ts';
import { phoneChallenge } from '../src/ui/phone-key.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const nodeId = '0123456789abcdef0123456789abcdef';
const session: BrowserSession = { siteSessionId: 'site', userId: 'owner', meshId: 'remote-preprod', tenantId: 'test',
  expiresAt: 4_000_000_000_000, passkeyVerified: true };
const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Remote-Connection': 'conn_' + 'A'.repeat(22), 'X-Remote-Node': nodeId };
const post = (app: Hono, body: string, extra: Record<string, string> = {}) =>
  app.request(origin + '/api/v1/phone', { method: 'POST', headers: { ...headers, ...extra }, body });

test('the phone challenge uses the shared contract bytes with reverse list input', async () => {
  const fixture = '/tests/workstation/fixtures/phone-v1.json';
  const paths = ['/cluster-mesh' + fixture, '/repo/packages/cluster-mesh' + fixture, new URL('../../cluster-mesh' + fixture, import.meta.url)];
  const path = paths.find(path => existsSync(path));
  assert.ok(path, 'shared phone vector is mounted');
  const vector = JSON.parse(readFileSync(path, 'utf8'));
  const [, site, , scope, stamp, nonce, id, , pick, rows] = vector.order;
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.equal(scope, sha(JSON.stringify(vector.binding)));
  assert.equal(stamp, sha(vector.rawStamp));
  const digest = Buffer.from(await phoneChallenge(site, { scope, stamp, nonce, id, rows: rows.toReversed() }, pick));
  assert.equal(digest.toString('hex'), vector.sha256);
  assert.equal(digest.toString('base64url'), vector.challenge);
  assert.notDeepEqual(await phoneChallenge(site, { scope, stamp: sha('new-stamp'), nonce, id, rows }, pick), new Uint8Array(digest));
});

test('the phone route validates the origin, authentication, exact fields and size before relaying', async () => {
  const app = new Hono();
  let owner: BrowserSession | null = session, calls = 0;
  mountPhone(app, { origin, verifyOwnerSession: async () => owner, phone: async () => { calls++; return { value: { allowed: false } }; } });
  const check = '{"op":"check","args":{}}';
  const expect = async (response: Response, status: number, body: object) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Sentropic-Phone'), '1');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), body);
  };
  await expect(await post(app, check, { Origin: 'https://example.invalid' }), 403, { code: 'origin' });
  await expect(await post(app, check, { 'Sec-Fetch-Site': 'same-site' }), 403, { code: 'origin' });
  owner = null;
  await expect(await post(app, check), 401, { code: 'signed-out' });
  owner = { ...session, passkeyVerified: false };
  await expect(await post(app, JSON.stringify({ op: 'undo', args: { grants: [] } })), 403, { code: 'login' });
  owner = session;
  for (const body of ['\ufeff' + check, check + '\n', '{"op":"check","op":"check","args":{}}',
    '{"op":"check","args":{},"extra":false}', '{"op":"other","args":{}}', '{"op":"list","args":{"extra":false}}']) {
    await expect(await post(app, body), 400, { code: 'bad' });
  }
  await expect(await post(app, check, { 'X-Remote-Connection': 'conn_' + 'A'.repeat(21) + 'B' }), 400, { code: 'bad' });
  await expect(await post(app, check, { 'X-Remote-Node': '' }), 400, { code: 'bad' });
  await expect(await post(app, ' '.repeat(8193)), 413, { code: 'large' });
  await expect(await post(app, JSON.stringify({ op: 'allow', args: { attestation: 'A'.repeat(4098) } })), 413, { code: 'large' });
  await expect(await post(app, JSON.stringify({ op: 'undo', args: { grants: Array(65).fill(['n-' + '1'.repeat(32), 'A'.repeat(22)]) } })), 413, { code: 'large' });
  assert.equal(calls, 0);
  await expect(await post(app, check), 200, { value: { allowed: false } });
  assert.equal(calls, 1);
});

test('the phone route translates every closed refusal without exposing a payload', async () => {
  const app = new Hono();
  const codes = { bad: 400, large: 413, 'signed-out': 401, login: 403, code: 403, proof: 403, automatic: 403,
    'no-key': 403, blocked: 403, 'site-ended': 410, 'pair-ended': 410, busy: 409, expired: 409, changed: 409, away: 503,
    unavailable: 503, 'update-workstation': 504, uncertain: 504 } as const;
  let refusal: keyof typeof codes = 'bad';
  mountPhone(app, { origin, verifyOwnerSession: async () => session, phone: async () => ({ code: refusal }) });
  for (const [code, status] of Object.entries(codes)) {
    refusal = code as keyof typeof codes;
    const response = await post(app, '{"op":"check","args":{}}');
    assert.equal(response.status, status, code);
    assert.deepEqual(await response.json(), { code });
  }
});

test('the broker binds a phone check to the verified browser and the one admitted node', async () => {
  const audit = new BrokerAudit({ log() {}, metric() {}, audit: { isReady: () => true, append: async () => {} } });
  const broker = new RemoteBroker(systemClock, audit);
  const browserFrames: BrowserFrame[] = [], trunkFrames: TrunkFrame[] = [];
  const socket = { flush: async () => {}, close() {} };
  const browser = broker.connectBrowser(session, { ...socket, write: frame => { browserFrames.push(frame); return true; } });
  assert.ok(browser);
  const conn = browserFrames.find(frame => frame.t === 'conn.state');
  assert.ok(conn?.phone);
  const attachment = { ...session, nodeId, enrolmentRef: 'test-node' };
  const trunk = broker.connectTrunk(attachment, { ...socket, write: frame => { trunkFrames.push(frame); return true; } }, () => true);
  assert.ok(trunk);
  browser.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 32, sendLimitBytes: 256 * 1024 });
  trunk.receive({ v: 1, s: 1, t: 'cat.snapshot.end', ch: 1, catSeq: 1, snapId: 'initial', partCount: 0, totalRows: 0, truncatedRows: 0, nodeId }, 170);
  const call = (who = session, op: 'check' | 'list' = 'check') => broker.phone(who, conn.phone!, nodeId, { op, args: {} }, new AbortController().signal);
  assert.deepEqual(await call({ ...session, siteSessionId: 'different' }), { code: 'signed-out' });
  assert.deepEqual(await call({ ...session, passkeyVerified: false }), { code: 'login' });
  assert.deepEqual(await call(session, 'list'), { code: 'away' });
  const pending = call();
  const frame = trunkFrames.find(frame => frame.t === 'x-phone');
  assert.ok(frame);
  assert.deepEqual(await call(), { code: 'busy' });
  const reply = { t: 'x-phone-result', ch: 0, q: frame.q, body: { op: 'check', value: { allowed: false } } } as const;
  trunk.receive({ ...reply, q: 'c53ae880-1185-462b-80be-fd4a865ebe88', body: { op: 'check', code: 'blocked' } }, 100);
  trunk.receive({ ...reply, body: { op: 'check', code: 'blocked' } }, 8193);
  trunk.receive(reply, 100);
  trunk.receive({ ...reply, body: { op: 'check', code: 'blocked' } }, 100);
  assert.deepEqual(await pending, { value: { allowed: false } });
  const fenced = call();
  broker.invalidateAuthorizations('test-fence');
  assert.deepEqual(await fenced, { code: 'blocked' });
  browser.disconnect();
  assert.deepEqual(await call(), { code: 'signed-out' });
});
