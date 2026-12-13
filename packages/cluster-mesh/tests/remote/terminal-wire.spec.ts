// RM-C terminal wire (SPEC_EVOL_REMOTE_FASTLANE.md §7.2, §7.3 rules 1 and 2,
// §7.4 rules 3-5, §7.5; WET-2.2): the node-side term.out emission —
// coalescing of consecutive complete chunks up to 16 384 raw bytes or 16 ms
// into one firstSeq/lastSeq record, segmentation of a single chunk above
// 16 384 raw bytes (seg from 0, segLast on the final segment, sent alone,
// raw UTF-8 bytes split so a multi-byte character may straddle two
// segments), the browser-side applier rules (appliedSeq and
// receivedSegBytes, coalesced records applied whole or discarded whole,
// already-received byte prefixes discarded on re-delivery, firstSeq >
// appliedSeq + 1 asked to fill as a gap), the workstation input
// deduplication log (term.in.sync replaying term.in.ack outcomes in inSeq
// order without calling the host PTY, the fail-closed 512 unacknowledged
// cap with log-full, the 256-entry recent-acknowledged window, FIFO
// eviction past 4 ended epochs surfacing term.in.synced evicted), the
// term.gap host-eviction re-sync with a fresh term.opened, and the §7.5
// resume envelope (afterSeq = appliedSeq, plus receivedSegBytes for an
// in-progress segmented chunk).
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate } from '../../src/trunk/state-sync.js';
import { TRUNK_RECORD_MAX_BYTES, trunkRecordJcsBytes } from '../../src/trunk/wire.js';
import {
  TRUNK_TERM_ACKED_WINDOW,
  TRUNK_TERM_CHUNK_MAX_RAW_BYTES,
  TRUNK_TERM_COALESCE_WINDOW_MS,
  TRUNK_TERM_ENDED_EPOCHS,
  TRUNK_TERM_IN_WINDOW_BYTES,
  TRUNK_TERM_IN_WINDOW_RECORDS,
  TRUNK_TERM_UNACKED_LOG_CAP,
  buildTrunkResume,
  buildTrunkTermAckRecords,
  buildTrunkTermGap,
  buildTrunkTermInSync,
  buildTrunkTermOpened,
  buildTrunkTermOutRecords,
  buildTrunkTermSynced,
  createTrunkInputDedupLog,
  createTrunkTermOutputApplier,
  isWithinTrunkTermInWindow,
  type TrunkTermChunk,
  type TrunkTermEmitContext,
} from '../../src/trunk/terminal.js';

const SID = 'sess-0001';

const asBytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

const dataOf = (record: Record<string, unknown>): Buffer =>
  Buffer.from(record.dataB64 as string, 'base64');

const okOnWire = (record: Record<string, unknown>): void => {
  const check = validateTrunkRecord(record);
  if (!check.ok) throw new Error(`expected record to validate: ${JSON.stringify(check)}`);
  expect(trunkRecordJcsBytes(record).length).toBeLessThanOrEqual(TRUNK_RECORD_MAX_BYTES);
};

// §7.2: the activation gate is mandatory on every trunk runtime surface.
// The recorded emission vectors run after state.active on an explicitly
// open gate; the closed-gate vectors arm their own.
const openGate = () => {
  const gate = createTrunkActivationGate({ now: () => 0 });
  gate.activate();
  return gate;
};
const GATE = openGate();

// buildTrunkTermOutRecords reports the closed-gate refusal instead of
// throwing, so every emission vector unwraps the batch explicitly.
const emit = (context: TrunkTermEmitContext, chunks: readonly TrunkTermChunk[]): Record<string, unknown>[] => {
  const batch = buildTrunkTermOutRecords(context, chunks);
  if (!batch.ok) throw new Error(`expected term.out records: ${batch.code}`);
  return batch.records;
};

// 16 383 ASCII bytes + one two-byte é: the é straddles the 16 384-byte
// segment boundary.
const SPLIT_TEXT = 'a'.repeat(TRUNK_TERM_CHUNK_MAX_RAW_BYTES - 1) + 'é';

