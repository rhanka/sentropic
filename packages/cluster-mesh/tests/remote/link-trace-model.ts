// RM-C Lot F (REVIEW-f) — independent reference model for the seeded link
// traces. Every expected value here is derived from the trace's own event
// definitions and the frozen §7 constants, never read back from the owner
// under test: counters start at zero and advance only when the model itself
// predicts an emission or an observation, credit ledgers are modelled from
// the §7.4 initial window (8 records / 131072 bytes ahead of the received
// watermark, revision 1), catalogue slices are the exact rows the trace
// staged, and allocation eligibility comes from this table alone.
import { expect } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import type { TrunkCatalogueSourceRow, TrunkCatalogueStaging } from '../../src/trunk/catalogue.js';
import type { TrunkLinkCapability, TrunkLinkDirection, TrunkLinkOwner, TrunkTerminalHandle, TrunkTransport } from '../../src/trunk/link.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { buildTrunkAuthorityImage, type TrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  TRUNK_TEST_ATTACHMENT, TRUNK_TEST_NONCE, outboundCapFor, trunkTestActive, trunkTestAuth,
  trunkTestHello, trunkTestReady, withoutS,
} from './link-testkit.js';

export const TRACE_NODES: readonly string[] = ['node-1', 'node-2'];
export const TRACE_CHANNELS: readonly number[] = [2, 3, 4];
export const TRACE_DEADLINE_MS = 15_000;

/** §7.4 initial sender window of a fresh ledger (relay constants, §7.4 rule 2). */
const INITIAL_LIMIT_SEQ = 8;
const INITIAL_LIMIT_BYTES = 131_072;

export interface TraceCredit {
  allocationId: number;
  nextOrdinal: number;
  cumulativeRecords: number;
  cumulativeBytes: number;
  creditRevision: number;
  receivedThroughSeq: number;
  receivedThroughBytes: number;
  sendLimitSeq: number;
  sendLimitBytes: number;
}

export interface TraceAllocation {
  ch: number;
  sid: string;
  nodeId: string;
  state: 'PENDING' | 'OPEN';
  handle: TrunkTerminalHandle;
}

export interface TraceSlice {
  snapId: string;
  rows: TrunkCatalogueSourceRow[];
  truncatedRows: number;
  fresh: boolean;
}

export type TracePhase = 'HANDSHAKING' | 'INITIAL_SYNC' | 'ACTIVE' | 'REFRESHING' | 'TERMINATED';

export interface TraceModel {
  readonly link: TrunkLinkOwner;
  readonly role: 'node' | 'app';
  readonly direction: TrunkLinkDirection;
  readonly inboundDirection: TrunkLinkDirection;
  readonly authorized: readonly string[];
  /** Test clock reading the current event runs at (owned by the spec). */
  clock: number;
  generation: number;
  phase: TracePhase;
  terminatedCode: string | null;
  syncGeneration: number | null;
  nextSyncGeneration: number;
  nextRevision: number;
  authorityActive: boolean;
  authorityPending: boolean;
  deadlineAt: number | null;
  emitted: number;
  settled: number;
  inboundObserved: number;
  nextAllocationId: number;
  allocations: Map<number, TraceAllocation>;
  retiredAllocations: TraceAllocation[];
  retiredCapabilities: TrunkLinkCapability[];
  credit: Map<number, TraceCredit>;
  /** Next inbound catalogue ordinal on the app hop (I17). */
  catSeqNext: number;
  slices: Map<string, TraceSlice>;
  openStaging: { nodeId: string; snapId: string; rows: TrunkCatalogueSourceRow[] } | null;
  watching: boolean;
  instanceNonce: string | null;
  instanceStatus: Map<string, string>;
  propagationFence: number | null;
  surface: TrunkCatalogueStaging | null;
  retiredSurfaces: TrunkCatalogueStaging[];
  coverage: Set<string>;
}

export const createTraceModel = (link: TrunkLinkOwner, role: 'node' | 'app'): TraceModel => ({
  link,
  role,
  direction: role === 'node' ? 'node-to-app' : 'app-to-node',
  inboundDirection: role === 'node' ? 'app-to-node' : 'node-to-app',
  authorized: TRACE_NODES,
  clock: 0,
  generation: 1,
  phase: 'HANDSHAKING',
  terminatedCode: null,
  syncGeneration: null,
  nextSyncGeneration: 1,
  nextRevision: 1,
  authorityActive: false,
  authorityPending: false,
  deadlineAt: null,
  emitted: 0,
  settled: 0,
  inboundObserved: 0,
  nextAllocationId: 0,
  allocations: new Map(),
  retiredAllocations: [],
  retiredCapabilities: [],
  credit: new Map(),
  catSeqNext: 1,
  slices: new Map(),
  openStaging: null,
  watching: false,
  instanceNonce: null,
  instanceStatus: new Map(),
  propagationFence: null,
  surface: null,
  retiredSurfaces: [],
  coverage: new Set(),
});

