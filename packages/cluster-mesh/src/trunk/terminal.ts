// Trunk protocol v1 terminal wire (SPEC_EVOL_REMOTE_FASTLANE.md §7.2, §7.3
// rules 1 and 2, §7.4 rules 3-5, §7.5; WET-2.2): the node-side term.out
// emission — coalescing of consecutive complete chunks into one
// firstSeq/lastSeq record up to 16 384 raw bytes or the 16 ms window, and
// segmentation of a single chunk above 16 384 raw bytes (seg from 0, segLast
// on the final segment, sent alone, raw UTF-8 bytes split so a multi-byte
// character may straddle two segments); the browser-side applier
// (appliedSeq / receivedSegBytes, coalesced records applied whole or
// discarded whole, already-received byte prefixes discarded on
// re-delivery, firstSeq > appliedSeq + 1 asked to fill as a gap); and the
// workstation input deduplication log — term.in.sync replaying term.in.ack
// outcomes in inSeq order from the log without calling the host PTY, the
// fail-closed 512-entry active-epoch unacknowledged cap (log-full), the
// 256-entry recent-acknowledged window with eager pruning, and FIFO
// eviction past 4 ended epochs surfacing term.in.synced evicted. The host
// never renumbers: a seq hole never merges.
import { Buffer } from 'node:buffer';
import type { TrunkAttachmentScope } from './catalogue.js';
import type { TrunkRecordBuild } from './lifecycle.js';
import { validateTrunkRecord } from './records.js';
import { takeTrunkS, type TrunkSequencePort, type TrunkSInput } from './seq.js';
import type { TrunkActivationPredicate } from './state-sync.js';

// §7.3 rule 1 / §7.4 rule 3: a term.out record carries at most 16 384 raw
// UTF-8 bytes; bigger single chunks are segmented at exactly this boundary.
export const TRUNK_TERM_CHUNK_MAX_RAW_BYTES = 16384;
// §7.4 rule 3: consecutive complete chunks coalesce up to 16 ms from the
// first chunk of the run.
export const TRUNK_TERM_COALESCE_WINDOW_MS = 16;
// §7.2 term.in: at most 4 096 raw bytes per input record.
export const TRUNK_TERM_IN_MAX_RAW_BYTES = 4096;
// §7.3 rule 2: fail-closed cap on active-epoch unacknowledged entries.
export const TRUNK_TERM_UNACKED_LOG_CAP = 512;
// §7.3 rule 2: most recent browser-acknowledged entries retained.
export const TRUNK_TERM_ACKED_WINDOW = 256;
// §7.3 rule 2: unacknowledged remnants kept for at most the last 4 ended
// epochs, FIFO evicted.
export const TRUNK_TERM_ENDED_EPOCHS = 4;
// §7.4 rule 5: browser in-flight window over unacknowledged term.in.
export const TRUNK_TERM_IN_WINDOW_RECORDS = 256;
export const TRUNK_TERM_IN_WINDOW_BYTES = 16384;

const TRUNK_TERM_FIRST_CHANNEL = 2;

/** §7.1: terminal channels are dynamically allocated by the requester from ch >= 2. */
export const TRUNK_TERM_DEFAULT_CHANNEL = TRUNK_TERM_FIRST_CHANNEL;

/** §7.1: channels 0 (link) and 1 (catalogue) are fixed; only ch >= 2 names a terminal. */
export const isTrunkTerminalChannelNumber = (value: number): boolean =>
  Number.isInteger(value) && value >= TRUNK_TERM_FIRST_CHANNEL;

const buildRecord = (record: Record<string, unknown>): TrunkRecordBuild => {
  const check = validateTrunkRecord(record);
  return check.ok ? { ok: true, record } : { ok: false, code: check.code };
};

// §7.2: the activation gate is mandatory on every trunk terminal surface —
// an omitted gate is a programming error refused at the door, never a
// silently open link.
const requireGate = (activationGate: TrunkActivationPredicate): TrunkActivationPredicate => {
  if (!activationGate) {
    throw new TypeError('trunk terminal surface requires the trunk activation gate (§7.2)');
  }
  return activationGate;
};

// §7.2: one closed-gate contract for every terminal builder.
const CLOSED: { ok: false; code: 'sync-state-invalid' } = { ok: false, code: 'sync-state-invalid' };

/** A host output chunk: the host's own seq and its raw UTF-8 bytes. */
export interface TrunkTermChunk {
  readonly seq: number;
  readonly raw: Uint8Array;
  readonly atMs: number;
}

export interface TrunkTermEmitContext {
  readonly sid: string;
  readonly incarnation: number;
  readonly ch?: number;
  /** First link-wide `s` of the emission (§7.1): explicit, never defaulted. */
  readonly firstS: TrunkSInput;
  /** §7.2: mandatory — emission stays closed until the gate opens at state.active. */
  readonly activationGate: TrunkActivationPredicate;
}

