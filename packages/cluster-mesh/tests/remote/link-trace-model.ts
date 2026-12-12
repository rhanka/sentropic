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
import type { TrunkSequencePort } from '../../src/trunk/seq.js';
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

export interface TracePropAck {
  readonly status: string;
  readonly reason: string;
}

/** §7.2/N3-1: the push tuple one probe exercises, field by field. */
export interface TracePropagationFields {
  readonly instanceId?: string;
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKind: string;
}

/** §7.2: what one authority image carries, as the trace's own events define it. */
export interface TraceAuthorityGrant {
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKinds: string[];
}

export interface TraceAuthoritySpec {
  readonly revocations: { instanceId: string; revokedAt: string; revokedBy: string }[];
  readonly grants: TraceAuthorityGrant[];
}

const TRACE_REVOKED_AT = '2026-12-11T00:00:00.000Z';

/**
 * §7.2: successive images carry different contents, so the trace can tell an
 * applied image from one that merely advanced a counter: the first refresh
 * revokes the generation-1 instance and adds a second grant, the next drops
 * the session grant the app pushes under, and the third carries no grant at
 * all while revoking an instance that never bound on this connection. The
 * app's third image carries a revocation part and a grant part, so its
 * contents are read from a genuinely multi-part image, not from a single one.
 */
export const traceAuthoritySpec = (attempt: number, role: 'node' | 'app'): TraceAuthoritySpec => {
  const scope = TRUNK_TEST_ATTACHMENT;
  const revoke = (instanceId: string) => ({ instanceId, revokedAt: TRACE_REVOKED_AT, revokedBy: 'user' });
  const session: TraceAuthorityGrant = {
    fromMeshId: scope.meshId, fromTenantId: scope.tenantId, resourceKinds: ['session'],
  };
  const artifact: TraceAuthorityGrant = {
    fromMeshId: scope.meshId, fromTenantId: `${scope.tenantId}-b`, resourceKinds: ['artifact'],
  };
  switch (attempt % 4) {
    // The node receives every kind this hop can stage; the app emits one page
    // at a time from its own queue, so only its %4 = 2 image has two parts.
    case 1: return role === 'node'
      ? { revocations: [revoke('inst-1')], grants: [session, artifact] }
      : { revocations: [revoke('inst-1')], grants: [] };
    case 2: return role === 'node'
      ? { revocations: [], grants: [artifact] }
      : { revocations: [revoke('inst-x')], grants: [artifact] };
    case 3: return { revocations: [revoke('inst-x')], grants: [] };
    default: return { revocations: [], grants: [session] };
  }
};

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
  /** I3: whether the record that closed the link was ever admitted (§7.2). */
  terminatedPreAdmission: boolean;
  syncGeneration: number | null;
  nextSyncGeneration: number;
  nextRevision: number;
  authorityActive: boolean;
  authorityPending: boolean;
  /** §7.2: how many authority images this connection has staged. */
  syncAttempt: number;
  /** §7.2: the contents of the image currently staging, if any. */
  pendingAuthority: TraceAuthoritySpec | null;
  /** §7.2: the contents of the image the receiver last applied, if any. */
  committedAuthority: { spec: TraceAuthoritySpec; revision: number; syncGeneration: number } | null;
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
  /** §2.2/I5: instance ids a replacement or termination cleared, still absent. */
  retiredInstanceIds: string[];
  propAcks: Map<string, TracePropAck>;
  /** §2.2/I5: transfer ids a replacement or termination cleared, still absent. */
  retiredXferIds: string[];
  propagationFence: number | null;
  surface: TrunkCatalogueStaging | null;
  retiredSurfaces: TrunkCatalogueStaging[];
  /** §3.3/I11: the exact records the model predicts are pending in the queue. */
  queue: Record<string, unknown>[];
  coverage: Set<string>;
  /** §6/N3-3: records dispatched since the harness reset the step counter. */
  syncRecordsInStep: number;
  /** §6/N3-3: record cursor and progress of the image currently staging. */
  imagePartCount: number;
  imageCursor: number;
  imageSteps: number;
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
  terminatedPreAdmission: false,
  syncGeneration: null,
  nextSyncGeneration: 1,
  nextRevision: 1,
  authorityActive: false,
  authorityPending: false,
  syncAttempt: 0,
  pendingAuthority: null,
  committedAuthority: null,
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
  retiredInstanceIds: [],
  propAcks: new Map(),
  retiredXferIds: [],
  propagationFence: null,
  surface: null,
  retiredSurfaces: [],
  queue: [],
  coverage: new Set(),
  syncRecordsInStep: 0,
  imagePartCount: 0,
  imageCursor: 1,
  imageSteps: 0,
});

/**
 * §2.2/I5: watch, instance binding and propagation are connection-local, and a
 * replacement generation retires exactly what termination retires. The model
 * keeps the cleared identities so their absence stays observable afterwards.
 */
const retireConnectionLocalState = (model: TraceModel): void => {
  for (const instanceId of model.instanceStatus.keys()) {
    if (!model.retiredInstanceIds.includes(instanceId)) model.retiredInstanceIds.push(instanceId);
  }
  for (const xferId of model.propAcks.keys()) {
    if (!model.retiredXferIds.includes(xferId)) model.retiredXferIds.push(xferId);
  }
  model.instanceStatus.clear();
  model.propAcks.clear();
  model.watching = false;
  model.instanceNonce = null;
  model.propagationFence = null;
};

/** I5: a replacement generation resets every connection-local expectation. */
export const resetTraceGeneration = (model: TraceModel, generation: number): void => {
  for (const allocation of model.allocations.values()) model.retiredAllocations.push(allocation);
  model.allocations.clear();
  model.credit.clear();
  model.generation = generation;
  model.phase = 'HANDSHAKING';
  model.terminatedCode = null;
  model.terminatedPreAdmission = false;
  model.syncGeneration = null;
  model.nextSyncGeneration = 1;
  // nextRevision is deliberately not reset: the durable authority revision
  // floor survives generation replacement (§7.5), so image revisions stay
  // monotonic across reconnects while sync generations restart at 1.
  model.authorityActive = false;
  model.authorityPending = false;
  model.pendingAuthority = null;
  model.committedAuthority = null;
  model.deadlineAt = null;
  model.emitted = 0;
  model.settled = 0;
  model.inboundObserved = 0;
  model.catSeqNext = 1;
  model.openStaging = null;
  model.queue.length = 0;
  retireConnectionLocalState(model);
  if (model.surface !== null) model.retiredSurfaces.push(model.surface);
  model.surface = null;
  for (const [nodeId, slice] of model.slices) model.slices.set(nodeId, { ...slice, fresh: false });
};

