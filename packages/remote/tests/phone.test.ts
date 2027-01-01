import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { PhoneRequest } from '#cluster-mesh/trunk';
import { Hono } from 'hono';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import { systemClock, type BrowserFrame, type BrowserSession, type TrunkFrame, type TrunkRecord } from '../src/broker/protocol.ts';
import { mountPhone } from '../src/server/phone-route.ts';
import { phoneChallenge } from '../src/ui/phone-key.ts';
import { Clock } from './fixtures/broker/scenario.ts';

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
  browser.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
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

/** A signed-in phone and its admitted workstation, whose clock and audit are held by the test. */
function linked(options: {
  append?: () => Promise<void>;
  canMutate?: () => boolean | Promise<boolean>;
  write?: (frame: TrunkFrame) => boolean;
} = {}) {
  const clock = new Clock(), receipts: BrokerReceipt[] = [];
  const broker = new RemoteBroker(clock, new BrokerAudit({
    log(receipt) { receipts.push(receipt); }, metric() {},
    audit: { isReady: () => true, append: options.append ?? (async () => {}) },
  }), { durableAudit: true, ...(options.canMutate ? { canMutate: options.canMutate } : {}) });
  const browserFrames: BrowserFrame[] = [], sent: Extract<TrunkFrame, { t: 'x-phone' }>[] = [];
  const socket = { flush: async () => {}, close() {} };
  const browser = broker.connectBrowser(session, { ...socket, write: frame => { browserFrames.push(frame); return true; } })!;
  const conn = browserFrames.find(frame => frame.t === 'conn.state')!;
  const connectTrunk = (write = options.write) => {
    const t = broker.connectTrunk({ ...session, nodeId, enrolmentRef: 'test-node' },
      { ...socket, write: frame => { if (frame.t === 'x-phone') sent.push(frame); return write ? write(frame) : true; } }, () => true)!;
    t.receive({ v: 1, s: 1, t: 'cat.snapshot.end', ch: 1, catSeq: 1, snapId: 'initial', partCount: 0, totalRows: 0, truncatedRows: 0, nodeId }, 170);
    return t;
  };
  browser.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  const trunk = connectTrunk();
  const call = (body: PhoneRequest, signal = new AbortController().signal) => broker.phone(session, conn.phone!, nodeId, body, signal);
  /** The call, and the answer of the workstation to it. */
  const exchange = async (body: PhoneRequest, reply: { value: object } | { code: string }, target = trunk) => {
    const before = sent.length, answer = call(body);
    for (let turn = 0; turn < 50 && sent.length === before; turn++) await new Promise(setImmediate);
    assert.equal(sent.length, before + 1, body.op + ' reaches the workstation');
    target.receive({ t: 'x-phone-result', ch: 0, q: sent.at(-1)!.q, body: { op: body.op, ...reply } } as TrunkRecord, 400);
    return answer;
  };
  return { clock, broker, browser, trunk, sent, receipts, call, exchange, connectTrunk };
}
const number = Buffer.alloc(32, 1).toString('base64url');
const number2 = Buffer.alloc(32, 3).toString('base64url');
const sid1 = 'n-' + '1'.repeat(32), sid2 = 'n-' + '2'.repeat(32), rev = 'A'.repeat(22);
const begun = { nonce: number, user: Buffer.alloc(16, 2).toString('base64url') };
const made = { op: 'allow', args: { nonce: number, id: 'AQ', client: 'AQ', attestation: 'AQ' } } as const;
const listValue = (nonce = number, rows = [[sid1, 'g1', 'i1', 'claude', 'conversation', true, 'Atlas'],
  [sid2, 'g2', 'i2', null, 'terminal', false, 'Beta']]) =>
  ({ scope: 'a'.repeat(64), stamp: 'b'.repeat(64), nonce, id: 'AQ', rows, kept: 0, excluded: 0, other: 0 });