export type TrunkTermOutBatch =
  | { ok: true; records: Record<string, unknown>[] }
  | { ok: false; code: 'sync-state-invalid' };

/**
 * Node-side emission (§7.4 rule 3, §7.3 rule 1): coalesces consecutive
 * complete chunks into one firstSeq/lastSeq record up to 16 384 raw bytes
 * or 16 ms — never across a seq hole — and sends a chunk above 16 384 raw
 * bytes alone as segments (seg from 0, segLast on the final segment). The
 * payload is base64 of raw UTF-8 bytes; segmentation splits bytes, so a
 * multi-byte character may straddle two segments. Records are valid by
 * construction; zero-byte chunks never reach the wire (the closed schema
 * refuses an empty payload).
 */
export function buildTrunkTermOutRecords(
  context: TrunkTermEmitContext,
  chunks: readonly TrunkTermChunk[],
): TrunkTermOutBatch {
  const records: Record<string, unknown>[] = [];
  const ch = context.ch ?? TRUNK_TERM_DEFAULT_CHANNEL;
  if (ch < 2) throw new RangeError('term.out requires a terminal channel ch >= 2 (§7.1)');
  if (context.firstS === undefined) {
    throw new TypeError('term.out emission requires an explicit firstS (§7.1)');
  }
  // §7.2: term.out is a terminal-channel record, so it stays closed until
  // state.active — a typed refusal, never a throw, and no consumed s.
  if (!requireGate(context.activationGate).assertOpen().ok) return CLOSED;
  const sequencer: TrunkSequencePort | null =
    typeof context.firstS === 'object' ? context.firstS : null;
  let s = sequencer ? 0 : takeTrunkS(context.firstS);
  const emit = (parts: {
    firstSeq: number;
    lastSeq: number;
    seg: number;
    segLast: boolean;
    raw: Uint8Array;
  }): void => {
    const record = {
      v: 1,
      t: 'term.out',
      ch,
      s: sequencer ? sequencer.next() : s,
      sid: context.sid,
      incarnation: context.incarnation,
      firstSeq: parts.firstSeq,
      lastSeq: parts.lastSeq,
      seg: parts.seg,
      segLast: parts.segLast,
      dataB64: Buffer.from(parts.raw).toString('base64'),
    };
    const check = validateTrunkRecord(record);
    if (!check.ok) throw new TypeError(`term.out emission refused: ${check.code}`);
    records.push(record);
    s += 1;
  };
  let run: {
    firstSeq: number;
    lastSeq: number;
    parts: Uint8Array[];
    bytes: number;
    firstAtMs: number;
  } | null = null;
  const flushRun = (): void => {
    if (run === null) return;
    emit({
      firstSeq: run.firstSeq,
      lastSeq: run.lastSeq,
      seg: 0,
      segLast: true,
      raw: Buffer.concat(run.parts),
    });
    run = null;
  };
  for (const chunk of chunks) {
    if (chunk.raw.length === 0) continue;
    if (chunk.raw.length > TRUNK_TERM_CHUNK_MAX_RAW_BYTES) {
      flushRun();
      for (let seg = 0, offset = 0; offset < chunk.raw.length; seg += 1) {
        const end = Math.min(offset + TRUNK_TERM_CHUNK_MAX_RAW_BYTES, chunk.raw.length);
        emit({
          firstSeq: chunk.seq,
          lastSeq: chunk.seq,
          seg,
          segLast: end >= chunk.raw.length,
          raw: chunk.raw.subarray(offset, end),
        });
        offset = end;
      }
      continue;
    }
    const mergeable =
      run !== null &&
      run.lastSeq + 1 === chunk.seq &&
      run.bytes + chunk.raw.length <= TRUNK_TERM_CHUNK_MAX_RAW_BYTES &&
      chunk.atMs - run.firstAtMs <= TRUNK_TERM_COALESCE_WINDOW_MS;
    if (!mergeable) flushRun();
    if (run === null) {
      run = {
        firstSeq: chunk.seq,
        lastSeq: chunk.seq,
        parts: [chunk.raw],
        bytes: chunk.raw.length,
        firstAtMs: chunk.atMs,
      };
    } else {
      run.parts.push(chunk.raw);
      run.bytes += chunk.raw.length;
      run.lastSeq = chunk.seq;
    }
  }
  flushRun();
  return { ok: true, records };
}

export interface TrunkTermOutputState {
  readonly appliedSeq: number;
  readonly receivedSegBytes: number;
}

export interface TrunkTermApplyOutcome extends TrunkTermOutputState {
  readonly decoded: string;
  readonly dropped: boolean;
  readonly gap: { readonly fromSeq: number; readonly toSeq: number } | null;
}

