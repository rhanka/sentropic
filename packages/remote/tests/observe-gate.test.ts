import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type {
  BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame, TrunkRecord,
} from '../src/broker/protocol.ts';
import { evaluateObserve } from '../src/broker/predicates.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { Clock } from './fixtures/broker/scenario.ts';

/**
 * MAJOR-1 (§4.3.7): observe is `BASE + SHARED`, evaluated at open, forward,
 * relay and publish time — never replaced by trunk-admission gates.
 */
test('MAJOR-1: evaluateObserve composes BASE with the exact opt-in decision', () => {
  assert.deepEqual(evaluateObserve({ ok: true }, { ok: true }), { ok: true });
  assert.deepEqual(
    evaluateObserve({ ok: false, reason: 'killed' }, { ok: true }),
    { ok: false, reason: 'killed' },
  );
  assert.deepEqual(
    evaluateObserve({ ok: true }, { ok: false, reason: 'not-opted-in' }),
    { ok: false, reason: 'not-opted-in' },
  );
  assert.deepEqual(
    evaluateObserve({ ok: false, reason: 'barrier-pending' }, { ok: false, reason: 'stale-incarnation' }),
    { ok: false, reason: 'barrier-pending' },
  );
});

interface ObserveHarness {
  clock: Clock;
  closed: string[];
  broker: RemoteBroker;
  conn: NonNullable<ReturnType<RemoteBroker['connectBrowser']>>;
  frames: BrowserFrame[];
  trunkFrames: TrunkFrame[];
  receive(record: TrunkRecord, encodedBytes?: number): void;
  setBarrier(v: boolean): void;
}

