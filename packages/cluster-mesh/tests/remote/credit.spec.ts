import { describe, expect, it } from 'vitest';
import { RELAY_LINK_MAX_FRAMES, RELAY_LINK_MAX_PAYLOAD_BYTES } from '../../src/sessions/relay-credit.js';
import {
  createRemoteChannelCreditWindow, evaluateRemoteCreditGrant, evaluateRemoteHopCreditTransfer,
  REMOTE_CATALOGUE_RECORD_MAX_BYTES, REMOTE_CREDIT_MAX_BYTES, REMOTE_CREDIT_MAX_RECORDS,
  REMOTE_TERMINAL_CHUNK_MAX_RAW_BYTES, type RemoteCreditGrant, type RemoteCreditLedgerState,
} from '../../src/remote/credit-baseline.js';

const makeLedgerState = (overrides: Partial<RemoteCreditLedgerState> = {}): RemoteCreditLedgerState => ({
  hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: 1,
  receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  recordEnds: [[0, 0], [8, 60000]], opened: true, ...overrides,
});

const makeGrant = (overrides: Partial<RemoteCreditGrant> = {}): RemoteCreditGrant => ({
  hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: 2,
  receivedThroughSeq: 8, receivedThroughBytes: 60000, sendLimitSeq: 16, sendLimitBytes: 191072, ...overrides,
});