/**
 * Browser-side applier (§7.3 rule 1): a coalesced record is atomic —
 * applied whole (advancing appliedSeq straight to lastSeq) or discarded
 * whole; the only in-progress buffer is the segmented single chunk at
 * appliedSeq + 1, whose bytes accumulate in seg order and decode only when
 * segLast reassembles the complete chunk. Re-delivery discards the
 * already-received byte prefix of length receivedSegBytes; a record fully
 * at or below appliedSeq is dropped; firstSeq > appliedSeq + 1 is a gap
 * asked to fill without state change.
 */
export function createTrunkTermOutputApplier(afterSeq: number | null = null): {
  apply(record: unknown): TrunkTermApplyOutcome;
  state(): TrunkTermOutputState;
} {
  let appliedSeq = afterSeq ?? 0;
  let receivedSegBytes = 0;
  const segmentBytes: Uint8Array[] = [];
  const state = (): TrunkTermOutputState => ({ appliedSeq, receivedSegBytes });
  const outcome = (
    decoded: string,
    dropped = false,
    gap: { fromSeq: number; toSeq: number } | null = null,
  ): TrunkTermApplyOutcome => ({ appliedSeq, receivedSegBytes, decoded, dropped, gap });
  const gapTo = (firstSeq: number): TrunkTermApplyOutcome =>
    outcome('', false, { fromSeq: appliedSeq + 1, toSeq: Math.max(firstSeq - 1, appliedSeq + 1) });

  return {
    state,
    apply(record: unknown): TrunkTermApplyOutcome {
      if (typeof record !== 'object' || record === null) return outcome('', true);
      const { firstSeq, lastSeq, seg, segLast, dataB64 } = record as Record<string, unknown>;
      if (
        typeof firstSeq !== 'number' ||
        typeof lastSeq !== 'number' ||
        typeof seg !== 'number' ||
        typeof segLast !== 'boolean' ||
        typeof dataB64 !== 'string'
      ) {
        return outcome('', true);
      }
      if (lastSeq <= appliedSeq) return outcome('', true);
      // Partial overlap (firstSeq <= appliedSeq < lastSeq) is a protocol
      // violation: the record is discarded whole, never applied in part and
      // never answered with a backwards gap (§7.3 rule 1).
      if (firstSeq <= appliedSeq) return outcome('', true);
      if (firstSeq !== appliedSeq + 1) return gapTo(firstSeq);
      const payload = Buffer.from(dataB64, 'base64');
      if (firstSeq === lastSeq) {
        // Segmented single chunk at appliedSeq + 1: seg 0 with segLast true
        // is a lone complete chunk and reassembles identically.
        const start = seg * TRUNK_TERM_CHUNK_MAX_RAW_BYTES;
        if (start + payload.length <= receivedSegBytes) return outcome('', true);
        if (start > receivedSegBytes) return gapTo(firstSeq);
        const overlap = receivedSegBytes - start;
        const fresh = overlap > 0 ? payload.subarray(overlap) : payload;
        segmentBytes.push(fresh);
        receivedSegBytes += fresh.length;
        if (!segLast) return outcome('');
        const decoded = Buffer.concat(segmentBytes).toString('utf8');
        segmentBytes.length = 0;
        appliedSeq = lastSeq;
        receivedSegBytes = 0;
        return outcome(decoded);
      }
      // A multi-seq run never interleaves with an in-progress segment.
      if (receivedSegBytes > 0) return gapTo(firstSeq);
      appliedSeq = lastSeq;
      return outcome(payload.toString('utf8'));
    },
  };
}

export type TrunkTermInputResult = 'applied' | 'refused' | 'uncertain';

export interface TrunkTermInputAck {
  readonly inSeq: number;
  readonly result: TrunkTermInputResult;
  readonly reason: string;
}

export interface TrunkTermEpochRef {
  readonly sid: string;
  readonly generation: number;
  readonly incarnation: number;
  readonly epoch: number;
}

export interface TrunkTermSyncReplay {
  readonly acks: readonly TrunkTermInputAck[];
  readonly syncedThroughInSeq: number;
  readonly evicted: boolean;
}

interface EpochLog {
  maxAckedInSeq: number;
  readonly unacked: Map<number, TrunkTermInputAck>;
  readonly ackedWindow: Map<number, TrunkTermInputAck>;
  ended: boolean;
}

/**
 * Workstation input deduplication log (§7.3 rule 2): every term.in outcome
 * is keyed (sid, generation, incarnation, epoch, inSeq) → applied | refused
 * | uncertain. Acknowledged entries survive only inside the most recent
 * 256-entry window of the live epoch; ended epochs keep unacknowledged
 * remnants for at most the last 4 ended epochs, FIFO evicted past that —
 * `sync` then reports evicted with no replay. `sync` reads the log only:
 * the host PTY is never called, and it never resends an `uncertain`
 * outcome.
 */
export type TrunkDedupRecordResult =
  | { status: 'recorded'; ack: TrunkTermInputAck }
  | { status: 'duplicate'; ack: TrunkTermInputAck }
  | { status: 'pruned-already-acked'; ack: TrunkTermInputAck }
  | { status: 'log-full' };