function observeHarness(options?: { authorityValid?: () => boolean; audit?: BrokerAudit; v1ExpiresAtMs?: number;
  controlState?: InMemoryControlStateStore; isGenerationConfirmed?: () => boolean; isSuperseded?: () => boolean }): ObserveHarness {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  let barrier = true;
  const broker = new RemoteBroker(clock, options?.audit ?? audit, {
    durableAudit: !!options?.audit,
    barrierComplete: () => barrier,
    authorityValid: options?.authorityValid,
    isGenerationConfirmed: options?.isGenerationConfirmed,
    isSuperseded: options?.isSuperseded,
    v1ExpiresAtMs: options?.v1ExpiresAtMs,
    controlState: options?.controlState,
    pinnedKeyFingerprint: 'pinned',
  });
  const trunkFrames: TrunkFrame[] = [];
  const trunkSocket: BrokerSocket<TrunkFrame> = {
    write: (frame) => { trunkFrames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const attachment = {
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
    enrolmentRef: 'remote-pinned-node', nodeId: 'ws-1',
  };
  const trunk = broker.connectTrunk(attachment, trunkSocket, () => true)!;
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
  };
  const frames: BrowserFrame[] = [];
  const closed: string[] = [];
  const socket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { frames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: reason => { closed.push(reason); },
  };
  const conn = broker.connectBrowser(session, socket)!;
  const receive = (record: TrunkRecord, encodedBytes?: number) => trunk.receive(record, encodedBytes);
  // One opted-in operable session.
  receive({
    v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1',
    snapId: 's1', part: 0,
    rows: [{
      sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude',
      workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-07T12:00:00.000Z',
      operable: true, generation: 1, incarnation: 'inc-1',
    }],
  }, 260);
  receive({ v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1', partCount: 1, totalRows: 1, truncatedRows: 0 }, 140);
  return { broker, conn, frames, trunkFrames, receive, clock, closed, setBarrier: (v: boolean) => { barrier = v; } };
}

function openChannel(h: ObserveHarness, ch = 2): void {
  h.conn.receive({
    t: 'term.open', ch, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
}

test('MAJOR-1: a fenced broker refuses term.open and forwards nothing', () => {
  const h = observeHarness();
  h.setBarrier(false);
  openChannel(h);
  const err = h.frames.findLast((f) => f.t === 'err');
  assert.ok(err && err.t === 'err');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.open').length, 0);
});

test('MAJOR-1: fresh term.open forwards carry the captured catalogue identity', () => {
  const h = observeHarness();
  openChannel(h);
  const fwd = h.trunkFrames.find((f) => f.t === 'term.open') as unknown as Record<string, unknown> | undefined;
  assert.ok(fwd, 'the open forwards while unfenced');
  // r4 §4.3.4: every forwarded session operation carries the exact captured
  // identity the workstation must match — never a bare open.
  assert.equal(fwd.generation, '1');
  assert.equal(fwd.incarnation, 'inc-1');
});

test('a fenced relay pauses through further output and reopens at the last delivery on the same link', () => {
  const h = observeHarness();
  openChannel(h);
  const ch = h.trunkFrames.find((f) => f.t === 'term.open') as unknown as { ch: number } | undefined;
  assert.ok(ch, 'the open forwards while unfenced');
  h.receive({
    t: 'term.opened', ch: ch.ch, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  // Terminal credit, so relayed output has somewhere to go.
  h.conn.receive({
    t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072,
  });
  const out = (firstSeq: number, seg: string) => h.receive({
    t: 'term.out', ch: ch.ch, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq, lastSeq: firstSeq, seg: 0, segLast: true, dataB64: Buffer.from(seg).toString('base64'),
  });
  out(1, 'a');
  assert.equal(h.frames.filter((f) => f.t === 'term.out').length, 1, 'output relays while unfenced');
  const credits = h.trunkFrames.filter(f => f.t === 'credit').length;
  h.setBarrier(false);
  out(2, 'b');
  out(3, 'c');
  h.receive({ t: 'term.gap', ch: ch.ch, fromSeq: 4, toSeq: 6 });
  assert.equal(h.frames.filter((f) => f.t === 'term.out').length, 1);
  assert.equal(h.frames.some(f => f.t === 'term.exit' || f.t === 'term.gap' || f.t === 'err'), false);
  assert.equal(h.frames.findLast(f => f.t === 'conn.state')?.reason, 'broker-fence-pending');
  assert.equal(h.trunkFrames.some(f => f.t === 'term.close'), false);
  assert.equal(h.trunkFrames.filter(f => f.t === 'credit').length, credits);
  h.setBarrier(true);
  h.broker.sweep();
  h.broker.refreshConnState();
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
  assert.equal(h.broker.needsReconfirmation(), true);
  h.broker.reconfirmObservations();
  assert.equal(h.frames.findLast(f => f.t === 'conn.state')?.mode, 'full');
  const rech = h.trunkFrames.findLast(f => f.t === 'term.open');
  assert.ok(rech && rech.ch !== ch.ch, 'the reopen forwards on a new trunk channel');
  assert.equal(rech.afterSeq, 1);
  h.receive({
    t: 'term.opened', ch: rech.ch, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  h.receive({
    t: 'term.out', ch: rech.ch, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq: 2, lastSeq: 3, seg: 0, segLast: true, dataB64: Buffer.from('bc').toString('base64'),
  });
  assert.deepEqual(h.frames.filter(f => f.t === 'term.out').map(f => [f.ch, f.firstSeq, f.lastSeq]), [[2, 1, 1], [2, 2, 3]]);
});

for (const phase of ['admission', 'forward', 'opened', 'gap'] as const) {
  test(`a temporary refusal at ${phase} preserves the subscription and credit`, () => {
    let checks = 0;
    let valid = phase !== 'admission';
    const h = observeHarness({ authorityValid: () => valid && (phase !== 'forward' || ++checks !== 2) });
    checks = 0; // Count only the admission and forward checks of this open.
    openChannel(h);
    const opened = {
      t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 },
    } as const;
    const forwarded = phase === 'opened' || phase === 'gap';
    assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, Number(forwarded));
    if (phase === 'gap') h.receive(opened);
    valid = false;
    if (phase === 'gap') h.receive({ t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 7 });
    if (forwarded) h.receive(opened);
    h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    assert.equal(h.frames.some(f => f.t === 'term.exit' || f.t === 'term.gap'), false);
    assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.code, f.retryable, f.resuming]),
      phase === 'gap' ? [] : [['broker-generation-unconfirmed', true, true]]);
    assert.equal(h.frames.findLast(f => f.t === 'conn.state')?.mode, 'restricted');
    assert.equal(h.trunkFrames.some(f => f.t === 'credit' && f.ch === 2), false);
    valid = true;
    h.broker.refreshConnState();
    h.broker.sweep();
    assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, Number(forwarded));
    h.broker.reconfirmObservations();
    const request = h.trunkFrames.findLast(f => f.t === 'term.open');
    assert.ok(request);
    assert.equal(request.afterSeq, null);
    assert.ok(h.trunkFrames.some(f => f.t === 'credit' && f.ch === request.ch));
    if (phase === 'admission') {
      openChannel(h);
      assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
      assert.equal(h.frames.filter(f => f.t === 'err').length, 1);
    }
    h.receive({ ...opened, ch: request.ch });
    assert.equal(h.frames.filter(f => f.t === 'term.opened' && f.ch === 2).length, phase === 'gap' ? 2 : 1);
  });
}

test('the first chunk can straddle a wait and replay its UTF-8 prefix only on the workstation hop', () => {
  const h = observeHarness();
  openChannel(h);
  const opened = {
    t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 37, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  } as const;
  h.receive(opened);
  h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 2, sendLimitBytes: 16_385 });
  const bytes = Buffer.from('a'.repeat(16_383) + 'é');
  const send = (ch: number, seg: number) => h.receive({
    t: 'term.out', ch, sid: 'sess-1', incarnation: 'inc-1', firstSeq: 37, lastSeq: 37, seg,
    segLast: seg === 1, dataB64: bytes.subarray(seg * 16_384, (seg + 1) * 16_384).toString('base64'),
  });
  send(2, 0);
  h.setBarrier(false);
  send(2, 1);
  h.setBarrier(true);
  h.broker.reconfirmObservations();
  const request = h.trunkFrames.findLast(f => f.t === 'term.open')!;
  assert.deepEqual([request.afterSeq, request.receivedSegBytes], [36, 16_384]);
  h.receive({ t: 'term.gap', ch: request.ch, fromSeq: 36, toSeq: 36 });
  h.receive({ ...opened, ch: request.ch, gap: true });
  send(request.ch, 0);
  send(request.ch, 1);
  assert.equal(h.frames.some(f => f.t === 'term.gap' || (f.t === 'term.opened' && f.gap)), false);
  const received = h.frames.filter(f => f.t === 'term.out');
  assert.deepEqual(received.map(f => f.seg), [0, 1]);
  assert.deepEqual(Buffer.concat(received.map(f => Buffer.from(f.dataB64, 'base64'))), bytes);
});

test('only missing output advances a gap and the workstation’s filled flag survives', () => {
  for (const filled of [undefined, false, true]) {
    const h = observeHarness();
    openChannel(h);
    const marker = { t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 7, ...(filled === undefined ? {} : { filled }) } as const;
    h.receive(marker);
    h.receive({ t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 8, gap: true, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 } });
    const gap = h.frames.find(f => f.t === 'term.gap');
    assert.deepEqual(gap, { ...marker, v: 1, s: gap?.s });
    assert.equal(h.frames.find(f => f.t === 'term.opened')?.gap, !filled);
    h.broker.invalidateAuthorizations('authority-expired');
    h.broker.reconfirmObservations();
    assert.equal(h.trunkFrames.findLast(f => f.t === 'term.open')?.afterSeq, 7);
  }
});