describe('RM-0 (d) credit proof: relay evaluator reuse and Remote two-node window', () => {
  it('pins Remote trunk credit bounds directly to the session relay evaluator constants', () => {
    expect(REMOTE_CREDIT_MAX_RECORDS).toBe(RELAY_LINK_MAX_FRAMES);
    expect(REMOTE_CREDIT_MAX_RECORDS).toBe(8);
    expect(REMOTE_CREDIT_MAX_BYTES).toBe(RELAY_LINK_MAX_PAYLOAD_BYTES);
    expect(REMOTE_CREDIT_MAX_BYTES).toBe(131072);
    expect(REMOTE_CREDIT_MAX_RECORDS * REMOTE_CATALOGUE_RECORD_MAX_BYTES).toBeLessThanOrEqual(REMOTE_CREDIT_MAX_BYTES);
    expect(REMOTE_CREDIT_MAX_RECORDS * REMOTE_TERMINAL_CHUNK_MAX_RAW_BYTES).toBe(REMOTE_CREDIT_MAX_BYTES);
  });

  it('delegates credit grant validation to chainCreditCheck across allow, backpressure, duplicate, and conflict cases', () => {
    const state = makeLedgerState();
    expect(evaluateRemoteCreditGrant(makeGrant(), state)).toBe('allow');
    expect(evaluateRemoteCreditGrant(makeGrant({ sendLimitSeq: 17 }), state)).toBe('relay_backpressure');
    expect(evaluateRemoteCreditGrant(makeGrant({ sendLimitBytes: 191073 }), state)).toBe('relay_backpressure');
    expect(evaluateRemoteCreditGrant(makeGrant({ creditRevision: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 }), state)).toBe('duplicate-no-grant');
    expect(evaluateRemoteCreditGrant(makeGrant({ sendLimitSeq: 7 }), state)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant({ receivedThroughBytes: 59999 }), state)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant({ hopId: 'other-socket' }), state)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant(), makeLedgerState({ opened: false }))).toBe('relay_protocol_refused');
  });

  it('delegates independent two-hop accounting to chainCreditTransfer and refuses copied downstream credit', () => {
    const upstream = makeGrant({ hopId: 'trunk-node-a', direction: 'node-to-app', creditRevision: 1, receivedThroughSeq: 4, receivedThroughBytes: 32768, sendLimitSeq: 8, sendLimitBytes: 131072 });
    const downstream = makeGrant({ hopId: 'browser-sock-1', direction: 'app-to-browser', creditRevision: 1, receivedThroughSeq: 2, receivedThroughBytes: 16384, sendLimitSeq: 8, sendLimitBytes: 131072 });
    const downstreamReceipt = makeGrant({ hopId: 'browser-sock-1', direction: 'app-to-browser', creditRevision: 2, receivedThroughSeq: 4, receivedThroughBytes: 32768, sendLimitSeq: 12, sendLimitBytes: 163840 });
    const base = {
      upstream, downstream, queueBefore: 16384, reservedBefore: 16384, queueAfter: 0, reservedAfter: 32768,
      totalBefore: 32768, totalAfter: 32768, upstreamNewCapacity: 0, reservedAfterReceipt: 16384,
    };

    expect(evaluateRemoteHopCreditTransfer({ ...base, downstreamReceiptValidated: true, copiedDownstreamCredit: false, downstreamReceipt })).toBe('independent-credit-and-transfer-model');
    expect(evaluateRemoteHopCreditTransfer({ ...base, downstreamReceiptValidated: false, copiedDownstreamCredit: true })).toBe('relay_frame_conflict');
  });

  it('exhausts 8 channel-1 records with Node A (7 parts + end), blocks Node B at zero credit, and emits Node B at catSeq=9', () => {
    const window = createRemoteChannelCreditWindow({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1,
      maxRecordBytes: REMOTE_CATALOGUE_RECORD_MAX_BYTES,
    });

    const nodeASeqs: number[] = [];
    for (let part = 0; part < 7; part += 1) {
      const res = window.send('node-A', 7936);
      expect(res).toMatchObject({ ok: true, nodeId: 'node-A' });
      if (res.ok) nodeASeqs.push(res.seq);
    }
    const ackBytes = 7 * 7936 + 256;
    expect(window.send('node-A', 256)).toEqual({ ok: true, nodeId: 'node-A', seq: 8, cumulativeBytes: ackBytes });
    expect(nodeASeqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(window.send('node-B', 512)).toEqual({ ok: false, reason: 'credit_exhausted' });

    expect(window.applyCredit({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: 2,
      receivedThroughSeq: 8, receivedThroughBytes: ackBytes, sendLimitSeq: 16, sendLimitBytes: ackBytes + REMOTE_CREDIT_MAX_BYTES,
    })).toBe('allow');
    expect(window.send('node-B', 512)).toEqual({ ok: true, nodeId: 'node-B', seq: 9, cumulativeBytes: ackBytes + 512 });
  });

  it('enforces the terminal raw-byte ceiling before reaching 8 records and resumes at the next ordinal', () => {
    const window = createRemoteChannelCreditWindow({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 2, linkGeneration: 1,
      initialLimitBytes: 32768, maxRecordBytes: REMOTE_TERMINAL_CHUNK_MAX_RAW_BYTES,
    });

    expect(window.send('node-A', 16384)).toEqual({ ok: true, nodeId: 'node-A', seq: 1, cumulativeBytes: 16384 });
    expect(window.send('node-A', 16384)).toEqual({ ok: true, nodeId: 'node-A', seq: 2, cumulativeBytes: 32768 });
    expect(window.send('node-A', 1)).toEqual({ ok: false, reason: 'credit_exhausted' });
    expect(window.applyCredit({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 2, linkGeneration: 1, creditRevision: 2,
      receivedThroughSeq: 2, receivedThroughBytes: 32768, sendLimitSeq: 10, sendLimitBytes: 32768 + REMOTE_CREDIT_MAX_BYTES,
    })).toBe('allow');
    expect(window.send('node-A', 16384)).toEqual({ ok: true, nodeId: 'node-A', seq: 3, cumulativeBytes: 49152 });
  });

  it('rejects non-monotonic credit acks, invalid channel/window bounds, bad nodeIds, and keeps recordEnds bounded', () => {
    const advancedState = makeLedgerState({
      creditRevision: 2, receivedThroughSeq: 6, receivedThroughBytes: 6000, sendLimitSeq: 10, sendLimitBytes: 131072,
      recordEnds: [[0, 0], [2, 2000], [6, 6000]],
    });
    expect(evaluateRemoteCreditGrant(makeGrant({
      creditRevision: 3, receivedThroughSeq: 2, receivedThroughBytes: 2000, sendLimitSeq: 10, sendLimitBytes: 131072,
    }), advancedState)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant({
      creditRevision: 3, receivedThroughSeq: 6, receivedThroughBytes: 5999, sendLimitSeq: 10, sendLimitBytes: 131072,
    }), advancedState)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant({
      creditRevision: 3, receivedThroughSeq: 6, receivedThroughBytes: 6000, sendLimitSeq: 5, sendLimitBytes: 131072,
    }), advancedState)).toBe('relay_frame_conflict');
    expect(evaluateRemoteCreditGrant(makeGrant({
      creditRevision: 3, receivedThroughSeq: 6, receivedThroughBytes: 6000, sendLimitSeq: 10, sendLimitBytes: 5999,
    }), advancedState)).toBe('relay_frame_conflict');

    const base = { hopId: 'browser-sock-1', direction: 'app-to-browser' as const, ch: 1, linkGeneration: 1, maxRecordBytes: 8192 };
    expect(() => createRemoteChannelCreditWindow({ ...base, ch: 0 })).toThrow(RangeError);
    expect(() => createRemoteChannelCreditWindow({ ...base, linkGeneration: 0 })).toThrow(RangeError);
    expect(() => createRemoteChannelCreditWindow({ ...base, maxRecordBytes: 0 })).toThrow(RangeError);
    expect(() => createRemoteChannelCreditWindow({ ...base, initialLimitRecords: REMOTE_CREDIT_MAX_RECORDS + 1 })).toThrow(RangeError);
    expect(() => createRemoteChannelCreditWindow({ ...base, initialLimitBytes: REMOTE_CREDIT_MAX_BYTES + 1 })).toThrow(RangeError);

    const window = createRemoteChannelCreditWindow(base);
    expect(window.send('', 1000)).toEqual({ ok: false, reason: 'invalid_node_id' });
    expect(window.send('n'.repeat(37), 1000)).toEqual({ ok: false, reason: 'invalid_node_id' });
    expect(window.send('nœud-1', 1000)).toEqual({ ok: false, reason: 'invalid_node_id' });

    for (let i = 0; i < 6; i += 1) expect(window.send('node-A', 1000)).toMatchObject({ ok: true, seq: i + 1 });
    expect(window.applyCredit({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: 2,
      receivedThroughSeq: 6, receivedThroughBytes: 6000, sendLimitSeq: 10, sendLimitBytes: 131072,
    })).toBe('allow');
    expect(window.applyCredit({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: 3,
      receivedThroughSeq: 2, receivedThroughBytes: 2000, sendLimitSeq: 10, sendLimitBytes: 131072,
    })).toBe('relay_frame_conflict');

    let rev = 2;
    let seq = 6;
    let bytes = 6000;
    for (let cycle = 0; cycle < 30; cycle += 1) {
      for (let i = 0; i < 4; i += 1) {
        seq += 1;
        bytes += 1000;
        expect(window.send('node-A', 1000)).toEqual({ ok: true, nodeId: 'node-A', seq, cumulativeBytes: bytes });
      }
      rev += 1;
      expect(window.applyCredit({
        hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1, creditRevision: rev,
        receivedThroughSeq: seq, receivedThroughBytes: bytes,
        sendLimitSeq: seq + REMOTE_CREDIT_MAX_RECORDS, sendLimitBytes: bytes + REMOTE_CREDIT_MAX_BYTES,
      })).toBe('allow');
      expect(window.retainedBoundaryCount()).toBeLessThanOrEqual(REMOTE_CREDIT_MAX_RECORDS + 1);
    }
  });
});