const alreadyAcked = (inSeq: number): TrunkTermInputAck => ({
  inSeq,
  result: 'refused',
  reason: 'already-acked',
});

export function createTrunkInputDedupLog(): {
  record(
    entry: TrunkTermEpochRef & { inSeq: number },
    outcome: { result: TrunkTermInputResult; reason: string },
  ): TrunkDedupRecordResult;
  lookup(entry: TrunkTermEpochRef & { inSeq: number }): TrunkTermInputAck | undefined;
  ackThrough(ref: TrunkTermEpochRef, maxAckedInSeq: number): void;
  endEpoch(ref: TrunkTermEpochRef): void;
  sync(ref: TrunkTermEpochRef, lastAckedInSeq: number): TrunkTermSyncReplay;
} {
  const logs = new Map<string, EpochLog>();
  const evictedEpochs = new Set<string>();
  const endedOrder: string[] = [];

  const keyOf = (ref: TrunkTermEpochRef): string =>
    `${ref.sid}|${ref.generation}|${ref.incarnation}|${ref.epoch}`;
  const logOf = (ref: TrunkTermEpochRef): EpochLog | undefined => logs.get(keyOf(ref));
  const ensureLog = (ref: TrunkTermEpochRef): EpochLog => {
    const key = keyOf(ref);
    let log = logs.get(key);
    if (log === undefined) {
      log = { maxAckedInSeq: 0, unacked: new Map(), ackedWindow: new Map(), ended: false };
      logs.set(key, log);
    }
    return log;
  };
  const pruneWindow = (log: EpochLog): void => {
    const floor = log.maxAckedInSeq - TRUNK_TERM_ACKED_WINDOW + 1;
    for (const inSeq of log.ackedWindow.keys()) {
      if (inSeq < floor) log.ackedWindow.delete(inSeq);
    }
  };
  const ackThroughLog = (log: EpochLog, maxAckedInSeq: number): void => {
    if (maxAckedInSeq <= log.maxAckedInSeq) return;
    log.maxAckedInSeq = maxAckedInSeq;
    for (const [inSeq, ack] of log.unacked) {
      if (inSeq <= maxAckedInSeq) {
        log.unacked.delete(inSeq);
        // Ended epochs prune all browser-acknowledged entries immediately.
        if (!log.ended) log.ackedWindow.set(inSeq, ack);
      }
    }
    pruneWindow(log);
  };

  const findAck = (log: EpochLog, inSeq: number): TrunkTermInputAck | undefined =>
    log.unacked.get(inSeq) ?? log.ackedWindow.get(inSeq);

  return {
    record(entry, outcome) {
      const log = ensureLog(entry);
      // A repeated inSeq is answered from the log with its stored outcome,
      // without writing again and without overwriting (§7.3 rule 2).
      const existing = findAck(log, entry.inSeq);
      if (existing) return { status: 'duplicate', ack: existing };
      if (entry.inSeq <= log.maxAckedInSeq) {
        // Browser-acknowledged and outside the retained window (pruned past
        // maxAckedInSeq - 256, or pruned at once in an ended epoch): answered
        // refused:already-acked, never silently recorded as new.
        if (log.ended || entry.inSeq <= log.maxAckedInSeq - TRUNK_TERM_ACKED_WINDOW) {
          return { status: 'pruned-already-acked', ack: alreadyAcked(entry.inSeq) };
        }
        const ack = { ...outcome, inSeq: entry.inSeq };
        log.ackedWindow.set(entry.inSeq, ack);
        return { status: 'recorded', ack };
      }
      if (log.unacked.size >= TRUNK_TERM_UNACKED_LOG_CAP) return { status: 'log-full' };
      const ack = { ...outcome, inSeq: entry.inSeq };
      log.unacked.set(entry.inSeq, ack);
      return { status: 'recorded', ack };
    },

    lookup(entry) {
      const log = logOf(entry);
      if (log === undefined) return undefined;
      const existing = findAck(log, entry.inSeq);
      if (existing) return existing;
      if (
        entry.inSeq <= log.maxAckedInSeq
        && (log.ended || entry.inSeq <= log.maxAckedInSeq - TRUNK_TERM_ACKED_WINDOW)
      ) {
        return alreadyAcked(entry.inSeq);
      }
      return undefined;
    },

    ackThrough(ref, maxAckedInSeq) {
      const log = logOf(ref);
      if (log !== undefined) ackThroughLog(log, maxAckedInSeq);
    },

    endEpoch(ref) {
      const log = ensureLog(ref);
      log.ended = true;
      log.ackedWindow.clear();
      const key = keyOf(ref);
      if (!endedOrder.includes(key)) endedOrder.push(key);
      while (endedOrder.length > TRUNK_TERM_ENDED_EPOCHS) {
        const oldest = endedOrder.shift() as string;
        logs.delete(oldest);
        evictedEpochs.add(oldest);
      }
    },

    sync(ref, lastAckedInSeq) {
      const log = logOf(ref);
      if (log === undefined) {
        // Never known, or FIFO-evicted past the 4-ended-epoch cap.
        return { acks: [], syncedThroughInSeq: lastAckedInSeq, evicted: evictedEpochs.has(keyOf(ref)) };
      }
      ackThroughLog(log, lastAckedInSeq);
      const replay = new Map<number, TrunkTermInputAck>();
      for (const [inSeq, ack] of log.ackedWindow) {
        if (inSeq > lastAckedInSeq) replay.set(inSeq, ack);
      }
      for (const [inSeq, ack] of log.unacked) {
        if (inSeq > lastAckedInSeq) replay.set(inSeq, ack);
      }
      const acks = [...replay.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([, ack]) => ack);
      const syncedThroughInSeq = acks.length > 0 ? acks[acks.length - 1] as TrunkTermInputAck : undefined;
      return {
        acks,
        syncedThroughInSeq: syncedThroughInSeq === undefined ? lastAckedInSeq : syncedThroughInSeq.inSeq,
        evicted: false,
      };
    },
  };
}