test('output waits for a successful durable audit probe and resumes without another browser open', async () => {
  let available = true;
  const audit = new BrokerAudit({ log() {}, metric() {}, audit: {
    isReady: () => true, async append() { if (!available) throw new Error('offline'); },
  } });
  const h = observeHarness({ audit });
  openChannel(h);
  h.receive({
    t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072 });
  available = false;
  assert.equal(await audit.recordDurable('term-ctl-intent'), false);
  h.receive({ t: 'term.out', ch: 2, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
  assert.equal(h.frames.some(f => f.t === 'term.exit' || f.t === 'term.out' || f.t === 'err'), false);
  assert.equal(h.frames.findLast(f => f.t === 'conn.state')?.reason, 'audit-unavailable');
  assert.equal(await h.broker.probeAudit(), false);
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
  available = true;
  assert.equal(await h.broker.probeAudit(), true);
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
  h.broker.reconfirmObservations();
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 2);
  assert.equal(h.trunkFrames.findLast(f => f.t === 'term.open')?.afterSeq, null);
});

test('broker-superseded drops every channel synchronously even before socket close and despite a stale positive generation', () => {
  let superseded = false;
  const h = observeHarness({ isSuperseded: () => superseded, isGenerationConfirmed: () => true });
  openChannel(h);
  openChannel(h, 3);
  h.setBarrier(false);
  h.receive({ t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 3 });
  assert.equal(h.broker.needsReconfirmation(), true);
  h.setBarrier(true);
  superseded = true;
  h.broker.invalidateAuthorizations('superseded');
  assert.equal(h.broker.needsReconfirmation(), false);
  assert.deepEqual(h.closed, []);
  assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.ch, f.code, f.retryable, f.resuming]),
    [[2, 'broker-superseded', true, true], [3, 'broker-superseded', true, true]]);
  h.broker.reconfirmObservations();
  h.receive({ t: 'term.out', ch: 2, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
  openChannel(h, 4);
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'term.open').map(f => f.ch), [2, 3]);
  assert.equal(h.frames.some(f => f.t === 'term.exit' || f.t === 'term.out' || f.t === 'term.gap'), false);
});

