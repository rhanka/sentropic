import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerClock } from '../src/broker/protocol.ts';
import { createRemoteHealth } from '../src/health/probes.ts';
import { readRemoteConfig } from '../src/config/startup.ts';
import { createRemoteServer } from '../src/server/remote.ts';
import type { BrowserUpgrade, TrunkServer } from '../src/server/remote.ts';
import { activationFixture, preprodConfig } from './fixtures/config/activation.ts';
import { attachment, Socket, terminal, typed } from './fixtures/broker/scenario.ts';
import type { BrowserFrame, TrunkFrame } from '../src/broker/protocol.ts';

const timeout = 2_000;
const origin = 'https://preprod.remote.sent-tech.ca';
const issuedAt = Date.parse('2026-12-14T00:00:00Z');
const inDays = (days: number) => new Date(issuedAt + days * 86_400_000).toISOString().replace('.000Z', 'Z');

// Monday v1: one tenant, one owner, one pinned node, a 14-day timebox and the
// Option B step-up window.
const monday = {
  ...preprodConfig,
  REMOTE_PUBLIC_ORIGIN: origin,
  REMOTE_OIDC_REDIRECT_URI: origin + '/auth/callback',
  REMOTE_TENANT_ID: 'sentropic',
  REMOTE_OWNER_USER_ID: 'user',
  REMOTE_PINNED_NODE_ID: 'node',
  REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'remote-pinned-node',
  REMOTE_V1_EXPIRES_AT: inDays(14),
  REMOTE_AUDIT_BACKEND: 'postgres',
};
const readMonday = (overrides: Record<string, string | undefined> = {}) =>
  readRemoteConfig({ ...monday, ...overrides }, { now: issuedAt });

// Static Ed25519 trunk: the workstation signs every record it admits and the
// authority verifies with the key named by REMOTE_PINNED_NODE_PUBLIC_KEY_REF.
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pinnedPublicKey = publicKey.export({ format: 'pem', type: 'spki' }).toString();
function signed(record: object) {
  const body = JSON.stringify(record);
  return { record: JSON.parse(body), proof: sign(null, Buffer.from(body), privateKey).toString('base64') };
}