/** I3: the model's own termination transition, applied by termination events. */
export const terminateTraceModel = (
  model: TraceModel,
  code: string,
  preAdmission = false,
): void => {
  for (const allocation of model.allocations.values()) model.retiredAllocations.push(allocation);
  model.allocations.clear();
  model.credit.clear();
  model.phase = 'TERMINATED';
  model.terminatedCode = code;
  model.terminatedPreAdmission = preAdmission;
  model.deadlineAt = null;
  model.authorityActive = false;
  model.authorityPending = false;
  model.pendingAuthority = null;
  model.committedAuthority = null;
  model.openStaging = null;
  model.queue.length = 0;
  // §2.2: termination retires the receiver surface exactly as a replacement
  // does, so its read surfaces observe nothing from here on (I3/I17).
  if (model.surface !== null) model.retiredSurfaces.push(model.surface);
  model.surface = null;
  retireConnectionLocalState(model);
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

/** §3.3: every nested container a value owns, reached recursively. */
const containersOf = (value: unknown, found: Set<object> = new Set()): Set<object> => {
  if (typeof value !== 'object' || value === null || found.has(value)) return found;
  found.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) containersOf(child, found);
  return found;
};

/** §3.3/N3-2: a detached expectation, never sharing a container with input. */
const detachRecord = (record: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(JSON.stringify(record)) as Record<string, unknown>;

/**
 * §3.3/N3-2: an admitted record and every nested container it owns are frozen.
 * The check walks the whole record, so a nested catalogue row, authority entry
 * or terminal payload cannot stay writable behind a frozen envelope.
 */
export const expectDeepFrozen = (value: unknown, path = '$'): void => {
  if (typeof value !== 'object' || value === null) return;
  expect(Object.isFrozen(value), `${path} is frozen`).toBe(true);
  for (const [key, child] of Object.entries(value)) expectDeepFrozen(child, `${path}.${key}`);
};

/**
 * I1–I18 against the model's own expectations, after every event. Nothing
 * here is read back from the owner to form an expectation: the snapshot must
 * equal the model, bindings and ledgers must match the model's tables
 * exactly (absence included), slices must hold the exact staged rows, and
 * the queue must be the model's settled…emitted window.
 */
export const assertTraceInvariants = (model: TraceModel): void => {
  const { link } = model;
  const snapshot = link.snapshot();
  const admitted = link.admittedOutbound();
  const terminated = link.termination();

  // I2/I4/I5/I16 — one coherent aggregate, deadline and authority as modelled.
  expect(snapshot.generation).toBe(model.generation);
  expect(snapshot.role).toBe(model.role);
  expect(snapshot.phase).toBe(model.phase);
  expect(snapshot.syncGeneration).toBe(model.syncGeneration);
  expect(snapshot.activationDeadlineAt).toBe(model.deadlineAt);
  expect(snapshot.authorityActive).toBe(model.authorityActive);
  expect(snapshot.authorityPending).toBe(model.authorityPending);
  expect(snapshot.sequences[model.direction]).toBe(model.emitted);
  expect(snapshot.sequences[model.inboundDirection]).toBe(model.inboundObserved);
  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.sequences)).toBe(true);
  if (model.terminatedCode === null) {
    expect(terminated).toBeNull();
  } else {
    expect(terminated).toMatchObject({
      code: model.terminatedCode,
      preAdmission: model.terminatedPreAdmission,
    });
    expect(snapshot.phase).toBe('TERMINATED');
    expect(admitted).toHaveLength(0);
    // I3 — nothing of a terminated generation operates again: the gate, the
    // outbound entry, the inbound entry, the timer and settlement all refuse,
    // and none of them spends an `s` or observes a record.
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchOutbound(outboundCapFor(link), { v: 1, t: 'ping', ch: 0 }))
      .toMatchObject({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(link.transport(), { v: 1, t: 'ping', ch: 0, s: 0 }))
      .toMatchObject({
        ok: false,
        code: 'link-terminated',
        observed: false,
        preAdmission: model.terminatedPreAdmission,
      });
    expect(link.expireIfDue({ generation: model.generation, syncGeneration: null })).toBe(false);
    expect(link.settleOutbound(link.transport(), { v: 1, t: 'ping', ch: 0, s: 1 }, true)).toBe(false);
    const after = link.snapshot();
    expect(after.sequences[model.direction]).toBe(model.emitted);
    expect(after.sequences[model.inboundDirection]).toBe(model.inboundObserved);
    expect(after.termination).toEqual(terminated);
  }

  // I7 — the authenticated identity of the generation never moves.
  expect(snapshot.attachment).toEqual(TRUNK_TEST_ATTACHMENT);
  expect(link.attachment()).toEqual(TRUNK_TEST_ATTACHMENT);
  expect(snapshot.authorizedNodes).toEqual(model.authorized);
  expect(link.authorizedNodes()).toEqual(model.authorized);
  expect(Object.isFrozen(link.authorizedNodes())).toBe(true);
  expect(link.isNodeAuthorized('node-9')).toBe(false);
  expect(link.isNodeAuthorized('node-1')).toBe(true);

  // I1 — capabilities of previous generations stay refused on every use.
  for (const capability of model.retiredCapabilities) {
    expect(() => capability.peek()).toThrow(RangeError);
    expect(capability.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
  }

  // I9/I11 — the queue is exactly the model's unsettled window: same records,
  // same order, same contents, and none of them reachable for mutation.
  if (terminated === null) {
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(admitted).toEqual(model.queue);
    expect(admitted).toHaveLength(model.emitted - model.settled);
    admitted.forEach((record, index) => {
      expect(record.s).toBe(model.settled + index);
      expect(validateTrunkRecord(record).ok).toBe(true);
      expectDeepFrozen(record);
    });
    if (admitted.length > 0) {
      // §3.3: the handed-out copies are detached, so a caller cannot rewrite
      // the queue the owner still owes to its transport.
      const head = admitted[0] as Record<string, unknown>;
      expect(() => { head.s = -1; }).toThrow(TypeError);
      expect(model.link.admittedOutbound()).toEqual(model.queue);
    }
    if (admitted.length > 1) {
      // §3.3/I9: settlement removes exactly the queue head by identity. A
      // later record is never settleable, and the refusal settles nothing,
      // advances nothing and rewrites no admission.
      const behind = admitted[1] as Record<string, unknown>;
      expect(model.link.settleOutbound(model.link.transport(), behind, true)).toBe(false);
      expect(model.link.admittedOutbound()).toEqual(model.queue);
      expect(model.link.snapshot().sequences[model.direction]).toBe(model.emitted);
    }
  } else {
    expect(admitted).toHaveLength(0);
  }

  // I11/I18 — a locally originated publish for an unauthorized node spends no
  // `s`, queues nothing and leaves the link live.
  if (model.role === 'node' && model.credit.has(1)
    && (model.phase === 'ACTIVE' || model.phase === 'REFRESHING')) {
    const before = model.link.admittedOutbound().length;
    const lane = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 });
    expect(link.dispatchOutbound(lane, {
      v: 1, t: 'cat.delta', ch: 1, nodeId: 'node-9', upserts: [], removes: ['s-01'],
    })).toEqual({ ok: false, code: 'credit-node-mismatch' });
    expect(link.snapshot().sequences[model.direction]).toBe(model.emitted);
    expect(model.link.admittedOutbound()).toHaveLength(before);
    expect(model.link.termination()).toEqual(terminated);
  }

  // I12/I13 — bindings correspond exactly to the model's allocations.
  for (const ch of TRACE_CHANNELS) {
    const live = model.allocations.get(ch);
    const dead = model.retiredAllocations.filter((entry) => entry.ch === ch);
    if (live === undefined) {
      expect(link.binding(ch)).toBeNull();
    } else {
      const binding = link.binding(ch);
      expect(binding).not.toBeNull();
      expect(binding).toMatchObject({ ch, sid: live.sid, nodeId: live.nodeId, state: live.state });
      expect(link.bindingForSid(live.sid)?.ch).toBe(ch);
      expect(live.handle.isCurrent()).toBe(true);
      expect(live.handle.state()).toBe(live.state);
      expect(live.handle.channel()).toMatchObject({ sid: live.sid, nodeId: live.nodeId });
    }
    // I13 — a retired handle never becomes current again, and no retired
    // allocation may share its handle with the live one: identity reuse is
    // exactly what the invariant prohibits, so there is no exception here.
    for (const entry of dead) {
      expect(entry.handle).not.toBe(live?.handle);
      expect(entry.handle.isCurrent()).toBe(false);
      expect(entry.handle.state()).toBe('CLOSED');
      expect(entry.handle.channel()).toBeNull();
    }
    for (const entry of dead) {
      if (model.allocations.get(ch)?.sid !== entry.sid) {
        expect(link.bindingForSid(entry.sid)).toBeNull();
      }
    }
  }

  // I14/I15 — a ledger exists exactly while the model holds one, in the
  // credited outbound direction of this hop, and never in the other.
  for (const ch of [1, ...TRACE_CHANNELS]) {
    // §7.4: credit is owed to the sender of node-to-app data, so an app hop
    // owns no ledger at all — in either direction, on any channel.
    if (model.role === 'app') {
      expect(link.creditLedger(ch, 'node-to-app')).toBeNull();
      expect(link.creditLedger(ch, 'app-to-node')).toBeNull();
      continue;
    }
    const expected = model.credit.get(ch);
    const actual = link.creditLedger(ch, model.direction);
    if (expected === undefined) {
      expect(actual).toBeNull();
    } else {
      expect(actual).toMatchObject({
        ch,
        direction: model.direction,
        generation: model.generation,
        allocationId: expected.allocationId,
        nextOrdinal: expected.nextOrdinal,
        cumulativeRecords: expected.cumulativeRecords,
        cumulativeBytes: expected.cumulativeBytes,
        creditRevision: expected.creditRevision,
        receivedThroughSeq: expected.receivedThroughSeq,
        receivedThroughBytes: expected.receivedThroughBytes,
        sendLimitSeq: expected.sendLimitSeq,
        sendLimitBytes: expected.sendLimitBytes,
      });
    }
    expect(link.creditLedger(ch, model.inboundDirection)).toBeNull();
  }

  // I16/I17/I18 — committed slices hold the exact staged rows; node-9 never.
  for (const nodeId of [...TRACE_NODES, 'node-9']) {
    const expected = model.slices.get(nodeId);
    const actual = link.catalogueSlice(nodeId);
    if (expected === undefined) {
      expect(actual).toBeNull();
    } else {
      expect(actual).not.toBeNull();
      expect(actual?.snapId).toBe(expected.snapId);
      expect(actual?.fresh).toBe(expected.fresh);
      expect(actual?.truncatedRows).toBe(expected.truncatedRows);
      expect(actual?.rows).toEqual(expected.rows);
    }
    expect(link.catalogueSliceFor(TRUNK_TEST_ATTACHMENT, nodeId)?.snapId ?? null)
      .toBe(expected?.snapId ?? null);
  }

  // Watch, instance and propagation state are the model's, exactly.
  expect(link.watching()).toBe(model.watching);
  expect(link.instanceNonce()).toBe(model.instanceNonce);
  expect(link.propagationFence()).toBe(model.propagationFence);
  // §7.2/I4 — the applied image alone decides who is revoked, and it outranks
  // every connection-local outcome the model recorded for that identity.
  const revokedByImage = new Set(
    model.committedAuthority?.spec.revocations.map((entry) => entry.instanceId) ?? [],
  );
  const effectiveStatus = (instanceId: string): string | null => (
    revokedByImage.has(instanceId) ? 'revoked' : model.instanceStatus.get(instanceId) ?? null
  );
  for (const instanceId of new Set([
    ...model.instanceStatus.keys(), ...model.retiredInstanceIds,
    'inst-1', 'inst-2', 'inst-3', 'inst-x', 'inst-9',
  ])) {
    expect(link.instanceStatus(instanceId)).toBe(effectiveStatus(instanceId));
  }
  for (const [xferId, ack] of model.propAcks) expect(link.propagationAck(xferId)).toEqual(ack);
  expect(link.propagationAck('xfer-never-seen')).toBeNull();
  // I5 — every identity a replacement or a termination cleared stays absent,
  // unless the image this connection currently applies revokes it.
  for (const xferId of model.retiredXferIds) expect(link.propagationAck(xferId)).toBeNull();

  // Receiver surfaces: the current one mirrors committed slices, retired
  // ones (terminated or replaced generation) observe nothing.
  if (model.surface !== null && terminated === null) {
    for (const nodeId of TRACE_NODES) {
      const expected = model.slices.get(nodeId);
      const seen = model.surface.slice(nodeId);
      if (expected === undefined) expect(seen).toBeNull();
      else expect(seen?.rows).toEqual(expected.rows);
    }
  }
  for (const surface of model.retiredSurfaces) {
    expect(surface.slice('node-1')).toBeNull();
    expect(surface.sliceFor(TRUNK_TEST_ATTACHMENT, 'node-1')).toBeNull();
  }
};