describe('RM-C terminal output emission (§7.4 rule 3, §7.3 rule 1)', () => {
  const CTX = { sid: SID, incarnation: 3, ch: 2, firstS: 1, activationGate: GATE } as const;

  it('coalesces consecutive complete chunks into one firstSeq/lastSeq record', () => {
    const records = emit(CTX, [
      { seq: 1, raw: asBytes('hel'), atMs: 0 },
      { seq: 2, raw: asBytes('lo '), atMs: 5 },
      { seq: 3, raw: asBytes('world'), atMs: TRUNK_TERM_COALESCE_WINDOW_MS },
    ]);
    expect(records).toHaveLength(1);
    const [merged] = records;
    expect(merged).toMatchObject({
      v: 1,
      t: 'term.out',
      ch: 2,
      s: 1,
      sid: SID,
      incarnation: 3,
      firstSeq: 1,
      lastSeq: 3,
      seg: 0,
      segLast: true,
    });
    expect(dataOf(merged).toString('utf8')).toBe('hello world');
    okOnWire(merged);
  });

  it('closes the run at 16 384 raw bytes or past the 16 ms window, and never merges across a seq hole', () => {
    const exact = emit(CTX, [
      { seq: 1, raw: asBytes('a'.repeat(8192)), atMs: 0 },
      { seq: 2, raw: asBytes('b'.repeat(8192)), atMs: 0 },
    ]);
    expect(exact).toHaveLength(1);
    expect(exact[0]).toMatchObject({ firstSeq: 1, lastSeq: 2 });
    expect(dataOf(exact[0])).toHaveLength(TRUNK_TERM_CHUNK_MAX_RAW_BYTES);
    okOnWire(exact[0]);

    const over = emit(CTX, [
      { seq: 1, raw: asBytes('a'.repeat(8192)), atMs: 0 },
      { seq: 2, raw: asBytes('b'.repeat(8192)), atMs: 0 },
      { seq: 3, raw: asBytes('c'), atMs: 0 },
    ]);
    expect(over).toHaveLength(2);
    expect(over[0]).toMatchObject({ firstSeq: 1, lastSeq: 2 });
    expect(over[1]).toMatchObject({ firstSeq: 3, lastSeq: 3 });

    const late = emit(CTX, [
      { seq: 1, raw: asBytes('a'), atMs: 0 },
      { seq: 2, raw: asBytes('b'), atMs: TRUNK_TERM_COALESCE_WINDOW_MS + 1 },
    ]);
    expect(late).toHaveLength(2);

    // A seq hole never merges: the node never renumbers, so the run breaks.
    const hole = emit(CTX, [
      { seq: 1, raw: asBytes('a'), atMs: 0 },
      { seq: 3, raw: asBytes('c'), atMs: 0 },
    ]);
    expect(hole).toHaveLength(2);
    expect(hole[1]).toMatchObject({ firstSeq: 3, lastSeq: 3 });
  });

  it('segments a single chunk above 16 384 raw bytes alone, splitting raw UTF-8 so a multi-byte character straddles segments', () => {
    const raw = asBytes(SPLIT_TEXT);
    expect(raw).toHaveLength(TRUNK_TERM_CHUNK_MAX_RAW_BYTES + 1);
    const records = emit(CTX, [
      { seq: 1, raw: asBytes('pre '), atMs: 0 },
      { seq: 2, raw, atMs: 0 },
      { seq: 3, raw: asBytes(' post'), atMs: 0 },
    ]);
    // The segmented chunk is sent alone: pre, seg 0, seg 1, post.
    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({ firstSeq: 1, lastSeq: 1, seg: 0, segLast: true });
    expect(records[1]).toMatchObject({ firstSeq: 2, lastSeq: 2, seg: 0, segLast: false });
    expect(records[2]).toMatchObject({ firstSeq: 2, lastSeq: 2, seg: 1, segLast: true });
    expect(records[3]).toMatchObject({ firstSeq: 3, lastSeq: 3, seg: 0, segLast: true });
    expect(dataOf(records[1])).toHaveLength(TRUNK_TERM_CHUNK_MAX_RAW_BYTES);
    // The two-byte é straddles: segment 0 ends on its UTF-8 leading byte and
    // segment 1 holds the continuation byte.
    expect(dataOf(records[1]).at(-1)! & 0xc0).toBe(0xc0);
    for (const record of records) okOnWire(record);
    // Reassembly: the browser concatenates segment bytes and decodes only
    // the complete chunk.
    expect(Buffer.concat([dataOf(records[1]), dataOf(records[2])]).toString('utf8')).toBe(SPLIT_TEXT);
  });
});