const shareOrder = (nonce = number, pick = 'all', id = 'AQ'): PhoneRequest =>
  ({ op: 'share', args: { nonce, pick, id, client: 'AQ', auth: Buffer.alloc(37, 4).toString('base64url'),
    signature: Buffer.alloc(8, 5).toString('base64url'), user: null } });

test('a number lasts two minutes and serves once', async () => {
  const { clock, sent, call, exchange } = linked();
  const begin = { op: 'begin', args: { code: 'ABCDEFGH23' } } as const;
  await exchange({ op: 'check', args: {} }, { value: { allowed: false } });
  await exchange(begin, { value: begun });
  clock.advance(119_999);
  assert.deepEqual(await exchange(made, { value: { fingerprint: 'a'.repeat(16) } }), { value: { fingerprint: 'a'.repeat(16) } });
  assert.deepEqual(await call({ ...made }), { code: 'expired' }, 'used');
  await exchange({ ...begin }, { value: begun });
  clock.advance(120_000);
  const before = sent.length;
  assert.deepEqual(await call({ ...made }), { code: 'expired' });
  assert.equal(sent.length, before, 'the workstation is not asked');
});

test('nothing that changes a share leaves for the workstation without its audit', async () => {
  const { sent, call, exchange } = linked({ append: async () => { throw new Error('audit away'); } });
  assert.deepEqual(await exchange({ op: 'check', args: {} }, { value: { allowed: false } }), { value: { allowed: false } }, 'a read needs none');
  const undo = { op: 'undo', args: { grants: [[sid1, rev]] } } as const;
  assert.deepEqual(await call(undo), { code: 'unavailable' });
  assert.deepEqual(sent.map(({ body }) => body.op), ['check']);
});

test('a write refused or throwing before trunk dispatch answers away or unavailable, never uncertain', async () => {
  let mode: 'ok' | 'refuse' | 'throw' = 'ok';
  const { call, exchange, receipts, connectTrunk } = linked({
    write: frame => {
      if (frame.t !== 'x-phone' || mode === 'ok') return true;
      if (mode === 'throw') throw new Error('encode');
      return false;
    },
  });
  await exchange({ op: 'check', args: {} }, { value: { allowed: false } });
  const undo: PhoneRequest = { op: 'undo', args: { grants: [[sid1, rev]] } };
  mode = 'throw';
  assert.deepEqual(await call(undo), { code: 'unavailable' });
  assert.equal(receipts.filter(r => r.event === 'phone-outcome').at(-1)?.outcome, 'refused');
  mode = 'refuse';
  assert.deepEqual(await call(undo), { code: 'away' });
  assert.equal(receipts.filter(r => r.event === 'phone-outcome').at(-1)?.outcome, 'refused');
  // Link was dropped on write false; re-admitting starts cleanly.
  mode = 'ok';
  const next = connectTrunk();
  assert.deepEqual(await exchange({ op: 'check', args: {} }, { value: { allowed: false } }, next), { value: { allowed: false } });
});

test('a bad share id or pick does not spend the slot, while a second list replaces it', async () => {
  const { sent, call, exchange } = linked();
  await exchange({ op: 'check', args: {} }, { value: { allowed: true, fingerprint: 'a'.repeat(16) } });
  await exchange({ op: 'list', args: {} }, { value: listValue(number) });
  await exchange({ op: 'list', args: {} }, { value: listValue(number2) });
  const before = sent.length;
  assert.deepEqual(await call(shareOrder(number, 'all')), { code: 'expired' });
  assert.deepEqual(await call(shareOrder(number2, 'all', 'Ag')), { code: 'bad' });
  assert.deepEqual(await call(shareOrder(number2, 'n-' + '9'.repeat(32))), { code: 'bad' });
  assert.equal(sent.length, before, 'bad requests never reach the workstation');
  assert.deepEqual(await exchange(shareOrder(number2, 'all'), { value: { grants: [[sid1, rev]] } }), { value: { grants: [[sid1, rev]] } });
  assert.deepEqual(await call(shareOrder(number2, 'all')), { code: 'expired' });
});