test('recovery-required on live output pauses immediately and only a confirmed reopen retries the cursor', async () => {
  const controlState = new InMemoryControlStateStore();
  const h = observeHarness({ controlState });
  openChannel(h);
  const opened = { t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 } } as const;
  h.receive(opened);
  h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072 });
  const send = (ch: number, seq: number) => h.receive({ t: 'term.out', ch, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: 'YQ==' });
  send(2, 1);
  const credits = h.trunkFrames.filter(f => f.t === 'credit');
  const { stateGeneration } = await controlState.restrict('recovery_required');
  send(2, 2);
  h.broker.sweep();
  h.broker.reconfirmObservations();
  send(2, 3);
  assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.code, f.retryable, f.resuming]),
    [['recovery-required', true, true]]);
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'credit'), credits);
  assert.equal((await controlState.permit('resume-after-unclean', stateGeneration, 'pinned')).ok, true);
  h.broker.refreshConnState();
  send(2, 4);
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
  h.broker.reconfirmObservations();
  const request = h.trunkFrames.findLast(f => f.t === 'term.open')!;
  assert.deepEqual([request.ch, request.afterSeq, request.receivedSegBytes], [3, 1, 0]);
  h.receive({ ...opened, ch: request.ch });
  send(request.ch, 2);
  assert.deepEqual(h.frames.filter(f => f.t === 'term.out').map(f => f.firstSeq), [1, 2]);
  assert.equal(h.frames.some(f => f.t === 'term.exit'), false);
});

test('reconfirmation closes a held observation on a definitive restriction without another sweep', async () => {
  const controlState = new InMemoryControlStateStore();
  const h = observeHarness({ controlState });
  openChannel(h);
  h.broker.invalidateAuthorizations('authority-expired');
  await controlState.restrict('quarantined');
  h.broker.reconfirmObservations();
  assert.deepEqual(h.frames.filter(f => f.t === 'term.exit').map(f => [f.ch, f.reason]), [[2, 'node-quarantined']]);
  assert.equal(h.broker.needsReconfirmation(), false);
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
});

test('a workstation cannot trigger a broker recovery retry by naming the latch', async () => {
  const controlState = new InMemoryControlStateStore();
  const h = observeHarness({ controlState });
  for (const ch of [2, 3]) {
    openChannel(h, ch);
    h.receive({ t: 'err', ch, code: 'recovery-required', retryable: ch === 3 });
  }
  h.broker.reconfirmObservations();
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'term.open').map(f => f.ch), [2, 3]);
  assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.ch, f.retryable, f.resuming]),
    [[2, false, undefined], [3, false, undefined]]);

  openChannel(h, 4);
  const { stateGeneration } = await controlState.restrict('recovery_required');
  h.receive({ t: 'err', ch: 4, code: 'recovery-required', retryable: false });
  h.broker.reconfirmObservations();
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 3);
  assert.equal(h.frames.findLast(f => f.t === 'err')?.resuming, true);
  assert.equal((await controlState.permit('resume-after-unclean', stateGeneration, 'pinned')).ok, true);
  h.broker.reconfirmObservations();
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'term.open').map(f => f.ch), [2, 3, 4, 5]);
});