describe('RM-C browser output applier (§7.3 rule 1)', () => {
  const splitRecords = (seq: number, firstS: number): Record<string, unknown>[] =>
    emit(
      { sid: SID, incarnation: 3, ch: 2, firstS, activationGate: GATE },
      [{ seq, raw: asBytes(SPLIT_TEXT), atMs: 0 }],
    );

  it('applies a coalesced record whole, drops re-delivered records and asks to fill gaps', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [merged] = emit(
      { sid: SID, incarnation: 3, ch: 2, firstS: 1, activationGate: GATE },
      [
        { seq: 1, raw: asBytes('one '), atMs: 0 },
        { seq: 2, raw: asBytes('two'), atMs: 0 },
      ],
    );
    const applied = applier.apply(merged);
    expect(applied.decoded).toBe('one two');
    expect(applied.appliedSeq).toBe(2);
    expect(applier.state()).toEqual({ appliedSeq: 2, receivedSegBytes: 0 });

    // A record fully at or below appliedSeq is dropped whole.
    const again = applier.apply({ ...merged, s: 9 });
    expect(again.dropped).toBe(true);
    expect(again.decoded).toBe('');
    expect(applier.state()).toEqual({ appliedSeq: 2, receivedSegBytes: 0 });

    // firstSeq > appliedSeq + 1 is a gap the browser asks to fill; the
    // applied state never changes.
    const [ahead] = emit(
      { sid: SID, incarnation: 3, ch: 2, firstS: 2, activationGate: GATE },
      [{ seq: 7, raw: asBytes('x'), atMs: 0 }],
    );
    const gapped = applier.apply(ahead);
    expect(gapped.gap).toEqual({ fromSeq: 3, toSeq: 6 });
    expect(gapped.decoded).toBe('');
    expect(applier.state()).toEqual({ appliedSeq: 2, receivedSegBytes: 0 });
  });

  it('buffers segments, decodes only the reassembled chunk and advances appliedSeq at segLast', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [seg0, seg1] = splitRecords(1, 1);
    const afterFirst = applier.apply(seg0);
    expect(afterFirst.appliedSeq).toBe(0);
    expect(afterFirst.receivedSegBytes).toBe(TRUNK_TERM_CHUNK_MAX_RAW_BYTES);
    expect(afterFirst.decoded).toBe('');
    const afterLast = applier.apply(seg1);
    expect(afterLast.decoded).toBe(SPLIT_TEXT);
    expect(applier.state()).toEqual({ appliedSeq: 1, receivedSegBytes: 0 });
  });

  it('discards the already-received byte prefix when the node re-sends the in-progress chunk from seg 0', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [seg0, seg1] = splitRecords(1, 1);
    applier.apply(seg0);
    // Resume re-delivery: seg 0 arrives again fully received (dropped
    // overlap), then the final segment applies the chunk exactly once.
    const redelivered = applier.apply({ ...seg0, s: 20 });
    expect(redelivered.dropped).toBe(true);
    const done = applier.apply({ ...seg1, s: 21 });
    expect(done.decoded).toBe(SPLIT_TEXT);
    expect(applier.state()).toEqual({ appliedSeq: 1, receivedSegBytes: 0 });
  });

  it('discards a partially overlapping record whole instead of emitting a backwards gap', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [run] = emit({ sid: SID, incarnation: 3, ch: 2, firstS: 1, activationGate: GATE }, [
      { seq: 1, raw: asBytes('ab'), atMs: 0 },
      { seq: 2, raw: asBytes('cd'), atMs: 0 },
    ]);
    applier.apply(run);
    const overlap = applier.apply({ ...run, s: 9, firstSeq: 2, lastSeq: 3, dataB64: Buffer.from('ef').toString('base64') });
    expect(overlap.dropped).toBe(true);
    expect(overlap.gap).toBeNull();
    expect(applier.state()).toEqual({ appliedSeq: 2, receivedSegBytes: 0 });
    expect(() => emit({ sid: SID, incarnation: 3, ch: 1, firstS: 1, activationGate: GATE }, [
      { seq: 1, raw: asBytes('x'), atMs: 0 },
    ])).toThrow(RangeError);
  });

  it('fails closed without state change when a whole record conflicts with an in-progress segment', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [seg0] = splitRecords(1, 1);
    applier.apply(seg0);
    const [whole] = emit(
      { sid: SID, incarnation: 3, ch: 2, firstS: 3, activationGate: GATE },
      [
        { seq: 1, raw: asBytes('x'), atMs: 0 },
        { seq: 2, raw: asBytes('y'), atMs: 0 },
      ],
    );
    const conflict = applier.apply(whole);
    expect(conflict.decoded).toBe('');
    expect(conflict.gap).toEqual({ fromSeq: 1, toSeq: 1 });
    expect(applier.state()).toEqual({ appliedSeq: 0, receivedSegBytes: TRUNK_TERM_CHUNK_MAX_RAW_BYTES });
  });
});

