// WET-2.2 trunk v1 — explicit channel allocation (§7.1), per-hop sequence
// validation (§7.1, §7.3) and the two-domain credit ledger (§7.4 rule 2).
//
// Channel 0 (the link) and channel 1 (the catalogue) are fixed and
// pre-allocated at handshake; terminal channels (`ch >= 2`) are allocated by
// the requester in `term.open` and echoed in `term.opened`. The credit
// evaluator itself is reused from the session relay baseline
// (`src/remote/credit-baseline.ts`) — this module only fixes the two sequence
// and byte domains on top of it.
import {
  evaluateRemoteCreditGrant,
  REMOTE_CATALOGUE_RECORD_MAX_BYTES,
  REMOTE_CREDIT_MAX_BYTES,
  REMOTE_CREDIT_MAX_RECORDS,
  REMOTE_TERMINAL_CHUNK_MAX_RAW_BYTES,
  type RemoteCreditGrant,
} from '../remote/credit-baseline.js';

export const TRUNK_LINK_CHANNEL = 0 as const;
export const TRUNK_CATALOGUE_CHANNEL = 1 as const;
export const TRUNK_FIRST_TERMINAL_CHANNEL = 2 as const;
export const TRUNK_CREDIT_MAX_RECORDS = REMOTE_CREDIT_MAX_RECORDS;
export const TRUNK_CREDIT_MAX_BYTES = REMOTE_CREDIT_MAX_BYTES;

export type TrunkChannelClass = 'link' | 'catalogue' | 'terminal';

export type TrunkCreditDomain = 'catSeq+encoded-jcs-bytes' | 'ordinal+raw-utf8-bytes';

export type TrunkChannelError =
  | 'invalid-channel'
  | 'channel-not-allocated'
  | 'channel-already-allocated'
  | 'link-sequence-mismatch'
  | 'record-channel-mismatch'
  | 'credit_exhausted'
  | 'record_oversize'
  | 'invalid_record_id'
  | 'link-generation-mismatch';

export function trunkChannelClass(ch: number): TrunkChannelClass {
  if (ch === TRUNK_LINK_CHANNEL) return 'link';
  if (ch === TRUNK_CATALOGUE_CHANNEL) return 'catalogue';
  if (Number.isInteger(ch) && ch >= TRUNK_FIRST_TERMINAL_CHANNEL) return 'terminal';
  throw new RangeError(`trunk channel ${ch} is not allocatable (ch 0 and ch 1 are fixed, terminal channels are >= 2)`);
}

export function trunkCreditDomain(ch: number): TrunkCreditDomain {
  return trunkChannelClass(ch) === 'catalogue' ? 'catSeq+encoded-jcs-bytes' : 'ordinal+raw-utf8-bytes';
}

// ---------------------------------------------------------------------------
// Link sequence: `s` increases by exactly one per direction within one
// connection generation (§7.1). A missing or repeated `s` closes the connection.
// ---------------------------------------------------------------------------

export interface TrunkLinkSequence {
  readonly linkGeneration: number;
  readonly sendSeq: number;
  readonly receiveSeq: number;
}

export function createTrunkLinkSequence(linkGeneration: number): TrunkLinkSequence {
  if (!Number.isSafeInteger(linkGeneration) || linkGeneration < 1) {
    throw new RangeError('trunk link generation must be a positive safe integer');
  }
  return Object.freeze({ linkGeneration, sendSeq: 0, receiveSeq: 0 });
}

export type TrunkSequenceDecision = 'allow' | 'link-sequence-mismatch' | 'link-generation-mismatch';

export function acceptInboundLinkSequence(state: TrunkLinkSequence, s: number, linkGeneration: number): TrunkSequenceDecision {
  if (linkGeneration !== state.linkGeneration) return 'link-generation-mismatch';
  return s === state.receiveSeq + 1 ? 'allow' : 'link-sequence-mismatch';
}