export interface TrunkTermInSyncInput {
  readonly sid: string;
  readonly generation: number;
  readonly incarnation: number;
  readonly epoch: number;
  readonly lastAckedInSeq: number;
}

export function buildTrunkTermInSync(
  input: TrunkTermInSyncInput,
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  return buildRecord({
    v: 1,
    t: 'term.in.sync',
    ch,
    s: takeTrunkS(s),
    sid: input.sid,
    generation: input.generation,
    incarnation: input.incarnation,
    epoch: input.epoch,
    lastAckedInSeq: input.lastAckedInSeq,
  });
}

export type TrunkTermAckBatch =
  | { ok: true; records: Record<string, unknown>[] }
  | { ok: false; code: string };

export function buildTrunkTermAckRecords(
  acks: readonly TrunkTermInputAck[],
  envelope: { ch?: number; firstS: TrunkSInput; activationGate: TrunkActivationPredicate },
): TrunkTermAckBatch {
  if (envelope?.firstS === undefined) {
    throw new TypeError('term.in.ack records require an explicit firstS (§7.1)');
  }
  if (!requireGate(envelope.activationGate).assertOpen().ok) return CLOSED;
  const records: Record<string, unknown>[] = [];
  const sequencer: TrunkSequencePort | null =
    typeof envelope.firstS === 'object' ? envelope.firstS : null;
  let s = sequencer ? 0 : takeTrunkS(envelope.firstS);
  for (const ack of acks) {
    const built = buildRecord({ v: 1, t: 'term.in.ack', ch: envelope.ch ?? TRUNK_TERM_DEFAULT_CHANNEL, s: sequencer ? sequencer.next() : s, ...ack });
    if (!built.ok) return { ok: false, code: built.code };
    records.push(built.record);
    s += 1;
  }
  return { ok: true, records };
}

export function buildTrunkTermSynced(
  input: {
    readonly sid: string;
    readonly epoch: number;
    readonly syncedThroughInSeq: number;
    readonly evicted: boolean;
  },
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  return buildRecord({ v: 1, t: 'term.in.synced', ch, s: takeTrunkS(s), ...input });
}

export function buildTrunkTermGap(
  fromSeq: number,
  toSeq: number,
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  // §7.4 rule 4: bytes the host no longer holds after the last sent seq;
  // the closed schema refuses toSeq <= fromSeq.
  return buildRecord({ v: 1, t: 'term.gap', ch, s: takeTrunkS(s), fromSeq, toSeq });
}

export function buildTrunkTermOpened(
  input: {
    readonly sid: string;
    readonly generation: number;
    readonly incarnation: number;
    readonly status: string;
    readonly latestSeq: number;
    readonly gap: boolean;
    readonly modePrefix: string;
    readonly controllerEpoch: number;
    readonly holderKind: 'human' | 'automation' | 'remote' | 'none';
    readonly size: { readonly cols: number; readonly rows: number };
  },
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  return buildRecord({ v: 1, t: 'term.opened', ch, s: takeTrunkS(s), ...input });
}

export function buildTrunkResume(
  input: {
    readonly sid: string;
    readonly nodeId: string;
    readonly generation: number;
    readonly incarnation: number;
    readonly afterSeq: number | null;
    readonly receivedSegBytes: number;
    readonly epoch: number | null;
    readonly lastAckedInSeq: number;
  },
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  // §7.5: resume names afterSeq = appliedSeq (the last fully applied
  // sequence), plus receivedSegBytes for an in-progress segmented chunk.
  return buildRecord({ v: 1, t: 'resume', ch, s: takeTrunkS(s), ...input });
}