describe('RM-C input deduplication log and term.in.sync replay (§7.3 rule 2)', () => {
  const REF = { sid: SID, generation: 2, incarnation: 3, epoch: 7 } as const;

  it('replays recorded outcomes after lastAckedInSeq in inSeq order without calling the host PTY', () => {
    const log = createTrunkInputDedupLog();
    expect(log.record({ ...REF, inSeq: 1 }, { result: 'applied', reason: 'ok' })).toMatchObject({ status: 'recorded' });
    expect(
      log.record({ ...REF, inSeq: 2 }, { result: 'refused', reason: 'not-controller' }),
    ).toMatchObject({ status: 'recorded' });
    expect(
      log.record({ ...REF, inSeq: 3 }, { result: 'uncertain', reason: 'input-delivery-uncertain' }),
    ).toMatchObject({ status: 'recorded' });
    log.ackThrough(REF, 3);
    // The replay reads the log only: the host PTY is never called.
    const sync = log.sync(REF, 2);
    expect(sync.evicted).toBe(false);
    expect(sync.acks).toEqual([
      { inSeq: 3, result: 'uncertain', reason: 'input-delivery-uncertain' },
    ]);
    expect(sync.syncedThroughInSeq).toBe(3);
  });

  it(`keeps at most the ${TRUNK_TERM_ACKED_WINDOW} most recent browser-acknowledged entries, pruning older ones eagerly`, () => {
    const log = createTrunkInputDedupLog();
    for (let inSeq = 1; inSeq <= 300; inSeq += 1) {
      expect(log.record({ ...REF, inSeq }, { result: 'applied', reason: 'ok' })).toMatchObject({ status: 'recorded' });
    }
    log.ackThrough(REF, 300);
    // maxAckedInSeq - 255 = 45: entries 1..44 are eagerly pruned.
    const sync = log.sync(REF, 0);
    expect(sync.acks[0]).toEqual({ inSeq: 45, result: 'applied', reason: 'ok' });
    expect(sync.acks).toHaveLength(TRUNK_TERM_ACKED_WINDOW);
    expect(sync.syncedThroughInSeq).toBe(300);
  });

  it(`fails closed with log-full only on active-epoch unacknowledged overflow at ${TRUNK_TERM_UNACKED_LOG_CAP} entries`, () => {
    const log = createTrunkInputDedupLog();
    for (let inSeq = 1; inSeq <= TRUNK_TERM_UNACKED_LOG_CAP; inSeq += 1) {
      expect(log.record({ ...REF, inSeq }, { result: 'applied', reason: 'ok' })).toMatchObject({ status: 'recorded' });
    }
    expect(log.record({ ...REF, inSeq: 513 }, { result: 'applied', reason: 'ok' })).toEqual({ status: 'log-full' });
    // Acknowledged overflow never triggers log-full: after the browser
    // acknowledges, the log is open again.
    log.ackThrough(REF, 512);
    expect(log.record({ ...REF, inSeq: 513 }, { result: 'applied', reason: 'ok' })).toMatchObject({ status: 'recorded' });
  });

  it(`prunes acknowledged entries of an ended epoch immediately and FIFO-evicts past ${TRUNK_TERM_ENDED_EPOCHS} ended epochs`, () => {
    const log = createTrunkInputDedupLog();
    log.record({ ...REF, inSeq: 1 }, { result: 'applied', reason: 'ok' });
    log.record({ ...REF, inSeq: 2 }, { result: 'refused', reason: 'excluded' });
    log.ackThrough(REF, 1);
    log.endEpoch(REF);
    // Ended epoch: the browser-acknowledged entry is pruned immediately;
    // the unacknowledged remnant is retained and replayed.
    const ended = log.sync(REF, 0);
    expect(ended.acks).toEqual([{ inSeq: 2, result: 'refused', reason: 'excluded' }]);
    expect(ended.evicted).toBe(false);
    expect(ended.syncedThroughInSeq).toBe(2);

    // Four more ended epochs: the FIFO cap evicts epoch 7's remnants, and a
    // later sync of the evicted epoch reports evicted with no replay.
    for (let extra = 1; extra <= TRUNK_TERM_ENDED_EPOCHS; extra += 1) {
      const ref = { ...REF, epoch: 7 + extra };
      log.record({ ...ref, inSeq: 1 }, { result: 'applied', reason: 'ok' });
      log.endEpoch(ref);
    }
    const evicted = log.sync(REF, 0);
    expect(evicted.acks).toEqual([]);
    expect(evicted.evicted).toBe(true);
    expect(evicted.syncedThroughInSeq).toBe(0);
    // The newest ended epoch is still retained.
    const newest = log.sync({ ...REF, epoch: 7 + TRUNK_TERM_ENDED_EPOCHS }, 0);
    expect(newest.acks).toEqual([{ inSeq: 1, result: 'applied', reason: 'ok' }]);
    expect(newest.evicted).toBe(false);
  });

  it('answers a repeated inSeq from the log as duplicate without overwriting the stored outcome', () => {
    const log = createTrunkInputDedupLog();
    expect(log.record({ ...REF, inSeq: 1 }, { result: 'applied', reason: 'ok' })).toMatchObject({ status: 'recorded' });
    expect(log.record({ ...REF, inSeq: 1 }, { result: 'refused', reason: 'excluded' })).toEqual({
      status: 'duplicate',
      ack: { inSeq: 1, result: 'applied', reason: 'ok' },
    });
    expect(log.sync(REF, 0).acks).toEqual([{ inSeq: 1, result: 'applied', reason: 'ok' }]);
    expect(log.lookup({ ...REF, inSeq: 1 })).toEqual({ inSeq: 1, result: 'applied', reason: 'ok' });
    expect(log.lookup({ ...REF, inSeq: 9 })).toBeUndefined();
  });

  it('answers an out-of-window acknowledged inSeq as pruned-already-acked, never as recorded', () => {
    const log = createTrunkInputDedupLog();
    for (let inSeq = 1; inSeq <= 300; inSeq += 1) {
      log.record({ ...REF, inSeq }, { result: 'applied', reason: 'ok' });
    }
    log.ackThrough(REF, 300);
    expect(log.record({ ...REF, inSeq: 10 }, { result: 'applied', reason: 'ok' })).toEqual({
      status: 'pruned-already-acked',
      ack: { inSeq: 10, result: 'refused', reason: 'already-acked' },
    });
    expect(log.lookup({ ...REF, inSeq: 10 })).toEqual({ inSeq: 10, result: 'refused', reason: 'already-acked' });
    // An ended epoch prunes acknowledged entries at once: same answer.
    const endedRef = { ...REF, epoch: 8 };
    log.record({ ...endedRef, inSeq: 1 }, { result: 'applied', reason: 'ok' });
    log.ackThrough(endedRef, 1);
    log.endEpoch(endedRef);
    expect(log.record({ ...endedRef, inSeq: 1 }, { result: 'applied', reason: 'ok' }).status).toBe('pruned-already-acked');
  });

  it('shapes term.in.sync, replayed term.in.ack and term.in.synced records on the wire', () => {
    const log = createTrunkInputDedupLog();
    log.record({ ...REF, inSeq: 4 }, { result: 'applied', reason: 'ok' });
    log.record({ ...REF, inSeq: 5 }, { result: 'refused', reason: 'not-controller' });
    const syncRecord = buildTrunkTermInSync({ ...REF, lastAckedInSeq: 3 }, 11, GATE);
    if (!syncRecord.ok) throw new Error('expected term.in.sync to build');
    okOnWire(syncRecord.record);
    const replay = log.sync(REF, 3);
    const acks = buildTrunkTermAckRecords(replay.acks, { ch: 2, firstS: 12, activationGate: GATE });
    if (!acks.ok) throw new Error('expected ack records to build');
    expect(acks.records).toHaveLength(2);
    for (const record of acks.records) okOnWire(record);
    const synced = buildTrunkTermSynced(
      {
        sid: REF.sid,
        epoch: REF.epoch,
        syncedThroughInSeq: replay.syncedThroughInSeq,
        evicted: replay.evicted,
      },
      14,
      GATE,
    );
    if (!synced.ok) throw new Error('expected term.in.synced to build');
    okOnWire(synced.record);
    // A result outside the applied/refused/uncertain enum is refused.
    expect(
      buildTrunkTermAckRecords([{ inSeq: 1, result: 'maybe' as never, reason: 'ok' }], { ch: 2, firstS: 1, activationGate: GATE })
        .ok,
    ).toBe(false);
  });
});