export function advanceInboundLinkSequence(state: TrunkLinkSequence, s: number, linkGeneration: number): TrunkLinkSequence {
  const decision = acceptInboundLinkSequence(state, s, linkGeneration);
  if (decision !== 'allow') throw new RangeError(decision);
  return Object.freeze({ ...state, receiveSeq: s });
}

export function nextOutboundLinkSequence(state: TrunkLinkSequence): { readonly s: number; readonly state: TrunkLinkSequence } {
  const s = state.sendSeq + 1;
  return { s, state: Object.freeze({ ...state, sendSeq: s }) };
}

// ---------------------------------------------------------------------------
// Channel allocator
// ---------------------------------------------------------------------------

export interface TrunkChannelAllocation {
  readonly ch: number;
  readonly kind: TrunkChannelClass;
  /** `nodeId` on a trunk (must match the authenticated attachment); omitted on an already bound trunk. */
  readonly nodeId: string | null;
  /** 1-based catalogue record ordinal or terminal output-record ordinal within the generation. */
  readonly nextSeq: number;
  readonly consumedBytes: number;
  readonly allocatedBy: 'handshake' | 'requester' | 'browser';
}

export interface TrunkChannelTable {
  readonly linkGeneration: number;
  readonly channels: ReadonlyMap<number, TrunkChannelAllocation>;
  readonly catalogueChannel: TrunkChannelAllocation;
}

export function createTrunkChannelTable(linkGeneration: number): TrunkChannelTable {
  if (!Number.isSafeInteger(linkGeneration) || linkGeneration < 1) {
    throw new RangeError('trunk channel table requires a positive safe integer linkGeneration');
  }
  const link: TrunkChannelAllocation = Object.freeze({
    ch: TRUNK_LINK_CHANNEL, kind: 'link', nodeId: null, nextSeq: 1, consumedBytes: 0, allocatedBy: 'handshake',
  });
  const catalogue: TrunkChannelAllocation = Object.freeze({
    ch: TRUNK_CATALOGUE_CHANNEL, kind: 'catalogue', nodeId: null, nextSeq: 1, consumedBytes: 0, allocatedBy: 'handshake',
  });
  const channels = new Map<number, TrunkChannelAllocation>([
    [TRUNK_LINK_CHANNEL, link],
    [TRUNK_CATALOGUE_CHANNEL, catalogue],
  ]);
  return Object.freeze({ linkGeneration, channels, catalogueChannel: catalogue });
}

export interface TrunkChannelAllocationResult {
  readonly ok: boolean;
  readonly error?: TrunkChannelError;
  readonly table: TrunkChannelTable;
}

export function allocateTrunkTerminalChannel(
  table: TrunkChannelTable,
  ch: number,
  allocatedBy: 'requester' | 'browser',
  nodeId: string | null = null,
): TrunkChannelAllocationResult {
  if (!Number.isInteger(ch) || ch < TRUNK_FIRST_TERMINAL_CHANNEL) {
    return { ok: false, error: 'invalid-channel', table };
  }
  if (table.channels.has(ch)) return { ok: false, error: 'channel-already-allocated', table };
  const channels = new Map(table.channels);
  channels.set(ch, Object.freeze({ ch, kind: 'terminal', nodeId, nextSeq: 1, consumedBytes: 0, allocatedBy }));
  return { ok: true, table: Object.freeze({ ...table, channels }) };
}

export type TrunkRoutingDecision = 'allow' | TrunkChannelError;

/**
 * A record on an unallocated channel, or on a channel whose `nodeId` differs
 * from the authenticated attachment, is a protocol error that closes the link.
 */
export function routeTrunkRecord(
  table: TrunkChannelTable,
  record: { readonly ch: number; readonly nodeId?: unknown },
  authenticatedNodeId: string,
): TrunkRoutingDecision {
  const allocation = table.channels.get(record.ch);
  if (!allocation) return 'channel-not-allocated';
  if (record.nodeId !== undefined && record.nodeId !== authenticatedNodeId) return 'record-channel-mismatch';
  if (allocation.nodeId !== null && allocation.nodeId !== authenticatedNodeId) return 'record-channel-mismatch';
  return 'allow';
}