export interface TrunkTermOpenInput {
  readonly sid: string;
  readonly mode: 'observe' | 'control';
  readonly afterSeq: number | null;
  readonly receivedSegBytes: number;
  readonly cols: number;
  readonly rows: number;
  /** Browser→app only; on the already bound trunk the node is implied. */
  readonly nodeId?: string;
}

/**
 * §7.5 app→node reopen: the trunk re-opens each channel still wanted by a
 * browser with the prescribed `term.open { afterSeq, receivedSegBytes }` —
 * never with `resume`, which §7.2 reserves for the browser→app hop.
 */
export function buildTrunkTermOpen(
  input: TrunkTermOpenInput,
  s: TrunkSInput,
  activationGate: TrunkActivationPredicate,
  ch = TRUNK_TERM_DEFAULT_CHANNEL,
): TrunkRecordBuild {
  if (!requireGate(activationGate).assertOpen().ok) return CLOSED;
  const record: Record<string, unknown> = {
    v: 1,
    t: 'term.open',
    ch,
    s: takeTrunkS(s),
    sid: input.sid,
    mode: input.mode,
    afterSeq: input.afterSeq,
    receivedSegBytes: input.receivedSegBytes,
    cols: input.cols,
    rows: input.rows,
  };
  if (input.nodeId !== undefined) record.nodeId = input.nodeId;
  return buildRecord(record);
}

/** §7.4 rule 5: the browser never holds more than 256 unacknowledged term.in records and 16 KiB raw bytes in flight. */
export function isWithinTrunkTermInWindow(
  unacknowledgedRecords: number,
  unacknowledgedRawBytes: number,
): boolean {
  return (
    unacknowledgedRecords <= TRUNK_TERM_IN_WINDOW_RECORDS &&
    unacknowledgedRawBytes <= TRUNK_TERM_IN_WINDOW_BYTES
  );
}

// §4.1: one authoritative channel table per hop generation, with the channel
// states UNALLOCATED → PENDING → OPEN → CLOSED. The table is a bounded data
// structure: the authenticated attachment, the activation predicate and the
// connection generation belong to the link owner, which is the only surface
// that allocates (bindTerminal) and confirms (term.opened) a channel here.
export type TrunkTerminalChannelState = 'UNALLOCATED' | 'PENDING' | 'OPEN' | 'CLOSED';

/** §4.1: one binding, keyed by channel identity — never by a `sid` alone. */
export interface TrunkTerminalChannel {
  readonly sid: string;
  readonly nodeId: string;
  readonly ch: number;
  readonly mode: 'open' | 'resume';
  readonly afterSeq: number;
  readonly receivedSegBytes: number;
  readonly state: 'PENDING' | 'OPEN';
  /** §7.5: the connection generation that owns this binding. */
  readonly generation: number;
  /** §4.1: the host identity is a binding field of its own, not the channel identity. */
  readonly hostGeneration: number | null;
  readonly incarnation: number | null;
}

/** §4.1: the requester-side allocation of one terminal channel. */
export interface TrunkTerminalAllocation {
  readonly sid: string;
  readonly nodeId: string;
  readonly ch: number;
  readonly mode: 'open' | 'resume';
  readonly afterSeq: number;
  readonly receivedSegBytes: number;
}

export type TrunkTerminalConfirmation =
  | { ok: true; binding: TrunkTerminalChannel }
  | { ok: false; reason: 'unallocated' | 'identity' | 'host' };

/**
 * §4.1: the channel table of one link generation. A session keeps exactly one
 * binding per generation and no two live or pending bindings occupy one
 * channel (I12). There is no gate, no generation source and no reset here: the
 * owner installs a fresh table per generation, so a binding of a replaced
 * generation is gone rather than reusable (I13).
 */
export interface TrunkTerminalTable {
  readonly generation: number;
  allocate(
    allocation: TrunkTerminalAllocation,
  ): { ok: true; binding: TrunkTerminalChannel } | { ok: false };
  confirm(input: {
    readonly ch: number;
    readonly sid: string;
    readonly nodeId: string;
    readonly hostGeneration: number;
    readonly incarnation: number;
  }): TrunkTerminalConfirmation;
  binding(ch: number): TrunkTerminalChannel | null;
  bindingForSid(sid: string): TrunkTerminalChannel | null;
  bindings(): readonly TrunkTerminalChannel[];
}