for (const cause of ['session-expired', 'timebox-expired', 'restrictive-pending', 'killed', 'node-quarantined',
  'public-key-revoked', 'not-opted-in', 'stale-incarnation', 'opt-out'] as const) {
  test(`a held observation still closes on ${cause}`, async () => {
    const controlState = new InMemoryControlStateStore();
    const h = observeHarness({ controlState, v1ExpiresAtMs: cause === 'timebox-expired' ? 1_000 : undefined });
    openChannel(h);
    h.receive({ t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 } });
    h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    h.setBarrier(false);
    h.receive({ t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 3 });
    assert.equal(h.broker.needsReconfirmation(), true);
    const send = () => h.receive({ t: 'term.out', ch: 2, sid: 'sess-1', incarnation: 'inc-1',
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
    switch (cause) {
      case 'session-expired': case 'timebox-expired':
        h.clock.advance(cause === 'session-expired' ? 8 * 3_600_000 : 1_000);
        assert.deepEqual(h.closed, ['session-ended']);
        break;
      case 'restrictive-pending': controlState.setDbAvailable(false); send(); break;
      case 'killed': h.broker.killAll(); break;
      case 'node-quarantined': await controlState.restrict('quarantined'); h.broker.sweep(); break;
      case 'public-key-revoked':
        await controlState.restrict('recovery_required', { revokeKeyFingerprint: 'pinned' });
        h.broker.sweep();
        break;
      case 'not-opted-in':
        h.receive({ v: 1, s: 3, t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'ws-1', removes: ['sess-1'], upserts: [] }, 160);
        break;
      case 'stale-incarnation':
        h.receive({ v: 1, s: 3, t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'ws-1', removes: [], upserts: [{
          sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude', workStatus: 'idle',
          terminalHost: 'h2a', updatedAt: '2026-12-07T12:00:00.000Z', operable: true, generation: 1, incarnation: 'inc-2',
        }] }, 280);
        break;
      case 'opt-out': h.receive({ t: 'term.closed', ch: 2, sid: 'sess-1', reason: cause }); break;
    }
    const exits = h.frames.filter(f => f.t === 'term.exit');
    assert.deepEqual(exits, [{ v: 1, s: exits[0]?.s, t: 'term.exit', ch: 2, sid: 'sess-1', reason: cause }]);
    h.setBarrier(true);
    controlState.setDbAvailable(true);
    h.broker.reconfirmObservations();
    send();
    assert.deepEqual(h.frames.filter(f => f.t === 'term.exit'), exits);
    assert.equal(h.broker.needsReconfirmation(), false);
    assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
    assert.equal(h.frames.some(f => f.t === 'term.out' || f.t === 'term.gap'), false);
  });
}

for (const cause of ['killed', 'node-quarantined', 'public-key-revoked', 'timebox-expired', 'session-expired',
  'restrictive-pending'] as const) {
  test(`a recovery hold ends immediately on ${cause} without delivering a byte`, async () => {
    const controlState = new InMemoryControlStateStore();
    const h = observeHarness({ controlState, v1ExpiresAtMs: cause === 'timebox-expired' ? 1_000 : undefined });
    openChannel(h);
    h.receive({ t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 } });
    h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    await controlState.restrict('recovery_required');
    h.broker.sweep();
    assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.code, f.resuming]), [['recovery-required', true]]);
    const output = () => h.receive({ t: 'term.out', ch: 2, sid: 'sess-1', incarnation: 'inc-1',
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
    output();
    assert.equal(h.broker.needsReconfirmation(), true);
    switch (cause) {
      case 'killed': await controlState.restrict('killed'); break;
      case 'node-quarantined': await controlState.restrict('quarantined'); break;
      case 'public-key-revoked': await controlState.restrict('recovery_required', { revokeKeyFingerprint: 'pinned' }); break;
      case 'session-expired': h.clock.advance(8 * 3_600_000); break;
      case 'timebox-expired': h.clock.advance(1_000); break;
      case 'restrictive-pending': controlState.setDbAvailable(false); break;
    }
    h.broker.sweep();
    assert.deepEqual(h.frames.filter(f => f.t === 'term.exit').map(f => [f.ch, f.reason]), [[2, cause]]);
    assert.equal(h.broker.needsReconfirmation(), false);
    output();
    assert.equal(h.frames.some(f => f.t === 'term.out'), false);
  });
}

test('a retryable workstation error cannot replace or repeat a recovery hint', async () => {
  const controlState = new InMemoryControlStateStore();
  const h = observeHarness({ controlState });
  openChannel(h);
  await controlState.restrict('recovery_required');
  h.broker.sweep();
  h.receive({ t: 'err', ch: 2, code: 'host-unavailable', retryable: true });
  h.broker.sweep();
  h.broker.reconfirmObservations();
  assert.deepEqual(h.frames.filter(f => f.t === 'err').map(f => [f.code, f.retryable, f.resuming]),
    [['recovery-required', true, true]]);
  assert.equal(h.broker.needsReconfirmation(), true);
  assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
});