export function releaseTrunkChannel(table: TrunkChannelTable, ch: number): TrunkChannelTable {
  if (ch === TRUNK_LINK_CHANNEL || ch === TRUNK_CATALOGUE_CHANNEL) return table;
  if (!table.channels.has(ch)) return table;
  const channels = new Map(table.channels);
  channels.delete(ch);
  return Object.freeze({ ...table, channels });
}

// ---------------------------------------------------------------------------
// Two-domain credit ledger
// ---------------------------------------------------------------------------

export interface TrunkCreditLedgerOptions {
  readonly linkGeneration: number;
  readonly ch: number;
  readonly direction: 'node-to-app' | 'app-to-browser';
  readonly hopId: string;
  readonly maxRecordBytes: number;
  readonly initialLimitRecords?: number;
  readonly initialLimitBytes?: number;
}

export interface TrunkCreditRecord {
  readonly seq: number;
  readonly byteLength: number;
  readonly cumulativeBytes: number;
}

export type TrunkCreditSendResult =
  | { readonly ok: true; readonly record: TrunkCreditRecord; readonly ledger: TrunkCreditLedger }
  | { readonly ok: false; readonly error: TrunkChannelError; readonly ledger: TrunkCreditLedger };

export interface TrunkCreditLedger {
  readonly ch: number;
  readonly domain: TrunkCreditDomain;
  readonly linkGeneration: number;
  readonly records: readonly TrunkCreditRecord[];
  readonly nextSeq: number;
  readonly usedBytes: number;
  readonly sendLimitSeq: number;
  readonly limitBytes: number;
  /** Absolute monotonic ledger revision, advanced by each accepted `credit` record. */
  readonly creditRevision: number;
  send(nodeId: string, byteLength: number): TrunkCreditSendResult;
  applyCredit(grant: RemoteCreditGrant): ReturnType<typeof evaluateRemoteCreditGrant>;
  remainingCredits(): { readonly records: number; readonly bytes: number };
  reset(generation: number): TrunkCreditLedger;
}

const RECORD_ID_ASCII = /^[\x21-\x7e]{1,36}$/;