export function createTrunkTerminalTable(generation: number): TrunkTerminalTable {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new RangeError('trunk terminal table requires a link generation (§7.5)');
  }
  const channels = new Map<number, TrunkTerminalChannel>();
  const copy = (binding: TrunkTerminalChannel): TrunkTerminalChannel => Object.freeze({ ...binding });

  return {
    generation,
    allocate(allocation) {
      const existing = channels.get(allocation.ch);
      if (
        existing !== undefined
        && (existing.sid !== allocation.sid || existing.nodeId !== allocation.nodeId)
      ) {
        return { ok: false };
      }
      // §7.2: term.opened confirms an existing pending allocation, so a
      // re-allocation continues that binding (and its state).
      const binding: TrunkTerminalChannel = {
        sid: allocation.sid,
        nodeId: allocation.nodeId,
        ch: allocation.ch,
        mode: allocation.mode,
        afterSeq: allocation.afterSeq,
        receivedSegBytes: allocation.receivedSegBytes,
        state: existing?.state ?? 'PENDING',
        generation,
        hostGeneration: existing?.hostGeneration ?? null,
        incarnation: existing?.incarnation ?? null,
      };
      channels.set(allocation.ch, binding);
      return { ok: true, binding: copy(binding) };
    },
    confirm(input) {
      const existing = channels.get(input.ch);
      if (existing === undefined) return { ok: false, reason: 'unallocated' };
      if (existing.sid !== input.sid || existing.nodeId !== input.nodeId) {
        return { ok: false, reason: 'identity' };
      }
      // §7.5: a host restart changes the incarnation, so a confirmed binding
      // never accepts another host identity.
      if (
        existing.state === 'OPEN'
        && (existing.hostGeneration !== input.hostGeneration
          || existing.incarnation !== input.incarnation)
      ) {
        return { ok: false, reason: 'host' };
      }
      const binding: TrunkTerminalChannel = {
        ...existing,
        state: 'OPEN',
        hostGeneration: input.hostGeneration,
        incarnation: input.incarnation,
      };
      channels.set(input.ch, binding);
      return { ok: true, binding: copy(binding) };
    },
    binding(ch) {
      const existing = channels.get(ch);
      return existing === undefined ? null : copy(existing);
    },
    bindingForSid(sid) {
      for (const binding of channels.values()) {
        if (binding.sid === sid) return copy(binding);
      }
      return null;
    },
    bindings: () => [...channels.values()].map(copy),
  };
}

// §7.2 / M7: term.opened and resume are attachment-authorized acts. The
// registry binds every terminal channel to the authenticated attachment
// (meshId, tenantId, enrolmentRef) and to exactly one node — the same
// binding catalogue slices and credit lanes use — so a same-sid collision
// across tenants shares no channel state, and a foreign scope or node never
// acquires a channel at all.
export interface TrunkTerminalChannel {
  readonly sid: string;
  readonly nodeId: string;
  readonly ch: number;
  readonly mode: 'open' | 'resume';
  readonly afterSeq: number;
  readonly receivedSegBytes: number;
}

export interface TrunkTerminalChannelsOptions {
  /** The link's authenticated attachment (§7.2); terminal channels exist only inside it. */
  readonly attachment: TrunkAttachmentScope;
  /** Mandatory activation gate: a closed gate opens no terminal (§7.2). */
  readonly activationGate: TrunkActivationPredicate;
  /** §7.2: the authenticated node set of the attachment; a requested node outside it holds no channel. */
  readonly authorizedNodes: readonly string[];
  /**
   * §7.5: the link generation this registry belongs to. A transition that
   * moves it invalidates every binding, so no channel outlives the
   * generation that authorized it.
   */
  readonly linkGeneration?: () => number;
}

export interface TrunkTerminalOpenRequest {
  readonly attachment: TrunkAttachmentScope;
  readonly sid: string;
  readonly nodeId?: string;
  readonly ch?: number;
}

/** §7.5: resume names afterSeq = the last applied sequence plus the raw bytes of an in-progress segment. */
export interface TrunkTerminalResumeRequest extends TrunkTerminalOpenRequest {
  readonly afterSeq: number;
  readonly receivedSegBytes: number;
}

export type TrunkTerminalChannelRefusal =
  | { ok: false; code: 'sync-state-invalid' }
  | { ok: false; code: 'terminal-cross-attachment' }
  | { ok: false; code: 'terminal-node-mismatch' }
  | { ok: false; code: 'terminal-channel-invalid' }
  | { ok: false; code: 'terminal-channel-mismatch' }
  | { ok: false; code: 'terminal-unauthorized' };

export type TrunkTerminalChannelBind =
  | { ok: true; key: string; channel: TrunkTerminalChannel }
  | TrunkTerminalChannelRefusal;

export interface TrunkTerminalChannels {
  open(request: TrunkTerminalOpenRequest): TrunkTerminalChannelBind;
  resume(request: TrunkTerminalResumeRequest): TrunkTerminalChannelBind;
  channel(sid: string): TrunkTerminalChannel | null;
  channelsFor(scope: TrunkAttachmentScope, sid: string): TrunkTerminalChannel | null;
  reset(): void;
}

const isChannelNumber = (value: number): boolean => Number.isInteger(value) && value >= 2;