/** One inbound event: the model predicts observation before dispatch. */
export const expectTraceInbound = (
  model: TraceModel,
  record: Record<string, unknown>,
  expected: { ok: boolean; code?: string; observed: boolean; terminated?: boolean },
): ReturnType<TrunkLinkOwner['dispatchInbound']> => {
  if (expected.observed) model.inboundObserved += 1;
  const result = model.link.dispatchInbound(model.link.transport(), record);
  expect(result.ok, `inbound ${JSON.stringify(record)} -> ${JSON.stringify(result)}`).toBe(expected.ok);
  if (!result.ok) {
    expect(result.code).toBe(expected.code);
    expect(result.observed).toBe(expected.observed);
    if (expected.terminated !== undefined) expect(result.terminated).toBe(expected.terminated);
  } else {
    expect(result.observed).toBe(true);
  }
  return result;
};

/**
 * One outbound event the model predicts will be admitted at its own slot. The
 * queued record is predicted here, field for field, before the implementation
 * runs and from a detached copy of the candidate, so neither the owner nor a
 * later mutation of the caller's own containers can reach the expectation.
 */
export const expectTraceOutbound = (
  model: TraceModel,
  capability: TrunkLinkCapability,
  candidate: Record<string, unknown>,
): Extract<ReturnType<TrunkLinkOwner['dispatchOutbound']>, { ok: true }> => {
  const { s: _ignored, ...fields } = candidate;
  const expected = { ...detachRecord(fields), s: model.emitted };
  const callerContainers = containersOf(candidate);
  const result = model.link.dispatchOutbound(capability, candidate);
  if (!result.ok) throw new Error(`expected admission: ${result.code}`);
  expect(result.s).toBe(model.emitted);
  expect(result.record).toEqual(expected);
  // §3.3/N3-2: the admitted record shares no container with the caller's
  // candidate — the queue the owner owes its transport is unwritable by the
  // caller, at every depth.
  const admittedContainers = containersOf(result.record);
  for (const container of callerContainers) expect(admittedContainers.has(container)).toBe(false);
  model.queue.push(expected);
  model.emitted += 1;
  return result;
};