describe('RM-C terminal re-sync, resume and input window (§7.4 rules 4 and 5, §7.5)', () => {
  it('carries the host-eviction gap and the fresh term.opened re-sync', () => {
    const gap = buildTrunkTermGap(120, 240, 30, GATE);
    if (!gap.ok) throw new Error('expected term.gap to build');
    okOnWire(gap.record);
    expect(gap.record).toMatchObject({ v: 1, t: 'term.gap', ch: 2, s: 30, fromSeq: 120, toSeq: 240 });
    // The host no longer holds bytes after the last sent seq: toSeq must
    // exceed fromSeq.
    expect(buildTrunkTermGap(240, 120, 31, GATE).ok).toBe(false);

    const opened = buildTrunkTermOpened(
      {
        sid: SID,
        generation: 2,
        incarnation: 3,
        status: 'open',
        latestSeq: 300,
        gap: true,
        modePrefix: 'xterm-256color',
        controllerEpoch: 7,
        holderKind: 'none',
        size: { cols: 120, rows: 40 },
      },
      31,
      GATE,
    );
    if (!opened.ok) throw new Error('expected term.opened to build');
    okOnWire(opened.record);
    expect(
      buildTrunkTermOpened(
        {
          sid: SID,
          generation: 2,
          incarnation: 3,
          status: 'open',
          latestSeq: 300,
          gap: true,
          modePrefix: 'xterm-256color',
          controllerEpoch: 7,
          holderKind: 'robot' as never,
          size: { cols: 120, rows: 40 },
        },
        32,
        GATE,
      ).ok,
    ).toBe(false);
  });

  it('shapes resume from the applier state: afterSeq = appliedSeq plus receivedSegBytes', () => {
    const applier = createTrunkTermOutputApplier(null);
    const [seg0] = emit(
      { sid: SID, incarnation: 3, ch: 2, firstS: 1, activationGate: GATE },
      [{ seq: 1, raw: asBytes(SPLIT_TEXT), atMs: 0 }],
    );
    applier.apply(seg0);
    const { appliedSeq, receivedSegBytes } = applier.state();
    const fresh = buildTrunkResume(
      {
        sid: SID,
        nodeId: 'node-0001',
        generation: 2,
        incarnation: 3,
        afterSeq: appliedSeq,
        receivedSegBytes,
        epoch: null,
        lastAckedInSeq: 0,
      },
      40,
      GATE,
    );
    if (!fresh.ok) throw new Error('expected observer resume to build');
    okOnWire(fresh.record);
    expect(fresh.record.afterSeq).toBe(0);
    expect(fresh.record.receivedSegBytes).toBe(TRUNK_TERM_CHUNK_MAX_RAW_BYTES);
    // A null epoch carries no acknowledged input: the pairing is refused.
    expect(
      buildTrunkResume(
        {
          sid: SID,
          nodeId: 'node-0001',
          generation: 2,
          incarnation: 3,
          afterSeq: 0,
          receivedSegBytes: 0,
          epoch: null,
          lastAckedInSeq: 5,
        },
        41,
        GATE,
      ).ok,
    ).toBe(false);
    const withEpoch = buildTrunkResume(
      {
        sid: SID,
        nodeId: 'node-0001',
        generation: 2,
        incarnation: 3,
        afterSeq: 9,
        receivedSegBytes: 0,
        epoch: 7,
        lastAckedInSeq: 5,
      },
      42,
      GATE,
    );
    if (!withEpoch.ok) throw new Error('expected controller resume to build');
    okOnWire(withEpoch.record);
  });

  it('allocates s link-wide from one sequencer across term.in.sync and resume', () => {
    const seq = createTrunkLinkSequencer(1);
    const sync = buildTrunkTermInSync(
      { sid: SID, generation: 2, incarnation: 3, epoch: 7, lastAckedInSeq: 3 },
      seq,
      GATE,
      2,
    );
    if (!sync.ok) throw new Error('expected term.in.sync to build');
    expect(sync.record.s).toBe(0);
    const resume = buildTrunkResume(
      {
        sid: SID, nodeId: 'node-0001', generation: 2, incarnation: 3,
        afterSeq: 9, receivedSegBytes: 0, epoch: 7, lastAckedInSeq: 5,
      },
      seq,
      GATE,
      2,
    );
    if (!resume.ok) throw new Error('expected resume to build');
    expect(resume.record.s).toBe(1);
  });

  it('requires an explicit firstS: multi-record terminal builders never default s to 0', () => {
    // The gate is valid on both calls, so the only TypeError left to fire is
    // the sequencing guard itself — the missing gate cannot mask it.
    const thrown = (build: () => unknown): unknown => {
      try {
        build();
      } catch (error) {
        return error;
      }
      throw new Error('expected the builder to refuse');
    };
    // REVIEW-r5 §3: the guard is enforced by type and by message — an error
    // that merely reads the same would not pass.
    const out = thrown(() => buildTrunkTermOutRecords(
      { sid: SID, incarnation: 3, ch: 2, activationGate: GATE } as never,
      [{ seq: 1, raw: asBytes('x'), atMs: 0 }],
    ));
    expect(out).toBeInstanceOf(TypeError);
    expect((out as Error).message).toMatch(/explicit firstS/);
    const ack = thrown(() => buildTrunkTermAckRecords(
      [{ inSeq: 1, result: 'applied', reason: 'ok' }],
      { ch: 2, activationGate: GATE } as never,
    ));
    expect(ack).toBeInstanceOf(TypeError);
    expect((ack as Error).message).toMatch(/explicit firstS/);
  });

  it('keeps every terminal surface closed until the activation gate opens', () => {
    const gate = createTrunkActivationGate({ now: () => 0 });
    gate.arm();
    const seq = createTrunkLinkSequencer(1);
    const resumeInput = { sid: SID, nodeId: 'node-0001', generation: 2, incarnation: 3, afterSeq: 9, receivedSegBytes: 0, epoch: 7, lastAckedInSeq: 5 };
    const openedInput = {
      sid: SID, generation: 2, incarnation: 3, status: 'open', latestSeq: 300,
      gap: true, modePrefix: 'xterm-256color', controllerEpoch: 7,
      holderKind: 'none' as const, size: { cols: 120, rows: 40 },
    };
    const closed = { ok: false, code: 'sync-state-invalid' } as const;
    // §7.2: one closed-gate contract on every trunk terminal surface — a
    // typed refusal, never a throw, and never a consumed s.
    expect(buildTrunkResume(resumeInput, seq, gate, 2)).toEqual(closed);
    expect(buildTrunkTermInSync({ sid: SID, generation: 2, incarnation: 3, epoch: 7, lastAckedInSeq: 3 }, seq, gate, 2)).toEqual(closed);
    expect(buildTrunkTermAckRecords([{ inSeq: 1, result: 'applied', reason: 'ok' }], { ch: 2, firstS: seq, activationGate: gate })).toEqual(closed);
    expect(buildTrunkTermSynced({ sid: SID, epoch: 7, syncedThroughInSeq: 1, evicted: false }, seq, gate, 2)).toEqual(closed);
    expect(buildTrunkTermGap(1, 5, seq, gate, 2)).toEqual(closed);
    expect(buildTrunkTermOpened(openedInput, seq, gate, 2)).toEqual(closed);
    expect(buildTrunkTermOutRecords(
      { sid: SID, incarnation: 3, ch: 2, firstS: seq, activationGate: gate },
      [{ seq: 1, raw: asBytes('x'), atMs: 0 }],
    )).toEqual(closed);
    expect(seq.peek()).toBe(0);
    expect(gate.activate()).toBe(true);
    const resume = buildTrunkResume(resumeInput, seq, gate, 2);
    if (!resume.ok) throw new Error('expected resume to build');
    expect(resume.record.s).toBe(0);
    const out = buildTrunkTermOutRecords(
      { sid: SID, incarnation: 3, ch: 2, firstS: seq, activationGate: gate },
      [{ seq: 1, raw: asBytes('x'), atMs: 0 }],
    );
    if (!out.ok) throw new Error('expected term.out to emit');
    expect(out.records[0]?.s).toBe(1);
  });

  it('requires the trunk activation gate on every terminal builder', () => {
    // §7.2: the gate is mandatory, never opt-in; an omitted gate is a
    // programming error refused at the door, before any record is shaped.
    const noGate = undefined as never;
    expect(() => buildTrunkResume({} as never, 0, noGate)).toThrow(TypeError);
    expect(() => buildTrunkTermInSync({} as never, 0, noGate)).toThrow(TypeError);
    expect(() => buildTrunkTermAckRecords([], { ch: 2, firstS: 0 } as never)).toThrow(TypeError);
    expect(() => buildTrunkTermSynced({} as never, 0, noGate)).toThrow(TypeError);
    expect(() => buildTrunkTermGap(1, 5, 0, noGate)).toThrow(TypeError);
    expect(() => buildTrunkTermOpened({} as never, 0, noGate)).toThrow(TypeError);
    expect(() => buildTrunkTermOutRecords(
      { sid: SID, incarnation: 3, ch: 2, firstS: 0 } as never,
      [{ seq: 1, raw: asBytes('x'), atMs: 0 }],
    )).toThrow(TypeError);
  });

  it(`bounds the browser in-flight input window to ${TRUNK_TERM_IN_WINDOW_RECORDS} unacknowledged records and 16 KiB raw bytes`, () => {
    expect(isWithinTrunkTermInWindow(TRUNK_TERM_IN_WINDOW_RECORDS, TRUNK_TERM_IN_WINDOW_BYTES)).toBe(true);
    expect(isWithinTrunkTermInWindow(TRUNK_TERM_IN_WINDOW_RECORDS + 1, 0)).toBe(false);
    expect(isWithinTrunkTermInWindow(1, TRUNK_TERM_IN_WINDOW_BYTES + 1)).toBe(false);
  });
});