export function createTrunkTerminalChannels(options: TrunkTerminalChannelsOptions): TrunkTerminalChannels {
  if (!options?.attachment) {
    throw new TypeError('trunk terminal channels require the authenticated attachment (§7.2)');
  }
  const gate = requireGate(options.activationGate);
  const bound = options.attachment;
  const nodes = options.authorizedNodes;
  if (!Array.isArray(nodes) || nodes.length === 0 || nodes.some((nodeId) => typeof nodeId !== 'string' || nodeId.length === 0)) {
    throw new TypeError('trunk terminal channels require the authenticated node set of the attachment (§7.2)');
  }
  const authorized = new Set(nodes);
  const currentGeneration = options.linkGeneration ?? (() => 1);
  let registryGeneration = currentGeneration();
  const channels = new Map<string, TrunkTerminalChannel>();
  // §7.2/§7.4 rule 2: term.gap names `ch` and no `sid`, and credit is
  // accounted per allocated ch — one channel maps to exactly one terminal.
  const byChannel = new Map<number, string>();

  const clear = (): void => {
    channels.clear();
    byChannel.clear();
  };
  // §7.5: a binding belongs to one link generation. Once the link moves on,
  // every binding of the previous generation is gone — including when the
  // gate has already reopened, with no refused bind in between.
  const syncGeneration = (): void => {
    const generation = currentGeneration();
    if (generation === registryGeneration) return;
    registryGeneration = generation;
    clear();
  };
  // §7.2: lookups are operational entries too — a closed gate exposes no
  // terminal state at all.
  const active = (): boolean => {
    syncGeneration();
    return gate.assertOpen().ok;
  };

  // The attachment tuple plus sid, never sid alone: two tenants may hold the
  // same session id without ever sharing a channel.
  const channelKey = (scope: TrunkAttachmentScope, sid: string): string =>
    [scope.meshId, scope.tenantId, scope.enrolmentRef, sid].join('\u0000');

  const sameScope = (scope: TrunkAttachmentScope): boolean =>
    scope.meshId === bound.meshId &&
    scope.tenantId === bound.tenantId &&
    scope.enrolmentRef === bound.enrolmentRef;

  const bind = (mode: 'open' | 'resume', request: TrunkTerminalOpenRequest): TrunkTerminalChannelBind => {
    // A closed gate opens nothing and, fail-closed, keeps nothing: channels
    // never outlive the activation that authorized them.
    if (!active()) {
      clear();
      return CLOSED;
    }
    if (!request?.attachment || !sameScope(request.attachment)) {
      return { ok: false, code: 'terminal-cross-attachment' };
    }
    // §7.2: authorization resolves from the attachment's authenticated node
    // set, never from the requested id alone.
    const nodeId = request.nodeId ?? (nodes.length === 1 ? nodes[0] : undefined);
    if (nodeId === undefined) return { ok: false, code: 'terminal-channel-invalid' };
    if (!authorized.has(nodeId)) return { ok: false, code: 'terminal-node-mismatch' };
    if (typeof request.sid !== 'string' || request.sid.length === 0) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    const ch = request.ch ?? TRUNK_TERM_DEFAULT_CHANNEL;
    if (!isChannelNumber(ch)) return { ok: false, code: 'terminal-channel-invalid' };
    const afterSeq = mode === 'resume' ? (request as TrunkTerminalResumeRequest).afterSeq : 0;
    const receivedSegBytes = mode === 'resume' ? (request as TrunkTerminalResumeRequest).receivedSegBytes : 0;
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    if (!Number.isInteger(receivedSegBytes) || receivedSegBytes < 0 || receivedSegBytes > TRUNK_TERM_CHUNK_MAX_RAW_BYTES) {
      return { ok: false, code: 'terminal-channel-invalid' };
    }
    const key = channelKey(bound, request.sid);
    const existing = channels.get(key);
    if (existing && (existing.nodeId !== nodeId || existing.ch !== ch)) {
      return { ok: false, code: 'terminal-channel-mismatch' };
    }
    // A second session never acquires a channel another session holds.
    const holder = byChannel.get(ch);
    if (holder !== undefined && holder !== key) {
      return { ok: false, code: 'terminal-channel-mismatch' };
    }
    const channel: TrunkTerminalChannel = {
      sid: request.sid,
      nodeId,
      ch,
      mode,
      afterSeq,
      receivedSegBytes,
    };
    channels.set(key, channel);
    byChannel.set(ch, key);
    return { ok: true, key, channel };
  };

  return {
    open: (request: TrunkTerminalOpenRequest) => bind('open', request),
    resume: (request: TrunkTerminalResumeRequest) => bind('resume', request),
    channel: (sid: string) => {
      if (!active()) return null;
      return channels.get(channelKey(bound, sid)) ?? null;
    },
    channelsFor(scope: TrunkAttachmentScope, sid: string): TrunkTerminalChannel | null {
      if (!active() || !sameScope(scope)) return null;
      return channels.get(channelKey(scope, sid)) ?? null;
    },
    reset(): void {
      clear();
      // The activation gate and the generation belong to the link, not to
      // this registry: link teardown resets them, never channel bookkeeping.
    },
  };
}
