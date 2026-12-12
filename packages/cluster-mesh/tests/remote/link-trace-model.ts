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