/** One outbound event the model predicts will be refused, spending no `s`. */
export const expectTraceOutboundRefusal = (
  model: TraceModel,
  capability: TrunkLinkCapability,
  candidate: Record<string, unknown>,
  code: string,
): void => {
  expect(model.link.dispatchOutbound(capability, candidate)).toEqual({ ok: false, code });
};

type TermOpenInput = Parameters<TrunkLinkOwner['reopenTerminal']>[2];
type TermResumeInput = Parameters<TrunkLinkOwner['translateResume']>[1];

/** §7.2/§7.5: the exact `term.open` an app translation or reopen must emit. */
export const termOpenRecord = (
  ch: number,
  s: number,
  sid: string,
  input: TermOpenInput,
): Record<string, unknown> => ({
  v: 1, t: 'term.open', ch, s, sid,
  mode: input.mode, afterSeq: input.afterSeq, receivedSegBytes: input.receivedSegBytes,
  cols: input.cols, rows: input.rows,
});

/** §7.2: the recovery record the app pairs with `term.open` when it has an epoch. */
export const termInSyncRecord = (ch: number, s: number, input: TermResumeInput): Record<string, unknown> => ({
  v: 1, t: 'term.in.sync', ch, s, sid: input.sid, generation: input.generation,
  incarnation: input.incarnation, epoch: input.epoch, lastAckedInSeq: input.lastAckedInSeq,
});

/** §7.2: the node's confirmation of a pending allocation, payload for payload. */
export const termOpenedRecord = (
  ch: number,
  s: number,
  sid: string,
  payload: Parameters<TrunkLinkOwner['openTerminal']>[2],
): Record<string, unknown> => ({ v: 1, t: 'term.opened', ch, s, sid, ...payload });


/**
 * §7.2: the app's answer to one push, derived from the image the model holds:
 * an unapplied image validates nothing, a revoked instance is refused ahead of
 * the grants, and a grant must name the sender pair and the resource kind.
 */
export const tracePropagationDecision = (
  model: TraceModel,
  fields: TracePropagationFields,
): TracePropAck => {
  const committed = model.committedAuthority;
  if (committed === null) return { status: 'refused', reason: 'propagation-unvalidated' };
  const revoked = new Set(committed.spec.revocations.map((entry) => entry.instanceId));
  if (fields.instanceId !== undefined && revoked.has(fields.instanceId)) {
    return { status: 'refused', reason: 'instance-revoked' };
  }
  const allowed = committed.spec.grants.some((grant) => grant.fromMeshId === fields.fromMeshId
    && grant.fromTenantId === fields.fromTenantId
    && grant.resourceKinds.includes(fields.resourceKind));
  return allowed ? { status: 'accepted', reason: '' } : { status: 'refused', reason: 'propagation-not-allowed' };
};

/**
 * §7.2/N3-1: one push and the one ack it must draw. The caller names the tuple
 * it wants exercised, so each grant dimension (mesh, tenant, kind) and each
 * revocation is probed on its own instead of only the granted tuple.
 */