/** I5: a replacement generation resets every connection-local expectation. */
export const resetTraceGeneration = (model: TraceModel, generation: number): void => {
  for (const allocation of model.allocations.values()) model.retiredAllocations.push(allocation);
  model.allocations.clear();
  model.credit.clear();
  model.generation = generation;
  model.phase = 'HANDSHAKING';
  model.terminatedCode = null;
  model.syncGeneration = null;
  model.nextSyncGeneration = 1;
  model.nextRevision = 1;
  model.authorityActive = false;
  model.authorityPending = false;
  model.deadlineAt = null;
  model.emitted = 0;
  model.settled = 0;
  model.inboundObserved = 0;
  model.catSeqNext = 1;
  model.openStaging = null;
  model.watching = false;
  model.instanceNonce = null;
  model.instanceStatus.clear();
  model.propagationFence = null;
  if (model.surface !== null) model.retiredSurfaces.push(model.surface);
  model.surface = null;
  for (const [nodeId, slice] of model.slices) model.slices.set(nodeId, { ...slice, fresh: false });
};

/** I3: the model's own termination transition, applied by termination events. */
export const terminateTraceModel = (model: TraceModel, code: string): void => {
  for (const allocation of model.allocations.values()) model.retiredAllocations.push(allocation);
  model.allocations.clear();
  model.credit.clear();
  model.phase = 'TERMINATED';
  model.terminatedCode = code;
  model.deadlineAt = null;
  model.authorityActive = false;
  model.authorityPending = false;
  model.openStaging = null;
  model.watching = false;
  model.instanceNonce = null;
  model.instanceStatus.clear();
  model.propagationFence = null;
  model.coverage.add('termination');
};

/** §7.4: a fresh ledger for one allocation of this generation (I14/I15). */
export const installTraceCredit = (model: TraceModel, ch: number): TraceCredit => {
  model.nextAllocationId += 1;
  const credit: TraceCredit = {
    allocationId: model.nextAllocationId,
    nextOrdinal: 1,
    cumulativeRecords: 0,
    cumulativeBytes: 0,
    creditRevision: 1,
    receivedThroughSeq: 0,
    receivedThroughBytes: 0,
    sendLimitSeq: INITIAL_LIMIT_SEQ,
    sendLimitBytes: INITIAL_LIMIT_BYTES,
  };
  model.credit.set(ch, credit);
  return credit;
};

/** Absolute grant the model predicts (§7.4): ack everything sent, keep the
 * current ceilings or raise them by a bounded window, next revision. */
export const traceGrant = (model: TraceModel, ch: number) => {
  const credit = model.credit.get(ch) as TraceCredit;
  return {
    hopId: `trunk:${TRUNK_TEST_ATTACHMENT.enrolmentRef}`,
    direction: 'node-to-app' as const,
    ch,
    linkGeneration: model.generation,
    creditRevision: credit.creditRevision + 1,
    receivedThroughSeq: credit.cumulativeRecords,
    receivedThroughBytes: credit.cumulativeBytes,
    sendLimitSeq: Math.max(credit.sendLimitSeq, credit.cumulativeRecords + 2),
    sendLimitBytes: Math.max(credit.sendLimitBytes, credit.cumulativeBytes + 4096),
  };
};

export const applyTraceGrant = (model: TraceModel, ch: number): void => {
  const credit = model.credit.get(ch) as TraceCredit;
  const grant = traceGrant(model, ch);
  credit.creditRevision = grant.creditRevision;
  credit.receivedThroughSeq = grant.receivedThroughSeq;
  credit.receivedThroughBytes = grant.receivedThroughBytes;
  credit.sendLimitSeq = grant.sendLimitSeq;
  credit.sendLimitBytes = grant.sendLimitBytes;
};

/** Deterministic seeded replay: the same seed always yields the same trace. */
export const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

export const jcsBytesOf = (record: unknown): number =>
  new TextEncoder().encode(jcsCanonicalize(record)).length;

export { outboundCapFor, validateTrunkRecord };