// RM-C credit: the sender-side trunk credit lane for channel 1 (§7.4 rule 2,
// §7.7 Suite 3). The lane queues catalogue records FIFO, stamps the
// connection-wide catSeq and s at send time, refuses to send at zero credit,
// resumes at the next ordinal when credit advances (across node boundaries),
// restarts at catSeq = 1 with fresh slices on reconnect, and coalesces the
// latest steady-state delta per node while credit is out.
import {
  buildTrunkCatalogueSnapshot,
  createTrunkCatalogueStaging as createTrunkCatalogueStagingRaw,
  type TrunkCatalogueSourceRow,
  type TrunkCatalogueStagingOptions,
} from '../../src/trunk/catalogue.js';

// One fresh receiver direction (§7.1) and one authenticated attachment
// (§7.2) per staging under test.
const createTrunkCatalogueStaging = (options: Partial<TrunkCatalogueStagingOptions> = {}) =>
  createTrunkCatalogueStagingRaw({
    sSequencer: createTrunkLinkSequencer(1),
    attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-test' },
    activationGate: openGate(),
    ...options,
  } as TrunkCatalogueStagingOptions);
import {
  createTrunkCreditLane as createTrunkCreditLaneRaw,
  type TrunkCreditLaneOptions,
} from '../../src/trunk/credit.js';
import { createTrunkActivationGate } from '../../src/trunk/state-sync.js';

// §7.2: the activation gate is mandatory on every trunk runtime surface, so
// a lane under test runs on an explicitly open one unless it supplies its
// own (the closed-gate and reconnect vectors own their gate).
const openGate = () => {
  const gate = createTrunkActivationGate({ now: () => 0 });
  gate.activate();
  return gate;
};

// One fresh link direction (§7.1) per lane, unless the test supplies the
// shared sequencer explicitly.
const createTrunkCreditLane = (
  options: Omit<TrunkCreditLaneOptions, 'sSequencer' | 'attachmentKey' | 'activationGate'>
    & Partial<Pick<TrunkCreditLaneOptions, 'sSequencer' | 'attachmentKey' | 'activationGate'>>,
) => createTrunkCreditLaneRaw({
  sSequencer: createTrunkLinkSequencer(options.linkGeneration),
  attachmentKey: 'test-attachment',
  activationGate: openGate(),
  ...options,
} as TrunkCreditLaneOptions);
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkLink } from './link-testkit.js';

const creditRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid,
  name: `name-${sid}`,
  workspaceLabel: `ws-${sid}`,
  cliHost: 'cli.example',
  workStatus: 'running',
  terminalHost: 'ws-01',
  startedAt: '2025-06-01T12:00:00Z',
});

const creditRows = (count: number, prefix: string): TrunkCatalogueSourceRow[] => {
  const width = String(count - 1).length;
  return Array.from({ length: count }, (_, i) => creditRow(`${prefix}${String(i).padStart(width, '0')}`));
};

const grantFor = (
  window: ReturnType<typeof createTrunkCreditLane>,
  receivedThroughSeq: number,
  receivedThroughBytes: number,
): RemoteCreditGrant => ({
  hopId: 'browser-sock-1',
  direction: 'app-to-browser',
  ch: 1,
  linkGeneration: window.linkGeneration(),
  creditRevision: window.creditRevision() + 1,
  receivedThroughSeq,
  receivedThroughBytes,
  sendLimitSeq: receivedThroughSeq + REMOTE_CREDIT_MAX_RECORDS,
  sendLimitBytes: receivedThroughBytes + REMOTE_CREDIT_MAX_BYTES,
});