test('a workstation that does not know the phone is said to need an update, and nothing else is asked of it', async t => {
  const { sent, call } = linked();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const check = call({ op: 'check', args: {} });
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  t.mock.timers.tick(9_999);
  assert.deepEqual(await call({ op: 'check', args: {} }), { code: 'busy' });
  t.mock.timers.tick(1);
  assert.deepEqual(await check, { code: 'update-workstation' });
  assert.deepEqual(await call({ op: 'list', args: {} }), { code: 'away' });
  assert.deepEqual(sent.map(({ body }) => body.op), ['check']);
});

const waitSent = async (sent: unknown[], before: number) => {
  for (let turn = 0; turn < 50 && sent.length === before; turn++) await new Promise(setImmediate);
  assert.equal(sent.length, before + 1);
};

test('share and undo validate returned grants and removal counts, and relay workstation refusals', async () => {
  const { trunk, sent, receipts, call, exchange } = linked();
  await exchange({ op: 'check', args: {} }, { value: { allowed: true, fingerprint: 'a'.repeat(16) } });
  await exchange({ op: 'list', args: {} }, { value: listValue(number) });
  const beforeShare = sent.length, sharing = call(shareOrder(number, 'all'));
  await waitSent(sent, beforeShare);
  const qShare = sent.at(-1)!.q;
  trunk.receive({ t: 'x-phone-result', ch: 0, q: qShare, body: { op: 'share', value: { grants: [[sid2, rev]] } } } as TrunkRecord, 200);
  trunk.receive({ t: 'x-phone-result', ch: 0, q: qShare, body: { op: 'share', value: { grants: [[sid1, rev], [sid2, rev]] } } } as TrunkRecord, 200);
  trunk.receive({ t: 'x-phone-result', ch: 0, q: qShare, body: { op: 'share', value: { grants: [[sid1, rev]] } } } as TrunkRecord, 200);
  assert.deepEqual(await sharing, { value: { grants: [[sid1, rev]] } });

  await exchange({ op: 'list', args: {} }, { value: listValue(number2) });
  assert.deepEqual(await exchange(shareOrder(number2, sid2), { value: { grants: [[sid2, rev]] } }), { value: { grants: [[sid2, rev]] } });

  const beforeUndo = sent.length, undoing = call({ op: 'undo', args: { grants: [[sid1, rev], [sid2, rev]] } });
  await waitSent(sent, beforeUndo);
  const qUndo = sent.at(-1)!.q;
  trunk.receive({ t: 'x-phone-result', ch: 0, q: qUndo, body: { op: 'undo', value: { removed: 3 } } } as TrunkRecord, 200);
  trunk.receive({ t: 'x-phone-result', ch: 0, q: qUndo, body: { op: 'undo', value: { removed: 1 } } } as TrunkRecord, 200);
  assert.deepEqual(await undoing, { value: { removed: 1 } });
  assert.deepEqual(await exchange({ op: 'undo', args: { grants: [[sid1, rev]] } }, { value: { removed: 0 } }), { value: { removed: 0 } });
  assert.deepEqual(await exchange({ op: 'undo', args: { grants: [[sid1, rev]] } }, { value: { removed: 1 } }), { value: { removed: 1 } });

  assert.deepEqual(await exchange({ op: 'list', args: {} }, { code: 'no-key' }), { code: 'no-key' });
  assert.deepEqual(await exchange({ op: 'begin', args: { code: 'ABCDEFGH23' } }, { code: 'code' }), { code: 'code' });
  assert.deepEqual(await exchange({ op: 'undo', args: { grants: [[sid1, rev]] } }, { code: 'uncertain' }), { code: 'uncertain' });
  assert.equal(receipts.filter(r => r.event === 'phone-outcome').at(-1)?.outcome, 'uncertain');
});