export const expectTracePropagation = (
  model: TraceModel,
  fields: TracePropagationFields,
  xferId: string,
): TracePropAck => {
  const decision = tracePropagationDecision(model, fields);
  const result = expectTraceInbound(model, {
    v: 1, t: 'prop.push', ch: 0, s: model.inboundObserved, xferId,
    fromMeshId: fields.fromMeshId,
    fromTenantId: fields.fromTenantId,
    fromEnrolmentRef: 'er-2',
    resourceKind: fields.resourceKind,
    resourceId: 'res-1',
    meta: {},
    ...(fields.instanceId === undefined ? {} : { instanceId: fields.instanceId }),
  }, { ok: true, observed: true });
  if (!result.ok) throw new Error('expected prop.push admission');
  const ack = {
    v: 1, t: 'prop.ack', ch: 0, s: model.emitted, xferId, ...decision,
  };
  expect(result.emitted).toEqual([ack]);
  queueTraceEmission(model, ack);
  // The answer is proven by the emitted record; `propAcks` is the table of acks
  // this hop *received*, which on the app hop stays empty (§7.2).
  return decision;
};

/**
 * §7.2/N3-1: while an image is still staging it validates nothing, so the same
 * probe is answered `propagation-unvalidated` — the answer the whole image will
 * either grant or refuse. It spends the one slot `buildImage` reserves for it,
 * so the image's own `s` chain stays intact.
 */
export const expectStagedPropagation = (
  model: TraceModel,
  fields: TracePropagationFields,
  xferId: string,
): TracePropAck => {
  expect(model.pendingAuthority).not.toBeNull();
  const decision = expectTracePropagation(model, fields, xferId);
  expect(decision).toEqual({ status: 'refused', reason: 'propagation-unvalidated' });
  model.coverage.add('staged-propagation');
  return decision;
};

/** §7.2/N3-1: outbound slots one staged probe consumes inside the image. */
export const STAGING_PROBE_SLOTS = 1;

/** Settle the queue head: the model's own expectation of the queue advances. */
export const settleTraceHead = (model: TraceModel): Record<string, unknown> => {
  const expected = model.queue[0];
  expect(expected).toBeDefined();
  const head = model.link.admittedOutbound()[0] as Record<string, unknown>;
  expect(head).toEqual(expected);
  expect(model.link.settleOutbound(model.link.transport(), head, true)).toBe(true);
  model.queue.shift();
  model.settled += 1;
  model.coverage.add('settle');
  return head;
};

/**
 * §7.2: the node answers one applied image on its own space. The model builds
 * the whole record — tuple and slot — from the image it staged.
 */
export const expectTraceStateApplied = (
  model: TraceModel,
  image: TrunkAuthorityImage,
): Record<string, unknown> => {
  const head = image.records[0] as Record<string, unknown>;
  return {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: model.emitted,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: image.imageSha256,
  };
};

/** Queue one predicted record and spend its `s`, for an inbound-triggered emit. */
export const queueTraceEmission = (
  model: TraceModel,
  expected: Record<string, unknown>,
): void => {
  expect(expected.s).toBe(model.emitted);
  model.queue.push(expected);
  model.emitted += 1;
};

/** Termination as one alphabet event, committed by model and owner together. */
export const terminateTraceEvent = (model: TraceModel, code = 'bye', preAdmission = false): void => {
  model.link.terminate(code, {
    lifecycleToken: model.link.lifecycleToken(),
    ...(preAdmission ? { preAdmission: true } : {}),
  });
  terminateTraceModel(model, code, preAdmission);
};

/** Reconnect as one alphabet event: retire surfaces, replace the generation. */
export const reconnectTraceGeneration = (model: TraceModel): TrunkTransport => {
  model.retiredCapabilities.push(model.link.issueCapability({
    purpose: 'lifecycle', direction: model.direction,
  }));
  const stale = model.link.transport();
  model.link.beginGeneration(model.generation + 1, model.link.lifecycleToken());
  resetTraceGeneration(model, model.generation + 1);
  model.coverage.add('reconnect');
  return stale;
};

/**
 * §6/N3-1: a bounded port over the hop's own `s` space that leaves `reserved`
 * slots free right after the begin record. The image's records skip them, so a
 * probe dispatched mid-image takes exactly the reserved slot and no image
 * record is renumbered around it.
 */
const reservingPort = (firstS: number | TrunkSequencePort, reserved: number): TrunkSequencePort => {
  let next = typeof firstS === 'number' ? firstS : firstS.next();
  const generation = typeof firstS === 'number' ? 1 : firstS.generation();
  let taken = 0;
  return {
    next: () => {
      const s = next;
      next += 1;
      taken += 1;
      if (taken === 1) next += reserved;
      return s;
    },
    peek: () => next,
    observe: (s) => {
      if (s !== next) return false;
      next += 1;
      return true;
    },
    generation: () => generation,
  };
};

/** §7.2/B1: a spec copy sharing no container with its source, at any depth. */
const detachAuthoritySpec = (spec: TraceAuthoritySpec): TraceAuthoritySpec => ({
  revocations: spec.revocations.map((entry) => ({ ...entry })),
  grants: spec.grants.map((grant) => ({ ...grant, resourceKinds: [...grant.resourceKinds] })),
});

/**
 * §7.2: each sync attempt stages its own image contents. The begin counters
 * and the part chain are derived from that spec, and the model remembers the
 * spec it is staging so the applied authority is known once state.end lands.
 */