describe('RM-C credit: catalogue lane two-node zero-credit, next-ordinal and reconnect corpus', () => {
  it('exhausts the shared window with node A and resumes node B at catSeq 9 across the boundary', () => {
    const lane = createTrunkCreditLane({
      hopId: 'browser-sock-1',
      direction: 'app-to-browser',
      ch: 1,
      linkGeneration: 1,
    });
    const a = buildTrunkCatalogueSnapshot({ nodeId: 'node-A', snapId: 'snap-a', rows: creditRows(112, 'a-'), catSeq: 1, s: 0 });
    if (!a.ok) throw new Error('expected node A snapshot to build');
    expect(a.records).toHaveLength(8); // 112 rows in 7 parts plus the end
    for (const record of a.records) lane.push('node-A', record);
    let cumulativeBytes = 0;
    for (let i = 0; i < 8; i += 1) {
      const pulled = lane.pull();
      if (!pulled) throw new Error(`expected record ${i + 1} to send`);
      expect(pulled.catSeq).toBe(i + 1);
      expect(pulled.record.catSeq).toBe(i + 1);
      expect(validateTrunkRecord(pulled.record)).toEqual({ ok: true });
      cumulativeBytes = pulled.cumulativeBytes;
    }
    const b = buildTrunkCatalogueSnapshot({ nodeId: 'node-B', snapId: 'snap-b', rows: creditRows(16, 'b-'), catSeq: 9, s: 8 });
    if (!b.ok) throw new Error('expected node B snapshot to build');
    lane.push('node-B', b.records[0]!);
    expect(lane.pull()).toBeNull(); // zero credit: no send occurs
    expect(lane.pendingCount()).toBe(1);

    expect(lane.applyCredit(grantFor(lane, 8, cumulativeBytes))).toBe('allow');
    const resumed = lane.pull();
    expect(resumed?.catSeq).toBe(9);
    expect(resumed?.record.nodeId).toBe('node-B');
  });

  it('pauses a longer snapshot after eight records and the visible slice changes only at its end', () => {
    const lane = createTrunkCreditLane({
      hopId: 'browser-sock-1',
      direction: 'app-to-browser',
      ch: 1,
      linkGeneration: 1,
    });
    const staging = createTrunkCatalogueStaging();
    const a = buildTrunkCatalogueSnapshot({ nodeId: 'node-A', snapId: 'snap-a', rows: creditRows(200, 'a-'), catSeq: 1, s: 0 });
    if (!a.ok) throw new Error('expected snapshot to build');
    expect(a.records).toHaveLength(14); // 13 parts plus the end
    for (const record of a.records) lane.push('node-A', record);
    let cumulativeBytes = 0;
    for (let i = 0; i < 8; i += 1) {
      const pulled = lane.pull();
      if (!pulled) throw new Error('expected record to send');
      expect(staging.stage(pulled.record).ok).toBe(true);
      cumulativeBytes = pulled.cumulativeBytes;
    }
    expect(lane.pull()).toBeNull(); // out of credit mid-snapshot
    expect(staging.slice('node-A')).toBeNull(); // unchanged until its end
    expect(lane.applyCredit(grantFor(lane, 8, cumulativeBytes))).toBe('allow');
    for (let i = 0; i < 6; i += 1) {
      const pulled = lane.pull();
      if (!pulled) throw new Error('expected resume to send');
      expect(staging.stage(pulled.record).ok).toBe(true);
    }
    const slice = staging.slice('node-A');
    expect(slice?.rows).toHaveLength(200);
  });

  it('reconnects with catSeq 1 and fresh slices after a mid-parts interrupt', () => {
    const gate = openGate();
    const senderS = createTrunkLinkSequencer(1);
    const receiverS = createTrunkLinkSequencer(1);
    const lane = createTrunkCreditLane({
      hopId: 'browser-sock-1',
      direction: 'app-to-browser',
      ch: 1,
      linkGeneration: 1,
      sSequencer: senderS,
      activationGate: gate,
    });
    const interrupted = buildTrunkCatalogueSnapshot({ nodeId: 'node-A', snapId: 'snap-a', rows: creditRows(200, 'a-'), catSeq: 1, s: 0 });
    if (!interrupted.ok) throw new Error('expected build');
    for (const record of interrupted.records) lane.push('node-A', record);
    for (let i = 0; i < 5; i += 1) {
      if (!lane.pull()) throw new Error('expected send');
    }
    // §7.5/§8: a lane never moves its own generation. The owner of the
    // sequencers resets both directions once, then installs a fresh lane.
    expect(() => lane.reconnect(2)).toThrow(TypeError);
    senderS.reset(2);
    receiverS.reset(2);
    expect(gate.activate()).toBe(true);
    const laneNext = createTrunkCreditLane({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 2,
      sSequencer: senderS, activationGate: gate,
    });
    expect(laneNext.pendingCount()).toBe(0);
    expect(laneNext.linkGeneration()).toBe(2);

    const fresh = buildTrunkCatalogueSnapshot({ nodeId: 'node-A', snapId: 'snap-a2', rows: creditRows(200, 'a-'), catSeq: 1, s: 0 });
    if (!fresh.ok) throw new Error('expected build');
    for (const record of fresh.records) laneNext.push('node-A', record);
    const staging = createTrunkCatalogueStaging({ sSequencer: receiverS });
    let cumulativeBytes = 0;
    for (let i = 0; i < 8; i += 1) {
      const pulled = laneNext.pull();
      if (!pulled) throw new Error('expected send');
      expect(pulled.catSeq).toBe(i + 1);
      expect(pulled.record.part).toBe(i);
      expect(staging.stage(pulled.record).ok).toBe(true);
      cumulativeBytes = pulled.cumulativeBytes;
    }
    expect(laneNext.pull()).toBeNull();
    expect(laneNext.applyCredit({ ...grantFor(laneNext, 8, cumulativeBytes), linkGeneration: 2 })).toBe('allow');
    for (let i = 0; i < 6; i += 1) {
      const pulled = laneNext.pull();
      if (!pulled) throw new Error('expected send');
      expect(staging.stage(pulled.record).ok).toBe(true);
    }
    expect(staging.slice('node-A')?.rows).toHaveLength(200);
  });

  it('coalesces steady-state deltas while out of credit and keeps the next-ordinal across nodes', () => {
    const lane = createTrunkCreditLane({
      hopId: 'browser-sock-1',
      direction: 'app-to-browser',
      ch: 1,
      linkGeneration: 1,
    });
    const a = buildTrunkCatalogueSnapshot({ nodeId: 'node-A', snapId: 'snap-a', rows: creditRows(16, 'a-'), catSeq: 1, s: 0 });
    if (!a.ok) throw new Error('expected build');
    for (const record of a.records) lane.push('node-A', record);
    let cumulativeBytes = 0;
    for (let i = 0; i < 2; i += 1) {
      const pulled = lane.pull();
      if (!pulled) throw new Error('expected send');
      cumulativeBytes = pulled.cumulativeBytes;
    }
    // Steady state, still inside the window: two projection changes for node B
    // coalesce to the latest while queued, and node C queues behind them.
    const firstB = { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-B', upserts: [{ ...creditRow('b-00'), workStatus: 'running' }], removes: [] };
    const latestB = { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-B', upserts: [{ ...creditRow('b-00'), workStatus: 'idle' }], removes: [] };
    const deltaC = { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-C', upserts: [], removes: ['c-00'] };
    lane.push('node-B', firstB);
    lane.push('node-B', latestB);
    lane.push('node-C', deltaC);
    expect(lane.pendingCount()).toBe(2); // node B coalesced to one record

    let pulled = lane.pull();
    if (!pulled) throw new Error('expected send');
    expect(pulled.catSeq).toBe(3);
    expect((pulled.record as { upserts: { workStatus: string }[] }).upserts[0]?.workStatus).toBe('idle');
    expect(validateTrunkRecord(pulled.record)).toEqual({ ok: true });

    pulled = lane.pull();
    if (!pulled) throw new Error('expected send');
    expect(pulled.catSeq).toBe(4);
    expect(pulled.record.nodeId).toBe('node-C');

    // Exhaust the record window one record at a time, then confirm the next
    // eligible record (a different node's) resumes at the next catSeq.
    for (let i = 5; i <= 8; i += 1) {
      lane.push('node-A', {
        v: 1,
        t: 'cat.delta',
        ch: 1,
        s: 0,
        catSeq: 0,
        nodeId: 'node-A',
        upserts: [{ ...creditRow('a-00'), workStatus: 'idle' }],
        removes: [],
      });
      pulled = lane.pull();
      if (!pulled) throw new Error(`expected record ${i} to send`);
      expect(pulled.catSeq).toBe(i);
      cumulativeBytes = pulled.cumulativeBytes;
    }
    expect(lane.pull()).toBeNull();
    expect(lane.applyCredit(grantFor(lane, 8, cumulativeBytes))).toBe('allow');
    lane.push('node-B', {
      v: 1,
      t: 'cat.delta',
      ch: 1,
      s: 0,
      catSeq: 0,
      nodeId: 'node-B',
      upserts: [{ ...creditRow('b-01'), workStatus: 'idle' }],
      removes: [],
    });
    const resumed = lane.pull();
    expect(resumed?.catSeq).toBe(9);
    expect(resumed?.record.nodeId).toBe('node-B');
  });

  it('sizes the record cap per channel: a legal 16 KiB term.out crosses a ch >= 2 lane', () => {
    const lane = createTrunkCreditLane({ hopId: 'trunk-1', direction: 'node-to-app', ch: 2, linkGeneration: 1 });
    const record = {
      v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true,
      dataB64: Buffer.alloc(16384, 65).toString('base64'),
    };
    lane.push('node-1', record);
    const pulled = lane.pull();
    if (!pulled) throw new Error('expected the legal term.out record to send');
    expect(pulled.record.t).toBe('term.out');
    // NEW-1: catSeq exists only on ch = 1 catalogue records; the closed
    // §7.2 schemas refuse it as an unknown field on every other record.
    expect(pulled.record).not.toHaveProperty('catSeq');
    expect(validateTrunkRecord(pulled.record)).toEqual({ ok: true });
  });

  it('validates the stamped record in pull and refuses a schema-invalid one without sending it', () => {
    const lane = createTrunkCreditLane({ hopId: 'trunk-1', direction: 'node-to-app', ch: 2, linkGeneration: 1 });
    lane.push('node-1', {
      v: 1, t: 'term.gap', ch: 2, s: 0, fromSeq: 10, toSeq: 10,
    });
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_record' });
    expect(lane.pendingCount()).toBe(0);
  });

  it('returns a typed refusal instead of throwing when a record exceeds its channel cap', () => {
    const lane = createTrunkCreditLane({ hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1 });
    lane.push('node-1', {
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1',
      upserts: [{ ...creditRow('a-00'), name: 'n'.repeat(9000) }], removes: [],
    });
    expect(() => lane.pull()).not.toThrow();
    expect(lane.pullRefusal()).toEqual({ code: 'record_oversize' });
    expect(lane.pendingCount()).toBe(0);
  });

  it('merges queued deltas at projection level instead of replacing a queued diff', () => {
    const lane = createTrunkCreditLane({ hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1 });
    const delta = (upserts: TrunkCatalogueSourceRow[], removes: string[]) => ({
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts, removes,
    });
    lane.push('node-1', delta([{ ...creditRow('a-00'), workStatus: 'running' }], ['c-00']));
    lane.push('node-1', delta(
      [{ ...creditRow('a-00'), workStatus: 'idle' }, { ...creditRow('b-00'), workStatus: 'running' }],
      ['a-01'],
    ));
    lane.push('node-1', delta([], ['a-00']));
    expect(lane.pendingCount()).toBe(1);
    const pulled = lane.pull();
    if (!pulled) throw new Error('expected merged delta to send');
    expect(validateTrunkRecord(pulled.record)).toEqual({ ok: true });
    const merged = pulled.record as { upserts: TrunkCatalogueSourceRow[]; removes: string[] };
    expect(merged.upserts.map((row) => row.sid)).toEqual(['b-00']);
    expect([...merged.removes].sort()).toEqual(['a-00', 'a-01', 'c-00']);
  });

  it('splits a merged delta past 16 entries over consecutive queued records', () => {
    const lane = createTrunkCreditLane({ hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1 });
    const delta = (sids: string[]) => ({
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1',
      upserts: sids.map((sid) => creditRow(sid)), removes: [] as string[],
    });
    lane.push('node-1', delta(Array.from({ length: 10 }, (_, i) => `a-${i}`)));
    lane.push('node-1', delta(Array.from({ length: 10 }, (_, i) => `b-${i}`)));
    expect(lane.pendingCount()).toBe(2);
    const first = lane.pull();
    const second = lane.pull();
    if (!first || !second) throw new Error('expected two merged records to send');
    expect((first.record.upserts as unknown[]).length).toBe(16);
    expect((second.record.upserts as unknown[]).length).toBe(4);
    expect(second.catSeq).toBe(first.catSeq + 1);
  });

  it('drops queued parts and deltas of a superseded snapshot when its replacement starts', () => {
    const lane = createTrunkCreditLane({ hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1 });
    const oldSnap = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-old', rows: creditRows(17, 'a-'), catSeq: 1, s: 0 });
    const newSnap = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-new', rows: creditRows(17, 'a-'), catSeq: 1, s: 0 });
    if (!oldSnap.ok || !newSnap.ok) throw new Error('expected builds');
    lane.push('node-1', oldSnap.records[0]!);
    lane.push('node-1', { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'] });
    lane.push('node-1', newSnap.records[0]!);
    expect(lane.pendingCount()).toBe(1);
    lane.push('node-1', newSnap.records[1]!);
    lane.push('node-1', newSnap.records[2]!);
    expect(lane.pendingCount()).toBe(3);
    expect(lane.pull()?.record.snapId).toBe('snap-new');
  });

  it('requires the shared link s sequencer instead of keeping a private one', () => {
    expect(() => createTrunkCreditLaneRaw({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, linkGeneration: 1,
    } as never)).toThrow(TypeError);
    // Two lanes of one direction share the link-wide s without repetition.
    const seq = createTrunkLinkSequencer(1);
    const catLane = createTrunkCreditLane({ hopId: 'trunk-1', direction: 'node-to-app', ch: 1, linkGeneration: 1, sSequencer: seq });
    const termLane = createTrunkCreditLane({ hopId: 'trunk-1', direction: 'node-to-app', ch: 2, linkGeneration: 1, sSequencer: seq });
    catLane.push('node-1', { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'] });
    termLane.push('node-1', { v: 1, t: 'term.gap', ch: 2, s: 0, fromSeq: 1, toSeq: 5 });
    expect(catLane.pull()?.s).toBe(0);
    expect(termLane.pull()?.s).toBe(1);
  });

  it('stamps s from the shared link sequencer and fails closed when generations disagree', () => {
    const gate = openGate();
    const seq = createTrunkLinkSequencer(1);
    expect(seq.next()).toBe(0); // hello already took s 0 on this direction
    const lane = createTrunkCreditLane({
      hopId: 'browser-sock-1',
      direction: 'app-to-browser',
      ch: 1,
      linkGeneration: 1,
      sSequencer: seq,
      activationGate: gate,
    });
    lane.push('node-1', { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'] });
    const pulled = lane.pull();
    if (!pulled) throw new Error('expected send');
    expect(pulled.s).toBe(1);
    // §7.5/§8: a lane never moves its own generation. The standalone surface
    // refuses reconnect outright, so no lane can rebind its window while the
    // shared sequencer and gate stay on the old generation.
    expect(() => lane.reconnect(2)).toThrow(TypeError);
    expect(lane.linkGeneration()).toBe(1);
    expect(seq.peek()).toBe(2);
    expect(seq.generation()).toBe(1);
    expect(gate.assertOpen()).toEqual({ ok: true });
    // The coherent transition belongs to the sequencer's owner: reset the
    // shared sequencer once, then install a fresh lane for the generation.
    seq.reset(2);
    const next = createTrunkCreditLane({
      hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 2,
      sSequencer: seq, activationGate: gate,
    });
    next.push('node-1', { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-01'] });
    expect(next.pull()?.s).toBe(0);
  });

  // §8: production-owned sequencers and gates are not reachable from any
  // operational surface — the owner exposes no accessor for them, so no
  // standalone mutator can operate on production-owned state.
  it('exposes no sequencer, gate, registry or transition accessor on the owner', () => {
    const link = createTrunkTestLink({
      attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-1' },
      authorizedNodes: ['node-1'], role: 'node',
    });
    for (const key of ['sequencer', 'activationGate', 'onTransition', 'terminals']) {
      expect(key in link).toBe(false);
    }
    expect(link.operations()).not.toHaveProperty('reconnect');
  });

  it('requires the trunk activation gate and holds the queue untouched while the link is closed', () => {
    expect(() => createTrunkCreditLaneRaw({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, linkGeneration: 1,
      sSequencer: createTrunkLinkSequencer(1), attachmentKey: 'test-attachment',
    } as never)).toThrow(TypeError);
    const gate = createTrunkActivationGate({ now: () => 0 });
    gate.arm();
    const seq = createTrunkLinkSequencer(1);
    const lane = createTrunkCreditLane({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, linkGeneration: 1,
      sSequencer: seq, activationGate: gate,
    });
    lane.push('node-1', { v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'] });
    // §7.2: only sync and connection maintenance cross before state.active;
    // the lane pauses with its queue and its s untouched.
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'sync-state-invalid' });
    expect(lane.pendingCount()).toBe(1);
    expect(seq.peek()).toBe(0);
    expect(gate.activate()).toBe(true);
    expect(lane.pull()?.s).toBe(0);
    expect(lane.pullRefusal()).toBeNull();
  });

  // N4: a generation transition is the link owner's act, not one lane's.
  // Two lanes on one link are never called back into it: each keeps its own
  // bookkeeping and fails closed through its stale capability, while the
  // owner installs the next generation once for every new lane.
  it('moves every lane of a link through one generation transition', () => {
    const link = createTrunkTestLink({
      attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-1' },
      authorizedNodes: ['node-1', 'node-2'],
      role: 'node',
    });
    // §7.2: the lanes are operational only on an activated link, so the
    // handshake has already consumed the first two node→app slots.
    activateTrunkLink(link);
    const wired = { hopId: 'trunk-1', direction: 'node-to-app' as const, attachmentKey: 'test-attachment', link };
    const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const bound = link.bindTerminal(terminal, { attachment: link.attachment(), sid: 'sess-1', nodeId: 'node-2' });
    if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
    expect(link.openTerminal(terminal, bound.handle, {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0,
      gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    })).toMatchObject({ ok: true, record: { t: 'term.opened', s: 2 } });
    const catalogueLane = createTrunkCreditLaneRaw({ ...wired, ch: 1 });
    const terminalLane = createTrunkCreditLaneRaw({ ...wired, ch: 2 });
    const delta = (sid: string) => ({
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: [sid],
    });
    const termOut = {
      v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==',
    };
    catalogueLane.push('node-1', delta('a-00'));
    terminalLane.push('node-2', termOut);
    expect(catalogueLane.pull()?.s).toBe(3);
    // §7.1: one `s` space per direction, shared across channels.
    expect(terminalLane.pull()).toMatchObject({ s: 4, catSeq: 1, cumulativeBytes: 1 });
    catalogueLane.push('node-1', delta('a-01'));
    // A lane never moves the link generation on its own, and the wired
    // surface refuses to mix a link with hand-wired shared state.
    expect(() => terminalLane.reconnect(2)).toThrow(TypeError);
    expect(() => createTrunkCreditLaneRaw({
      ...wired, ch: 1, sSequencer: createTrunkLinkSequencer(1),
    } as never)).toThrow(TypeError);
    expect(() => createTrunkCreditLaneRaw({
      hopId: 'browser-sock-1', direction: 'app-to-browser', attachmentKey: 'test-attachment', link, ch: 1,
    } as never)).toThrow(TypeError);
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app' }).peek()).toBe(0);
    // §7.5 / I8: no lane is called back during the transition — the sibling
    // keeps its own generation, its queued head and a closed gate.
    expect(catalogueLane.linkGeneration()).toBe(1);
    expect(terminalLane.linkGeneration()).toBe(1);
    expect(catalogueLane.pendingCount()).toBe(1);
    expect(catalogueLane.pull()).toBeNull();
    expect(catalogueLane.pullRefusal()).toEqual({ code: 'sync-state-invalid' });
    // A previous-generation lane fails closed through its stale capability
    // instead of being silently rewired onto the new generation.
    activateTrunkLink(link);
    expect(() => catalogueLane.pull()).toThrow(RangeError);
    // §7.5: the owner installs a fresh lane on the current generation, and
    // that lane continues the new generation's own `s` space.
    const nextCatalogue = createTrunkCreditLaneRaw({ ...wired, ch: 1 });
    expect(nextCatalogue.linkGeneration()).toBe(2);
    expect(nextCatalogue.pendingCount()).toBe(0);
    nextCatalogue.push('node-1', delta('a-02'));
    expect(nextCatalogue.pull()?.s).toBe(2);
  });
});

// RM-C abc3 (F11/N2/I11): credit is accounted to the authoritative identity
// — the catalogue record's nodeId, or the terminal binding's node — never
// to the queued head's self-declared node, and a refusal spends neither the
// credit ordinal nor the link sequence.
describe('RM-C abc3 credit attribution', () => {
  const deltaFor = (nodeId: string, sid: string) => ({
    v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId, upserts: [], removes: [sid],
  });
  const activeNodeLink = (authorizedNodes: string[]) => {
    const link = createTrunkTestLink({
      attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-1' },
      authorizedNodes,
      role: 'node',
    });
    activateTrunkLink(link);
    return link;
  };

  it('refuses catalogue credit under a queued node that disagrees with the record node', () => {
    const link = activeNodeLink(['node-1', 'node-2']);
    const lane = createTrunkCreditLaneRaw({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, attachmentKey: 'scope', link,
    });
    const before = link.snapshot().sequences['node-to-app'];
    const admittedBefore = link.admittedOutbound().length;
    lane.push('node-2', deltaFor('node-1', 'a-00'));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_node_id' });
    expect(lane.pendingCount()).toBe(0);
    expect(link.snapshot().sequences['node-to-app']).toBe(before);
    expect(link.admittedOutbound()).toHaveLength(admittedBefore);
    // The previewed ordinal commits exactly once for the matching node.
    lane.push('node-1', deltaFor('node-1', 'a-01'));
    const pulled = lane.pull();
    if (!pulled) throw new Error('expected send');
    expect(pulled).toMatchObject({ catSeq: 1, s: before });
    expect(pulled.record.nodeId).toBe('node-1');
  });

  it('accounts terminal credit to the binding node, not the queued node', () => {
    const link = activeNodeLink(['node-1', 'node-2']);
    const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const bound = link.bindTerminal(terminal, { attachment: link.attachment(), sid: 'sess-1', nodeId: 'node-2' });
    if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
    expect(link.openTerminal(terminal, bound.handle, {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0,
      gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    })).toMatchObject({ ok: true });
    const lane = createTrunkCreditLaneRaw({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 2, attachmentKey: 'scope', link,
    });
    const termOut = {
      v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==',
    };
    const before = link.snapshot().sequences['node-to-app'];
    lane.push('node-1', termOut);
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_node_id' });
    expect(link.snapshot().sequences['node-to-app']).toBe(before);
    lane.push('node-2', termOut);
    expect(lane.pull()).toMatchObject({ s: before, catSeq: 1, cumulativeBytes: 1 });
  });

  it('spends no credit or sequence on a standalone schema-invalid record', () => {
    const lane = createTrunkCreditLane({ hopId: 'trunk-1', direction: 'node-to-app', ch: 2, linkGeneration: 1 });
    lane.push('node-1', { v: 1, t: 'term.gap', ch: 2, s: 0, fromSeq: 10, toSeq: 10 });
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_record' });
    lane.push('node-1', {
      v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
      firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==',
    });
    expect(lane.pull()).toMatchObject({ s: 0, catSeq: 1, cumulativeBytes: 1 });
  });

  it('refuses standalone catalogue credit when the queued node disagrees with the record node', () => {
    const lane = createTrunkCreditLane({ hopId: 'browser-sock-1', direction: 'app-to-browser', ch: 1, linkGeneration: 1 });
    lane.push('node-A', deltaFor('node-B', 'a-00'));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_node_id' });
    lane.push('node-A', deltaFor('node-A', 'a-01'));
    expect(lane.pull()).toMatchObject({ catSeq: 1, s: 0 });
  });
});