class ManualClock implements BrokerClock {
  #time = 0;
  #timers: { at: number; run: () => void }[] = [];
  now = () => this.#time;
  schedule(delay: number, run: () => void) {
    const timer = { at: this.#time + delay, run };
    this.#timers.push(timer);
    return () => { this.#timers = this.#timers.filter((candidate) => candidate !== timer); };
  }
  advance(ms: number) {
    const end = this.#time + ms;
    for (let next = this.#earliest(end); next; next = this.#earliest(end)) {
      this.#time = next.at;
      this.#timers = this.#timers.filter((candidate) => candidate !== next);
      next.run();
    }
    this.#time = end;
  }
  #earliest(end: number) {
    return this.#timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
  }
}

test('should refuse the Monday v1 startup outside its tenant, owner, pinned node and 14-day timebox', () => {
  const config = readMonday();
  assert.equal(config.tenantId, 'sentropic');
  assert.equal(config.ownerUserId, 'user');
  assert.equal(config.pinnedNodeId, 'node');
  assert.equal(config.v1ExpiresAt, inDays(14));
  assert.equal(config.v1ExpiresAtMs, Date.parse(inDays(14)));
  assert.equal(config.maxStepUpProofAge, 300);
  assert.equal(config.secretRefs.REMOTE_PINNED_NODE_PUBLIC_KEY_REF, 'remote-pinned-node');

  // The deployment must identify a single tenant.
  for (const tenantId of ['org/other', 'tenant id', 'x'.repeat(129), ' ', '']) {
    assert.throws(() => readMonday({ REMOTE_TENANT_ID: tenantId }), /REMOTE_TENANT_ID/u, tenantId);
  }
  for (const key of ['REMOTE_OWNER_USER_ID', 'REMOTE_PINNED_NODE_ID', 'REMOTE_PINNED_NODE_PUBLIC_KEY_REF']) {
    assert.throws(() => readMonday({ [key]: undefined }), new RegExp(key, 'u'), key);
  }
  assert.equal(readMonday({ REMOTE_V1_EXPIRES_AT: undefined }).v1ExpiresAtMs, Infinity);
  assert.throws(() => readMonday({ REMOTE_V1_EXPIRES_AT: '' }), /REMOTE_V1_EXPIRES_AT/u);
  for (const nodeId of ['x'.repeat(37), 'node id', 'node/1', 'nöde', '']) {
    assert.throws(() => readMonday({ REMOTE_PINNED_NODE_ID: nodeId }), /REMOTE_PINNED_NODE_ID/u, nodeId);
  }
  assert.ok(pinnedPublicKey.startsWith('-----BEGIN PUBLIC KEY-----'));

  // Option A compensation: 0 < expiresAt - now <= 14 days, fail closed.
  for (const expiresAt of [inDays(0), inDays(14.5), inDays(30), '2026-12-14T00:00:00+01:00', '2026-12-14', 'tomorrow']) {
    assert.throws(() => readMonday({ REMOTE_V1_EXPIRES_AT: expiresAt }), /REMOTE_V1_EXPIRES_AT/u, expiresAt);
  }
  // Option B: the step-up proof window stays inside 60..600 seconds.
  for (const age of ['59', '601', '300.0', '', '5m']) {
    assert.throws(() => readMonday({ REMOTE_MAX_STEP_UP_PROOF_AGE: age }), /REMOTE_MAX_STEP_UP_PROOF_AGE/u, age);
  }
  assert.equal(readMonday({ REMOTE_MAX_STEP_UP_PROOF_AGE: '60' }).maxStepUpProofAge, 60);
  assert.equal(readMonday({ REMOTE_MAX_STEP_UP_PROOF_AGE: '600' }).maxStepUpProofAge, 600);
  // Section 27 R1-R2 stays in force: no salt, no scoring.
  assert.throws(() => readMonday({ REMOTE_ANOMALY_HASH_SALT: 'salt' }), /REMOTE_ANOMALY_HASH_SALT/u);
});

test('should fence control past the timebox and drop every link on the kill switch', { timeout }, async (t) => {
  // Health: the candidate config and its checks are green before the smoke run.
  const { checks } = activationFixture();
  const health = createRemoteHealth(readMonday(), checks);
  const probe = async (path: string) => (await health.probe(new Request(origin + path)))?.status;
  assert.equal(await probe('/startupz'), 200);
  assert.equal(await probe('/readyz'), 200);

  // Clock advance past REMOTE_V1_EXPIRES_AT fences every mutation, control included.
  const clock = new ManualClock();
  // mayOperate is the authority guard the trunk adapter hands the broker: it
  // admits a human takeover only while the pinned deadline has not passed.
  const mayOperate = () => clock.now() < readMonday().v1ExpiresAtMs;
  let upgrade: BrowserUpgrade | undefined;
  let trunk: TrunkServer | undefined;
  const receipts: { event: string; count: number }[] = [];
  const audit = new BrokerAudit({
    log() {}, metric() {}, audit: { isReady: () => true, append: async (receipt) => { receipts.push(receipt); } },
  });
  const service = createRemoteServer({
    root: {}, origin, cookieName: '__Host-remote_session', clock, audit,
    siteLogin: {
      // The site-login callback sets the same session cookie the upgrade reads.
      mount() {},
      async authorizeWebSocket(request) {
        return request.headers.get('cookie') === '__Host-remote_session=valid'
          ? { siteSessionId: 'session', expiresAt: clock.now() + 3_600_000, meshId: attachment.meshId,
            tenantId: 'sentropic', userId: 'user' }
          : null;
      },
    },
    browser: { install: (_path, handler) => { upgrade = handler; } },
    trunk: { install: (handler) => { trunk = handler; } },
  });
  t.after(async () => {
    const drained = service.drain();
    clock.advance(5_000);
    await drained;
  });

  const node = { ...attachment, tenantId: 'sentropic' };
  const trunkSocket = new Socket<TrunkFrame>();
  const link = trunk!.onAdmitted(node, trunkSocket, mayOperate)!;
  assert.ok(link);

  // A browser gathers its catalogue byte budget first: only a published
  // snapshot makes the trunk records below reach it.
  const browserSocket = new Socket<BrowserFrame>();
  const browser = await upgrade!(new Request(origin + '/ws/v1', {
    headers: { Origin: origin, Cookie: '__Host-remote_session=valid' },
  }), browserSocket);
  assert.ok(browser, 'the site-login session admits the browser upgrade');
  browser.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072 });
  // The simulated workstation sends the signed snapshot the pinned key covers.
  for (const record of [
    { v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: node.nodeId, snapId: 'snapshot', part: 0,
      rows: [{ sid: terminal.sid, operable: true, workStatus: 'working',
        generation: terminal.generation, incarnation: terminal.incarnation }] },
    { v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: node.nodeId, snapId: 'snapshot', partCount: 1,
      totalRows: 1, truncatedRows: 0 },
  ]) {
    const { record: verified, proof } = signed(record);
    assert.ok(proof.length > 0);
    link.receive(verified, 240);
  }
  assert.deepEqual(browserSocket.all('cat.snapshot.part').map((record) => record.catSeq), [1]);