const buildImage = (
  model: TraceModel,
  firstS: number | TrunkSequencePort,
  reservedAfterBegin = 0,
): TrunkAuthorityImage => {
  const spec = traceAuthoritySpec(model.syncAttempt, model.role);
  model.syncAttempt += 1;
  // §7.2: entering a sync attempt resets the applied authority, so nothing
  // is granted until this image's end lands.
  model.committedAuthority = null;
  // §7.2/B1: the expectation is detached BEFORE the production builder runs,
  // and the builder receives its own separate containers, so a builder that
  // rewrites arrays or entries in place cannot reach the model's authority.
  const expected = detachAuthoritySpec(spec);
  const builderInput = detachAuthoritySpec(spec);
  const image = buildTrunkAuthorityImage({
    syncGeneration: model.nextSyncGeneration,
    stateRevision: model.nextRevision,
    revocations: builderInput.revocations,
    grants: builderInput.grants,
    firstS: reservedAfterBegin === 0 ? firstS : reservingPort(firstS, reservedAfterBegin),
  });
  if (!image.ok) throw new Error(`expected authority image: ${image.code}`);
  expect(image.records[0]).toMatchObject({
    t: 'state.begin',
    revocationCount: expected.revocations.length,
    grantCount: expected.grants.length,
    partCount: image.partCount,
  });
  expect(image.records).toHaveLength(2 + image.partCount);
  image.records.slice(1, -1).forEach((record, index) => {
    expect(record).toMatchObject({ t: 'state.part', part: index });
  });
  // §7.2/B1: complete authority contents, entry for entry, against the
  // detached expectation — counts alone cannot see a rewritten entry field.
  const entriesJson = (entries: readonly unknown[]): string[] =>
    entries.map((entry) => JSON.stringify(entry)).sort();
  const partEntries = (kind: string): unknown[] => image.records.slice(1, -1)
    .filter((record) => record.kind === kind)
    .flatMap((record) => record.entries as unknown[]);
  expect(entriesJson(partEntries('revocations'))).toEqual(entriesJson(expected.revocations));
  expect(entriesJson(partEntries('grants'))).toEqual(entriesJson(expected.grants));
  model.pendingAuthority = expected;
  // §6/N3-3: the image is recorded one record per step from here on.
  model.imagePartCount = image.partCount;
  model.imageCursor = 1;
  model.imageSteps = 0;
  return image;
};

/** §7.2: the image's end commits exactly the contents the model was staging. */
const commitAuthority = (model: TraceModel, image: TrunkAuthorityImage): void => {
  const head = image.records[0] as Record<string, unknown>;
  const spec = model.pendingAuthority;
  if (spec === null) throw new Error('no authority image was staging');
  model.committedAuthority = {
    spec,
    revision: head.stateRevision as number,
    syncGeneration: head.syncGeneration as number,
  };
  model.pendingAuthority = null;
};

const activeRecord = (model: TraceModel, image: TrunkAuthorityImage): Record<string, unknown> => {
  const head = image.records[0] as Record<string, unknown>;
  return {
    v: 1, t: 'state.active', ch: 0, s: model.inboundObserved,
    syncGeneration: head.syncGeneration, stateRevision: head.stateRevision,
    imageSha256: image.imageSha256,
  };
};

const finishActivation = (model: TraceModel): void => {
  model.phase = 'ACTIVE';
  model.deadlineAt = null;
  model.nextRevision += 1;
  model.nextSyncGeneration += 1;
  model.coverage.add('activation');
};

/**
 * §6/N3-3: one alphabet phase. A `oneRecord` phase dispatches exactly one link
 * record, and the harness asserts that count on every step, so a multi-part
 * image can never be batched into a single step. `whileMore` marks the phase
 * that must run once per remaining record of the staging image.
 */
export interface TraceStep {
  readonly run: () => void;
  readonly whileMore?: () => boolean;
  readonly oneRecord?: boolean;
}

export type TraceSteps = readonly TraceStep[];

/** §6/N3-3: one dispatched record per step. */
const recordStep = (run: () => void): TraceStep => ({ run, oneRecord: true });

/** §6/N3-3: one image record per step, repeated while the image has more. */
const repeatRecord = (run: () => void, whileMore: () => boolean): TraceStep => ({
  run, whileMore, oneRecord: true,
});

/** A phase that dispatches no admitted record of its own (a staging probe). */
const plainStep = (run: () => void): TraceStep => ({ run });

/** §6/N3-3: one drawable event between two synchronization records. */
export interface TraceInterlude {
  readonly run: () => void;
  /** Whether the event lands a record rather than probing a closed gate. */
  readonly operational: boolean;
}

/**
 * §6/N3-3: while an image is incomplete the trace interleaves real traffic,
 * never only an ineffective timer callback; outside an image the whole set is
 * drawable. `interleaved-sync` is claimed only by a record that landed while a
 * multi-record image was still incomplete.
 */
export const chooseTraceInterlude = (
  model: TraceModel,
  random: () => number,
  events: readonly TraceInterlude[],
): TraceInterlude => {
  if (model.pendingAuthority !== null) {
    const operational = events.filter((event) => event.operational);
    if (operational.length > 0) {
      return operational[Math.floor(random() * operational.length)] as TraceInterlude;
    }
  }
  return events[Math.floor(random() * events.length)] as TraceInterlude;
};

/**
 * §6/N3-3: the plan is a sequence of alphabet phases, each dispatching its own
 * record; the harness asserts the step crossed exactly one, and `after` runs
 * between two records of the same image.
 */
const runTracePhases = (
  model: TraceModel,
  steps: TraceSteps,
  step: (fn: () => void) => void,
  after: (phase: TraceStep) => void,
): void => {
  for (const phase of steps) {
    if (phase.whileMore !== undefined && !phase.whileMore()) continue;
    for (;;) {
      model.syncRecordsInStep = 0;
      step(phase.run);
      if (phase.oneRecord === true) expect(model.syncRecordsInStep).toBe(1);
      after(phase);
      if (phase.whileMore === undefined || !phase.whileMore()) break;
    }
  }
};

/** One plan run straight through, for specs that only need the lifecycle. */
export const runTraceSteps = (
  model: TraceModel,
  steps: TraceSteps,
  step: (fn: () => void) => void,
): void => runTracePhases(model, steps, step, () => undefined);

/**
 * §6/N3-3: one synchronization plan with one drawn interlude before the next
 * record of the image.
 */