test('write timeouts answer uncertain after 30 s while read timeouts answer unavailable', async t => {
  const { sent, receipts, call, exchange } = linked();
  await exchange({ op: 'check', args: {} }, { value: { allowed: false } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const beforeUndo = sent.length, undo = call({ op: 'undo', args: { grants: [[sid1, rev]] } });
  await waitSent(sent, beforeUndo);
  t.mock.timers.tick(29_999);
  assert.deepEqual(await call({ op: 'check', args: {} }), { code: 'busy' });
  t.mock.timers.tick(1);
  assert.deepEqual(await undo, { code: 'uncertain' });
  assert.equal(receipts.filter(r => r.event === 'phone-outcome').at(-1)?.outcome, 'uncertain');

  const beforeList = sent.length, listing = call({ op: 'list', args: {} });
  await waitSent(sent, beforeList);
  t.mock.timers.tick(30_000);
  assert.deepEqual(await listing, { code: 'unavailable' });

  const beforeBegin = sent.length, beginning = call({ op: 'begin', args: { code: 'ABCDEFGH23' } });
  await waitSent(sent, beforeBegin);
  t.mock.timers.tick(10_000);
  assert.deepEqual(await beginning, { code: 'unavailable' });
});

test('canMutate blocks only allow, share and undo before audit intent or dispatch', async () => {
  const { sent, receipts, call, exchange } = linked({ canMutate: async () => false });
  assert.deepEqual(await exchange({ op: 'check', args: {} }, { value: { allowed: false } }), { value: { allowed: false } });
  assert.deepEqual(await exchange({ op: 'begin', args: { code: 'ABCDEFGH23' } }, { value: begun }), { value: begun });
  assert.deepEqual(await call(made), { code: 'unavailable' });
  assert.deepEqual(await exchange({ op: 'list', args: {} }, { value: listValue(number) }), { value: listValue(number) });
  assert.deepEqual(await call(shareOrder(number, 'all')), { code: 'unavailable' });
  assert.deepEqual(await call({ op: 'undo', args: { grants: [[sid1, rev]] } }), { code: 'unavailable' });
  assert.deepEqual(sent.map(({ body }) => body.op), ['check', 'begin', 'list']);
  assert.deepEqual(receipts.filter(r => r.event === 'phone-intent'), []);
});

test('quiet link, link drop, browser disconnect and HTTP abort end in-flight calls safely', async () => {
  const undo: PhoneRequest = { op: 'undo', args: { grants: [[sid1, rev]] } };
  const list: PhoneRequest = { op: 'list', args: {} };
  for (const kind of ['quiet', 'drop', 'browser', 'abort'] as const) {
    for (const [op, expected] of [[list, kind === 'quiet' || kind === 'drop' ? 'away' : 'signed-out'], [undo, 'uncertain']] as const) {
      const { trunk, browser, sent, call, exchange } = linked();
      await exchange({ op: 'check', args: {} }, { value: { allowed: false } });
      const ac = new AbortController(), before = sent.length;
      const pending = call(op, ac.signal);
      await waitSent(sent, before);
      if (kind === 'quiet') trunk.quiet(true);
      else if (kind === 'drop') trunk.disconnect();
      else if (kind === 'browser') browser.disconnect();
      else ac.abort();
      assert.deepEqual(await pending, { code: expected }, `${kind} ${op.op}`);
    }
  }
});

test('replacing the link requires a fresh check while preserving the saved slot', async () => {
  const { sent, call, exchange, connectTrunk } = linked();
  await exchange({ op: 'check', args: {} }, { value: { allowed: true, fingerprint: 'a'.repeat(16) } });
  await exchange({ op: 'list', args: {} }, { value: listValue(number) });
  const next = connectTrunk();
  const before = sent.length;
  assert.deepEqual(await call({ op: 'list', args: {} }), { code: 'away' });
  assert.equal(sent.length, before, 'unverified link forwards nothing');
  assert.deepEqual(await exchange({ op: 'check', args: {} }, { value: { allowed: true, fingerprint: 'a'.repeat(16) } }, next),
    { value: { allowed: true, fingerprint: 'a'.repeat(16) } });
  assert.deepEqual(await exchange(shareOrder(number, 'all'), { value: { grants: [[sid1, rev]] } }, next),
    { value: { grants: [[sid1, rev]] } });
});