for (const code of ['killed', 'node-quarantined', 'public-key-revoked', 'restrictive-pending',
  'session-expired', 'timebox-expired', 'stale-incarnation', 'not-opted-in', 'opt-out']) {
  test(`a definitive workstation error ends the channel with ${code}`, () => {
    for (const retryable of [true, false]) {
      const h = observeHarness();
      openChannel(h);
      h.receive({ t: 'err', ch: 2, code, retryable });
      h.broker.reconfirmObservations();
      assert.deepEqual(h.frames.filter(f => f.t === 'term.exit').map(f => [f.ch, f.sid, f.reason]), [[2, 'sess-1', code]]);
      assert.equal(h.frames.some(f => f.t === 'err'), false);
      assert.equal(h.trunkFrames.filter(f => f.t === 'term.open').length, 1);
    }
  });
}

for (const lost of ['generation', 'authority', 'barrier']) {
  test(`the first output after reconfirmation rechecks ${lost} at delivery`, () => {
    let valid = true;
    const h = observeHarness({
      isGenerationConfirmed: () => lost !== 'generation' || valid,
      authorityValid: () => lost !== 'authority' || valid,
    });
    openChannel(h);
    h.conn.receive({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    const opened = { t: 'term.opened', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 } } as const;
    h.receive(opened);
    const send = (ch: number) => h.receive({ t: 'term.out', ch, sid: 'sess-1', incarnation: 'inc-1',
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
    h.setBarrier(false);
    send(2);
    h.setBarrier(true);
    h.broker.reconfirmObservations();
    const { ch } = h.trunkFrames.findLast(f => f.t === 'term.open')!;
    assert.notEqual(ch, 2);
    h.receive({ ...opened, ch });
    const credits = h.trunkFrames.filter(f => f.t === 'credit');
    valid = false;
    if (lost === 'barrier') h.setBarrier(false);
    send(ch);
    assert.deepEqual(h.trunkFrames.filter(f => f.t === 'credit'), credits);
    assert.equal(h.frames.some(f => f.t === 'term.out' || f.t === 'term.exit'), false);
    assert.equal(h.broker.needsReconfirmation(), true);
    valid = true;
    h.setBarrier(true);
    h.broker.reconfirmObservations();
    assert.equal(h.trunkFrames.findLast(f => f.t === 'term.open')!.afterSeq, null);
  });
}

test('MAJOR-1: term.opened with a rebooted incarnation is refused until opted in', () => {
  const h = observeHarness();
  openChannel(h);
  const ch = h.trunkFrames.find((f) => f.t === 'term.open') as unknown as { ch: number } | undefined;
  assert.ok(ch, 'the open forwards while unfenced');
  // SHARED is the exact (sid, generation, incarnation): a rebooted incarnation
  // under a known generation opens nothing until a new opt-in is published.
  h.receive({
    t: 'term.opened', ch: ch.ch, sid: 'sess-1', generation: 1, incarnation: 'inc-2',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  assert.equal(h.frames.findLast(f => f.t === 'term.exit')?.reason, 'stale-incarnation');
  assert.equal(h.frames.filter((f) => f.t === 'term.opened').length, 0);
});

test('MAJOR-1: authority loss refuses term.open and publishes no catalogue', () => {
  let valid = true;
  const h = observeHarness({ authorityValid: () => valid });
  openChannel(h);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.open').length, 1);
  valid = false;
  h.conn.receive({
    t: 'term.open', ch: 3, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  assert.ok(h.frames.some((f) => f.t === 'err' && f.ch === 3), 'the open is refused while authority is lost');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.open').length, 1, 'nothing forwards while authority is lost');
  const frames: BrowserFrame[] = [];
  const socket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { frames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const session: BrowserSession = {
    siteSessionId: 'site-2', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
  };
  h.broker.connectBrowser(session, socket)!;
  assert.ok(frames.some((f) => f.t === 'conn.state'), 'restricted connects still get conn.state');
  assert.equal(
    frames.filter((f) => f.t === 'cat.snapshot.part' || f.t === 'cat.snapshot.end').length,
    0,
    'no catalogue is published while authority is lost',
  );
});

test('MAJOR-1: a fenced broker publishes no catalogue', () => {
  const h = observeHarness();
  h.setBarrier(false);
  const frames: BrowserFrame[] = [];
  const socket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { frames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const session: BrowserSession = {
    siteSessionId: 'site-2', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
  };
  h.broker.connectBrowser(session, socket)!;
  assert.ok(frames.some((f) => f.t === 'conn.state'), 'restricted connects still get conn.state');
  assert.equal(
    frames.filter((f) => f.t === 'cat.snapshot.part' || f.t === 'cat.snapshot.end').length,
    0,
    'no catalogue is published while fenced',
  );
});