export const runTraceInterleaved = (
  model: TraceModel,
  random: () => number,
  steps: TraceSteps,
  step: (fn: () => void) => void,
  interludes: () => TraceInterlude[],
): void => {
  runTracePhases(model, steps, step, () => {
    const chosen = chooseTraceInterlude(model, random, interludes());
    // §6/M3: coverage is witnessed AFTER the event runs, from the sequence
    // movement it actually caused — never from the declared flag alone. A
    // sync witness needs an admitted record (emitted or observed `s` moved)
    // while a multipart image (partCount > 1) was still incomplete; a
    // refresh witness needs the same admitted movement while refreshing
    // with an image pending. Each hop's mandatory list requires its own
    // witness, so a single-part or unadmitted interleave satisfies neither.
    const pendingBefore = model.pendingAuthority !== null;
    const multipartBefore = model.imagePartCount > 1;
    const incompleteBefore = pendingBefore && model.imageSteps < model.imagePartCount + 2;
    const refreshingBefore = model.phase === 'REFRESHING';
    const sequenceBefore = model.emitted + model.inboundObserved;
    step(chosen.run);
    const admitted = model.emitted + model.inboundObserved > sequenceBefore;
    if (chosen.operational && admitted && incompleteBefore && multipartBefore) {
      model.coverage.add('interleaved-sync');
    }
    if (chosen.operational && admitted && refreshingBefore && pendingBefore) {
      model.coverage.add('interleaved-refresh');
    }
  });
};

const countRecord = (model: TraceModel): void => {
  model.syncRecordsInStep += 1;
};

/** One admitted inbound record, counted for the per-step assertion. */
const inboundRecord = (
  model: TraceModel,
  record: Record<string, unknown>,
): Extract<ReturnType<TrunkLinkOwner['dispatchInbound']>, { ok: true }> => {
  const result = expectTraceInbound(model, record, { ok: true, observed: true });
  if (!result.ok) throw new Error(`expected inbound admission: ${String(record.t)}`);
  countRecord(model);
  return result;
};

/** One admitted outbound record, counted for the per-step assertion. */
const outboundRecord = (model: TraceModel, record: Record<string, unknown>): void => {
  expectTraceOutbound(model, outboundCapFor(model.link), withoutS(record));
  countRecord(model);
};

/** One record of the staging image: counted for the step and the image. */
const imageInbound = (
  model: TraceModel,
  record: Record<string, unknown>,
): Extract<ReturnType<TrunkLinkOwner['dispatchInbound']>, { ok: true }> => {
  const result = inboundRecord(model, record);
  model.imageSteps += 1;
  return result;
};

const imageOutbound = (model: TraceModel, record: Record<string, unknown>): void => {
  // §7.2/I11: the sender holds at most one state page in its outbound queue, so
  // every page already admitted is settled before the next one is sent. The
  // settlements are the trace's own, derived from its predicted queue.
  if (record.t === 'state.part') {
    while (model.queue.some((queued) => queued.t === 'state.part')) settleTraceHead(model);
  }
  outboundRecord(model, record);
  model.imageSteps += 1;
};

/**
 * §6/N3-3: the image's records and the steps that crossed them are one to one.
 * Checked before the final record, so a batched part or a skipped part shows
 * up as a count mismatch rather than as a silent multi-record step.
 */
const expectImageStepsOneToOne = (model: TraceModel, image: TrunkAuthorityImage): void => {
  expect(model.imageSteps).toBe(image.records.length - 1);
  expect(model.imageCursor).toBe(model.imagePartCount + 1);
};

/** Node-hop lifecycle as individual alphabet events: hello, auth, ready,
 * begin, one part per step, end (emitting state.applied), state.active. */
export const nodeHandshakeSteps = (model: TraceModel): TraceStep[] => {
  const { link } = model;
  let image: TrunkAuthorityImage | null = null;
  const arts = (): TrunkAuthorityImage => image as TrunkAuthorityImage;
  return [
    recordStep(() => {
      inboundRecord(model, trunkTestHello(model.inboundObserved));
      model.coverage.add('hello');
    }),
    recordStep(() => {
      outboundRecord(model, trunkTestAuth(link.attachment()));
      model.coverage.add('auth');
    }),
    recordStep(() => {
      inboundRecord(model, trunkTestReady(model.inboundObserved, model.generation));
      model.phase = 'INITIAL_SYNC';
      model.syncGeneration = model.nextSyncGeneration;
      model.deadlineAt = model.clock + TRACE_DEADLINE_MS;
      model.instanceNonce = TRUNK_TEST_NONCE;
      model.coverage.add('ready');
    }),
    recordStep(() => {
      image = buildImage(model, model.inboundObserved);
      imageInbound(model, arts().records[0] as Record<string, unknown>);
      model.authorityPending = true;
      model.coverage.add('state-begin');
    }),
    repeatRecord(() => {
      imageInbound(model, arts().records[model.imageCursor] as Record<string, unknown>);
      model.imageCursor += 1;
      model.coverage.add('state-part');
    }, () => model.imageCursor <= model.imagePartCount),
    recordStep(() => {
      const records = arts().records;
      expectImageStepsOneToOne(model, arts());
      const result = imageInbound(model, records[records.length - 1] as Record<string, unknown>);
      const applied = expectTraceStateApplied(model, arts());
      expect(result.emitted).toEqual([applied]);
      queueTraceEmission(model, applied);
      commitAuthority(model, arts());
      model.authorityPending = false;
      model.authorityActive = true;
      model.coverage.add('state-end');
    }),
    recordStep(() => {
      inboundRecord(model, activeRecord(model, arts()));
      installTraceCredit(model, 1);
      finishActivation(model);
    }),
  ];
};

/** App-hop lifecycle as individual alphabet events: hello, auth, ready,
 * begin, one part per step, end outbound, state.applied inbound, state.active. */