export function createTrunkCreditLedger(options: TrunkCreditLedgerOptions): TrunkCreditLedger {
  trunkChannelClass(options.ch);
  if (!Number.isSafeInteger(options.linkGeneration) || options.linkGeneration < 1) {
    throw new RangeError('trunk credit ledger requires a positive safe integer linkGeneration');
  }
  if (!Number.isSafeInteger(options.maxRecordBytes) || options.maxRecordBytes < 1) {
    throw new RangeError('trunk credit ledger requires a positive integer maxRecordBytes');
  }
  const initialLimitRecords = options.initialLimitRecords ?? TRUNK_CREDIT_MAX_RECORDS;
  const initialLimitBytes = options.initialLimitBytes ?? TRUNK_CREDIT_MAX_BYTES;
  if (!Number.isInteger(initialLimitRecords) || initialLimitRecords < 0 || initialLimitRecords > TRUNK_CREDIT_MAX_RECORDS) {
    throw new RangeError(`initialLimitRecords must be an integer in 0..${TRUNK_CREDIT_MAX_RECORDS}`);
  }
  if (!Number.isInteger(initialLimitBytes) || initialLimitBytes < 0 || initialLimitBytes > TRUNK_CREDIT_MAX_BYTES) {
    throw new RangeError(`initialLimitBytes must be an integer in 0..${TRUNK_CREDIT_MAX_BYTES}`);
  }
  const domain = trunkCreditDomain(options.ch);

  function build(state: {
    linkGeneration: number; records: readonly TrunkCreditRecord[]; nextSeq: number;
    usedBytes: number; sendLimitSeq: number; limitBytes: number; creditRevision: number;
  }): TrunkCreditLedger {
    const ledger: TrunkCreditLedger = {
      ch: options.ch,
      domain,
      linkGeneration: state.linkGeneration,
      records: state.records,
      nextSeq: state.nextSeq,
      usedBytes: state.usedBytes,
      sendLimitSeq: state.sendLimitSeq,
      limitBytes: state.limitBytes,
      creditRevision: state.creditRevision,
      send(nodeId, byteLength) {
        if (!RECORD_ID_ASCII.test(nodeId)) return { ok: false, error: 'invalid_record_id', ledger };
        if (!Number.isInteger(byteLength) || byteLength < 1 || byteLength > options.maxRecordBytes) {
          return { ok: false, error: 'record_oversize', ledger };
        }
        if (state.nextSeq > state.sendLimitSeq || state.usedBytes + byteLength > state.limitBytes) {
          return { ok: false, error: 'credit_exhausted', ledger };
        }
        const record: TrunkCreditRecord = {
          seq: state.nextSeq,
          byteLength,
          cumulativeBytes: state.usedBytes + byteLength,
        };
        state.records = [...state.records, record];
        state.nextSeq += 1;
        state.usedBytes = record.cumulativeBytes;
        ledger.records = state.records;
        ledger.nextSeq = state.nextSeq;
        ledger.usedBytes = state.usedBytes;
        return { ok: true, record, ledger };
      },
      applyCredit(grant) {
        const decision = evaluateRemoteCreditGrant(grant, {
          hopId: options.hopId,
          direction: options.direction,
          ch: options.ch,
          linkGeneration: state.linkGeneration,
          creditRevision: state.creditRevision,
          receivedThroughSeq: state.records[state.records.length - 1]?.seq ?? 0,
          receivedThroughBytes: state.usedBytes,
          sendLimitSeq: state.sendLimitSeq,
          sendLimitBytes: state.limitBytes,
          recordEnds: [[0, 0], ...state.records.map((entry) => [entry.seq, entry.cumulativeBytes] as const)],
          opened: true,
        });
        if (decision === 'allow') {
          state.sendLimitSeq = grant.sendLimitSeq;
          state.limitBytes = grant.sendLimitBytes;
          state.creditRevision = grant.creditRevision;
          ledger.sendLimitSeq = grant.sendLimitSeq;
          ledger.limitBytes = grant.sendLimitBytes;
          ledger.creditRevision = grant.creditRevision;
        }
        return decision;
      },
      remainingCredits() {
        return {
          records: Math.max(0, state.sendLimitSeq - (state.nextSeq - 1)),
          bytes: Math.max(0, state.limitBytes - state.usedBytes),
        };
      },
      reset(generation) {
        if (!Number.isSafeInteger(generation) || generation < 1) {
          throw new RangeError('trunk credit ledger reset requires a positive safe integer generation');
        }
        return build({
          linkGeneration: generation, records: [], nextSeq: 1, usedBytes: 0,
          sendLimitSeq: initialLimitRecords, limitBytes: initialLimitBytes, creditRevision: 1,
        });
      },
    };
    return ledger;
  }

  return build({
    linkGeneration: options.linkGeneration, records: [], nextSeq: 1, usedBytes: 0,
    sendLimitSeq: initialLimitRecords, limitBytes: initialLimitBytes, creditRevision: 1,
  });
}

/**
 * A catalogue record consumes `catSeq` and its encoded JCS bytes; a terminal
 * record consumes a 1-based per-channel ordinal and its raw UTF-8 bytes (§7.4).
 */
export function trunkRecordByteDomain(ch: number, encodedJcsBytes: number, rawUtf8Bytes: number): number {
  return trunkCreditDomain(ch) === 'catSeq+encoded-jcs-bytes' ? encodedJcsBytes : rawUtf8Bytes;
}

export function trunkCreditCeilings(): {
  readonly records: number; readonly bytes: number;
  readonly catalogueRecordBytes: number; readonly terminalChunkBytes: number;
} {
  return {
    records: TRUNK_CREDIT_MAX_RECORDS,
    bytes: TRUNK_CREDIT_MAX_BYTES,
    catalogueRecordBytes: REMOTE_CATALOGUE_RECORD_MAX_BYTES,
    terminalChunkBytes: REMOTE_TERMINAL_CHUNK_MAX_RAW_BYTES,
  };
}