  // One live terminal: the browser keeps its own channel number and the broker
  // opens a trunk mapping on the workstation's link.
  const browserCh = 3;
  browser.receive({ t: 'term.open', ch: browserCh, nodeId: node.nodeId, sid: terminal.sid, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  // The browser spends the credit its mapping receives: output needs both sides.
  browser.receive({ t: 'credit', ch: browserCh, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072 });
  const trunkCh = trunkSocket.last('term.open').ch;
  link.receive({ t: 'term.opened', ch: trunkCh, ...terminal, status: 'running', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 } });
  assert.equal(browserSocket.last('term.opened').ch, browserCh);
  // Output credit is granted once the mapping is opened; the workstation hands it
  // back with the window it already holds.
  const outputCredit = trunkSocket.all('credit').filter((credit) => credit.ch === trunkCh).at(-1);
  assert.ok(outputCredit, 'the opened mapping is credited for terminal output');
  link.receive({ t: 'credit', ch: trunkCh, receivedThroughSeq: outputCredit.receivedThroughSeq,
    receivedThroughBytes: outputCredit.receivedThroughBytes,
    sendLimitSeq: outputCredit.sendLimitSeq + 8, sendLimitBytes: outputCredit.sendLimitBytes + 131_072 });

  // Before the deadline the authority admits the takeover and the broker asks
  // the workstation for an epoch.
  assert.equal(mayOperate(), true);
  browser.receive({ t: 'term.ctl', ch: browserCh, ...terminal, action: 'acquire' });
  assert.equal(trunkSocket.last('term.ctl').action, 'acquire');
  link.receive({ t: 'term.ctl.state', ch: trunkCh, ...terminal, state: 'granted', epoch: 7 });
  assert.equal(browserSocket.last('term.ctl.state').state, 'granted');
  browser.receive({ t: 'term.in', ch: browserCh, ...terminal, epoch: 7, inSeq: 1, ackThrough: 0, origin: 'user',
    dataB64: Buffer.from(typed).toString('base64') });
  assert.equal(trunkSocket.last('term.in').dataB64, Buffer.from(typed).toString('base64'));
  assert.equal(browserSocket.all('term.out').length, 0);
  link.receive({ t: 'term.out', ch: trunkCh, sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: Buffer.from('ok').toString('base64') });
  assert.equal(browserSocket.last('term.out').dataB64, Buffer.from('ok').toString('base64'));

  // Past the pinned deadline the authority refuses control: the broker answers
  // the browser itself and never forwards the acquire to the workstation. The
  // advance expires the browser session and the idle lease, so a fresh browser
  // opens the same terminal again and is judged on the deadline alone.
  clock.advance(readMonday().v1ExpiresAtMs);
  assert.ok(clock.now() >= readMonday().v1ExpiresAtMs);
  assert.equal(mayOperate(), false);
  assert.equal(browserSocket.closed, 'session-ended');
  const lateSocket = new Socket<BrowserFrame>();
  const late = await upgrade!(new Request(origin + '/ws/v1', {
    headers: { Origin: origin, Cookie: '__Host-remote_session=valid' },
  }), lateSocket);
  assert.ok(late, 'the site-login port keeps admitting browsers');
  late.receive({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072 });
  late.receive({ t: 'term.open', ch: browserCh, nodeId: node.nodeId, sid: terminal.sid, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const lateTrunkCh = trunkSocket.last('term.open').ch;
  link.receive({ t: 'term.opened', ch: lateTrunkCh, ...terminal, status: 'running', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 } });
  const forwarded = trunkSocket.all('term.ctl').filter((record) => record.action === 'acquire').length;
  late.receive({ t: 'term.ctl', ch: browserCh, ...terminal, action: 'acquire' });
  assert.equal(trunkSocket.all('term.ctl').filter((record) => record.action === 'acquire').length, forwarded,
    'the post-deadline acquire never reaches the workstation');
  assert.equal(lateSocket.last('term.ctl.state').state, 'refused-step-up-required');
  await audit.flush();
  assert.ok(receipts.some((receipt) => receipt.event === 'control-refused'));

  // Kill switch: the drain stops admission and closes both hops.
  assert.deepEqual([lateSocket.closed, trunkSocket.closed], [undefined, undefined], 'links are live before the kill');
  const killed = service.drain();
  assert.equal(service.isAccepting(), false);
  clock.advance(5_000);
  await killed;
  assert.equal(lateSocket.closed, 'draining');
  assert.equal(trunkSocket.closed, 'draining');
  assert.ok(receipts.some((receipt) => receipt.event === 'draining'));
});