export const appHandshakeSteps = (
  model: TraceModel,
  authority: { revision: number },
): TraceStep[] => {
  const { link } = model;
  let image: TrunkAuthorityImage | null = null;
  const arts = (): TrunkAuthorityImage => image as TrunkAuthorityImage;
  return [
    recordStep(() => {
      outboundRecord(model, trunkTestHello(0));
      model.coverage.add('hello');
    }),
    recordStep(() => {
      inboundRecord(model, trunkTestAuth(link.attachment()));
      model.instanceNonce = TRUNK_TEST_NONCE;
      model.coverage.add('auth');
    }),
    recordStep(() => {
      outboundRecord(model, trunkTestReady(1, model.generation));
      model.phase = 'INITIAL_SYNC';
      model.syncGeneration = model.nextSyncGeneration;
      model.deadlineAt = model.clock + TRACE_DEADLINE_MS;
      model.instanceNonce = TRUNK_TEST_NONCE;
      model.coverage.add('ready');
    }),
    recordStep(() => {
      image = buildImage(model, model.emitted);
      imageOutbound(model, arts().records[0] as Record<string, unknown>);
      model.authorityPending = true;
      model.coverage.add('state-begin');
    }),
    repeatRecord(() => {
      imageOutbound(model, arts().records[model.imageCursor] as Record<string, unknown>);
      model.imageCursor += 1;
      model.coverage.add('state-part');
    }, () => model.imageCursor <= model.imagePartCount),
    recordStep(() => {
      const records = arts().records;
      expectImageStepsOneToOne(model, arts());
      imageOutbound(model, records[records.length - 1] as Record<string, unknown>);
      commitAuthority(model, arts());
      model.authorityPending = false;
      model.authorityActive = true;
      model.coverage.add('state-end');
    }),
    recordStep(() => {
      const head = arts().records[0] as Record<string, unknown>;
      inboundRecord(model, {
        v: 1, t: 'state.applied', ch: 0, s: model.inboundObserved,
        syncGeneration: head.syncGeneration, stateRevision: head.stateRevision,
        imageSha256: arts().imageSha256,
      });
      model.coverage.add('state-applied');
    }),
    recordStep(() => {
      authority.revision = model.nextRevision;
      outboundRecord(model, trunkTestActive(arts()));
      finishActivation(model);
    }),
  ];
};

/** Node-hop authority refresh as individual events, one image record per step;
 * credit and catalogue counters are untouched by construction (I6). */
export const nodeRefreshSteps = (model: TraceModel): TraceStep[] => {
  let image: TrunkAuthorityImage | null = null;
  const arts = (): TrunkAuthorityImage => image as TrunkAuthorityImage;
  return [
    recordStep(() => {
      image = buildImage(model, model.inboundObserved);
      imageInbound(model, arts().records[0] as Record<string, unknown>);
      model.phase = 'REFRESHING';
      model.syncGeneration = model.nextSyncGeneration;
      model.deadlineAt = model.clock + TRACE_DEADLINE_MS;
      model.authorityPending = true;
      model.authorityActive = false;
      model.coverage.add('refresh-begin');
    }),
    repeatRecord(() => {
      imageInbound(model, arts().records[model.imageCursor] as Record<string, unknown>);
      model.imageCursor += 1;
      model.coverage.add('refresh-part');
    }, () => model.imageCursor <= model.imagePartCount),
    recordStep(() => {
      const records = arts().records;
      expectImageStepsOneToOne(model, arts());
      const result = imageInbound(model, records[records.length - 1] as Record<string, unknown>);
      const applied = expectTraceStateApplied(model, arts());
      expect(result.emitted).toEqual([applied]);
      queueTraceEmission(model, applied);
      commitAuthority(model, arts());
      model.authorityPending = false;
      model.authorityActive = true;
      model.coverage.add('refresh-end');
    }),
    recordStep(() => {
      const revision = model.nextRevision;
      inboundRecord(model, activeRecord(model, arts()));
      if (model.propagationFence !== null && revision >= model.propagationFence) {
        model.propagationFence = null;
      }
      model.phase = 'ACTIVE';
      model.deadlineAt = null;
      model.nextRevision += 1;
      model.nextSyncGeneration += 1;
      model.coverage.add('refresh-complete');
    }),
  ];
};

/**
 * App-hop authority refresh as individual events, optionally with one refused
 * state.active (authority moved past the image) before it lands, and optionally
 * with a propagation probe answered while the image is still staging (N3-1).
 */
export const appRefreshSteps = (
  model: TraceModel,
  authority: { revision: number },
  failActiveOnce: boolean,
  stagingProbe?: TracePropagationFields,
): TraceStep[] => {
  const { link } = model;
  let image: TrunkAuthorityImage | null = null;
  const arts = (): TrunkAuthorityImage => image as TrunkAuthorityImage;
  const reserved = stagingProbe === undefined ? 0 : STAGING_PROBE_SLOTS;
  const steps: TraceStep[] = [
    recordStep(() => {
      image = buildImage(model, model.emitted, reserved);
      imageOutbound(model, arts().records[0] as Record<string, unknown>);
      model.phase = 'REFRESHING';
      model.syncGeneration = model.nextSyncGeneration;
      model.deadlineAt = model.clock + TRACE_DEADLINE_MS;
      model.authorityPending = true;
      model.authorityActive = false;
      model.coverage.add('refresh-begin');
    }),
  ];
  if (stagingProbe !== undefined) {
    steps.push(plainStep(() => {
      expectStagedPropagation(model, stagingProbe, `x-${model.generation}-staged-${model.syncAttempt}`);
    }));
  }
  steps.push(
    repeatRecord(() => {
      imageOutbound(model, arts().records[model.imageCursor] as Record<string, unknown>);
      model.imageCursor += 1;
      model.coverage.add('refresh-part');
    }, () => model.imageCursor <= model.imagePartCount),
    recordStep(() => {
      const records = arts().records;
      expectImageStepsOneToOne(model, arts());
      imageOutbound(model, records[records.length - 1] as Record<string, unknown>);
      commitAuthority(model, arts());
      model.authorityPending = false;
      model.authorityActive = true;
      model.coverage.add('refresh-end');
    }),
    recordStep(() => {
      const head = arts().records[0] as Record<string, unknown>;
      inboundRecord(model, {
        v: 1, t: 'state.applied', ch: 0, s: model.inboundObserved,
        syncGeneration: head.syncGeneration, stateRevision: head.stateRevision,
        imageSha256: arts().imageSha256,
      });
      model.coverage.add('refresh-applied');
    }),
  );
  if (failActiveOnce) {
    steps.push(plainStep(() => {
      authority.revision = model.nextRevision + 1;
      expectTraceOutboundRefusal(
        model, outboundCapFor(link), withoutS(trunkTestActive(arts())), 'authority-revision-changed',
      );
      model.coverage.add('refused-active');
      authority.revision = model.nextRevision;
    }));
  }
  steps.push(recordStep(() => {
    authority.revision = model.nextRevision;
    outboundRecord(model, trunkTestActive(arts()));
    model.phase = 'ACTIVE';
    model.deadlineAt = null;
    model.nextRevision += 1;
    model.nextSyncGeneration += 1;
    model.coverage.add('refresh-complete');
  }));
  return steps;
};
