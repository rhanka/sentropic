// WET-2.2 trunk v1 — bounded authority synchronization (§7.3 rule 3, §7.7 Suite 6).
//
// A new link starts at `syncGeneration = 1`; every replacement image on that
// link uses the next generation. The sender reads one consistent full image at
// a durable, monotonic, nonnegative safe-integer `stateRevision`, then streams
// revocations sorted by ASCII `instanceId` followed by effective grants sorted
// by ASCII `(fromMeshId, fromTenantId)`. Each `state.part` carries 1..16 entries
// of a single kind with contiguous zero-based part indexes, full pages except
// the last of each kind, and no empty pages. The image is bounded: 4 096
// revocations, 256 grants, 272 parts, 384 JCS bytes per entry, 512 including
// delimiters, 6 656 JCS bytes per part, and the 8 192-byte wire guard on every
// state record. The receiver validates everything and applies atomically at
// `state.end` only.
import {
  canonicalJcs, compareAsciiBytes, jcsByteLength, sha256Hex, TRUNK_CATALOGUE_RECORD_MAX_BYTES,
  TRUNK_PROTOCOL_VERSION, type TrunkCodecError,
} from './jcs-codec.js';

export const TRUNK_STATE_MAX_REVOCATIONS = 4_096;
export const TRUNK_STATE_MAX_GRANTS = 256;
export const TRUNK_STATE_MAX_PARTS = 272;
export const TRUNK_STATE_ENTRIES_PER_PART = 16;
export const TRUNK_STATE_ENTRY_MAX_BYTES = 384;
export const TRUNK_STATE_ENVELOPE_MAX_BYTES = 512;
export const TRUNK_STATE_PART_MAX_BYTES = 6_656;
export const TRUNK_STATE_RECORD_MAX_BYTES = TRUNK_CATALOGUE_RECORD_MAX_BYTES;
export const TRUNK_STATE_ACTIVATION_DEADLINE_MS = 15_000;
export const TRUNK_STATE_MAX_RESOURCE_KINDS = 8;
export const TRUNK_STATE_INSTANCE_ID_MAX_BYTES = 36;
export const TRUNK_STATE_MESH_ID_MAX_BYTES = 64;
export const TRUNK_STATE_RESOURCE_KIND_MAX_BYTES = 16;

/** Exact clause-4 actor enum. */
export const TRUNK_STATE_REVOKED_BY = ['owner', 'admin', 'node', 'system'] as const;
export type TrunkStateRevokedBy = (typeof TRUNK_STATE_REVOKED_BY)[number];

export interface TrunkStateRevocation {
  readonly instanceId: string;
  /** 24-byte UTC timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`). */
  readonly revokedAt: string;
  readonly revokedBy: TrunkStateRevokedBy;
}

export interface TrunkStateGrant {
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKinds: readonly string[];
}

export interface TrunkStateImage {
  readonly stateRevision: number;
  readonly revocations: readonly TrunkStateRevocation[];
  readonly grants: readonly TrunkStateGrant[];
}

export interface TrunkStateBegin {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'state.begin';
  readonly ch: 0;
  readonly s: number;
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly revocationCount: number;
  readonly grantCount: number;
  readonly partCount: number;
}

export interface TrunkStatePart {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'state.part';
  readonly ch: 0;
  readonly s: number;
  readonly syncGeneration: number;
  readonly part: number;
  readonly kind: 'revocations' | 'grants';
  readonly entries: readonly (TrunkStateRevocation | TrunkStateGrant)[];
}

export interface TrunkStateEnd {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'state.end';
  readonly ch: 0;
  readonly s: number;
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly partCount: number;
  readonly imageSha256: string;
}

export interface TrunkStateAck {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'state.applied' | 'state.active';
  readonly ch: 0;
  readonly s: number;
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly imageSha256: string;
}

export type TrunkStateRecord = TrunkStateBegin | TrunkStatePart | TrunkStateEnd | TrunkStateAck;

export type TrunkStateSyncError =
  | 'sync-state-invalid' | 'sync-generation-invalid' | 'sync-revision-stale'
  | 'sync-count-invalid' | 'sync-part-out-of-order' | 'sync-order-invalid'
  | 'sync-duplicate-entry' | 'sync-digest-mismatch' | 'sync-deadline-exceeded'
  | 'sync-not-active' | 'sync-quota-exceeded' | 'sync-record-too-large';

const ASCII_SAFE = /^[\x20-\x7e]+$/;

const asciiBytes = (value: string): number => value.length;

const requireAscii = (label: string, value: unknown, maxBytes: number): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes || !ASCII_SAFE.test(value)) {
    throw new Error(`sync-state-invalid: ${label}`);
  }
  return value;
};

/** 24-byte UTC timestamp: `YYYY-MM-DDTHH:MM:SS.sssZ`. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function sanitizeRevocation(entry: TrunkStateRevocation): TrunkStateRevocation {
  const instanceId = requireAscii('instanceId', entry.instanceId, TRUNK_STATE_INSTANCE_ID_MAX_BYTES);
  if (typeof entry.revokedAt !== 'string' || entry.revokedAt.length !== 24 || !TIMESTAMP.test(entry.revokedAt)) {
    throw new Error('sync-state-invalid: revokedAt');
  }
  const revokedBy = TRUNK_STATE_REVOKED_BY.find((actor) => actor === entry.revokedBy);
  if (revokedBy === undefined) throw new Error('sync-state-invalid: revokedBy');
  return Object.freeze({ instanceId, revokedAt: entry.revokedAt, revokedBy });
}

export function sanitizeGrant(entry: TrunkStateGrant): TrunkStateGrant {
  const fromMeshId = requireAscii('fromMeshId', entry.fromMeshId, TRUNK_STATE_MESH_ID_MAX_BYTES);
  const fromTenantId = requireAscii('fromTenantId', entry.fromTenantId, TRUNK_STATE_MESH_ID_MAX_BYTES);
  if (!Array.isArray(entry.resourceKinds) || entry.resourceKinds.length === 0
    || entry.resourceKinds.length > TRUNK_STATE_MAX_RESOURCE_KINDS) {
    throw new Error('sync-state-invalid: resourceKinds');
  }
  const kinds = entry.resourceKinds.map((kind) => requireAscii('resourceKind', kind, TRUNK_STATE_RESOURCE_KIND_MAX_BYTES));
  // Sorted and distinct, per the published schema.
  for (let index = 1; index < kinds.length; index += 1) {
    if (compareAsciiBytes(kinds[index - 1] as string, kinds[index] as string) >= 0) {
      throw new Error('sync-state-invalid: resourceKinds');
    }
  }
  return Object.freeze({ fromMeshId, fromTenantId, resourceKinds: Object.freeze(kinds) });
}

const assertEntryBound = (entry: unknown): void => {
  if (jcsByteLength(entry) > TRUNK_STATE_ENTRY_MAX_BYTES) throw new Error('sync-state-invalid: entry');
};

/** Canonical `imageSha256` over the ordered entry stream, not over the paging. */
export function computeStateImageSha256(image: TrunkStateImage): string {
  return sha256Hex(new TextEncoder().encode(canonicalJcs({
    stateRevision: image.stateRevision,
    revocations: image.revocations,
    grants: image.grants,
  })));
}

export interface TrunkStatePageOptions {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  /** First link sequence number for this image, in page order. */
  readonly firstSeq: number;
}

export type TrunkStatePageResult =
  | { readonly ok: true; readonly records: readonly TrunkStateRecord[]; readonly imageSha256: string }
  | { readonly ok: false; readonly code: TrunkStateSyncError };

/**
 * Projects one bounded image into `state.begin` + `state.part`* + `state.end`.
 * Over-quota images are refused without emitting any record.
 */
export function pageStateImage(image: TrunkStateImage, options: TrunkStatePageOptions): TrunkStatePageResult {
  if (!Number.isSafeInteger(options.stateRevision) || options.stateRevision < 0) {
    return { ok: false, code: 'sync-revision-stale' };
  }
  if (!Number.isSafeInteger(options.syncGeneration) || options.syncGeneration < 1) {
    return { ok: false, code: 'sync-generation-invalid' };
  }
  if (image.revocations.length > TRUNK_STATE_MAX_REVOCATIONS || image.grants.length > TRUNK_STATE_MAX_GRANTS) {
    return { ok: false, code: 'sync-quota-exceeded' };
  }
  let revocations: readonly TrunkStateRevocation[];
  let grants: readonly TrunkStateGrant[];
  try {
    revocations = Object.freeze(image.revocations.map(sanitizeRevocation));
    grants = Object.freeze(image.grants.map(sanitizeGrant));
    revocations.forEach(assertEntryBound);
    grants.forEach(assertEntryBound);
  } catch {
    return { ok: false, code: 'sync-state-invalid' };
  }
  // Canonical order and uniqueness are the sender's obligation; refuse to emit otherwise.
  for (let index = 1; index < revocations.length; index += 1) {
    if (compareAsciiBytes(revocations[index - 1]!.instanceId, revocations[index]!.instanceId) >= 0) {
      return { ok: false, code: 'sync-order-invalid' };
    }
  }
  for (let index = 1; index < grants.length; index += 1) {
    const key = (entry: TrunkStateGrant): string => `${entry.fromMeshId}\u0000${entry.fromTenantId}`;
    if (compareAsciiBytes(key(grants[index - 1]!), key(grants[index]!)) >= 0) {
      return { ok: false, code: 'sync-order-invalid' };
    }
  }

  const partCount = Math.ceil(revocations.length / TRUNK_STATE_ENTRIES_PER_PART)
    + Math.ceil(grants.length / TRUNK_STATE_ENTRIES_PER_PART);
  if (partCount > TRUNK_STATE_MAX_PARTS) return { ok: false, code: 'sync-quota-exceeded' };

  const records: TrunkStateRecord[] = [];
  let seq = options.firstSeq;
  records.push(Object.freeze({
    v: TRUNK_PROTOCOL_VERSION, t: 'state.begin' as const, ch: 0 as const, s: seq,
    syncGeneration: options.syncGeneration, stateRevision: options.stateRevision,
    revocationCount: revocations.length, grantCount: grants.length, partCount,
  }));
  seq += 1;
  let part = 0;
  for (const [kind, entries] of [['revocations', revocations], ['grants', grants]] as const) {
    for (let offset = 0; offset < entries.length; offset += TRUNK_STATE_ENTRIES_PER_PART) {
      const page = Object.freeze(entries.slice(offset, offset + TRUNK_STATE_ENTRIES_PER_PART));
      const record: TrunkStatePart = Object.freeze({
        v: TRUNK_PROTOCOL_VERSION, t: 'state.part' as const, ch: 0 as const, s: seq,
        syncGeneration: options.syncGeneration, part, kind, entries: page,
      });
      if (jcsByteLength(record) > TRUNK_STATE_PART_MAX_BYTES) return { ok: false, code: 'sync-record-too-large' };
      records.push(record);
      part += 1;
      seq += 1;
    }
  }
  const imageSha256 = computeStateImageSha256({ stateRevision: options.stateRevision, revocations, grants });
  records.push(Object.freeze({
    v: TRUNK_PROTOCOL_VERSION, t: 'state.end' as const, ch: 0 as const, s: seq,
    syncGeneration: options.syncGeneration, stateRevision: options.stateRevision, partCount, imageSha256,
  }));
  return { ok: true, records: Object.freeze(records), imageSha256 };
}

export interface TrunkStateReceiverOptions {
  readonly expectedSyncGeneration: number;
  /** Highest already-applied revision; images at or below it are stale. */
  readonly appliedRevision: number;
  /** Current authority revision, when the receiver can read it (drives `state.active` fence). */
  readonly currentRevision?: number;
}

export interface TrunkStateReceiverState {
  readonly syncGeneration: number;
  readonly appliedRevision: number;
  readonly staged: readonly TrunkStatePart[];
  readonly begun?: TrunkStateBegin;
  readonly activeRevision?: number;
  readonly activeImageSha256?: string;
}

export type TrunkStateReceiveResult =
  | { readonly ok: true; readonly state: TrunkStateReceiverState; readonly applied?: TrunkStateImage; readonly ack?: TrunkStateAck }
  | { readonly ok: false; readonly code: TrunkStateSyncError; readonly state: TrunkStateReceiverState; readonly closeConnection: true };

export function createTrunkStateReceiver(options: TrunkStateReceiverOptions): TrunkStateReceiverState {
  return Object.freeze({
    syncGeneration: options.expectedSyncGeneration,
    appliedRevision: options.appliedRevision,
    staged: Object.freeze([] as TrunkStatePart[]),
  });
}

const fail = (state: TrunkStateReceiverState, code: TrunkStateSyncError): TrunkStateReceiveResult => ({
  ok: false, code, state: Object.freeze({ ...state, staged: Object.freeze([] as TrunkStatePart[]) }), closeConnection: true,
});

/**
 * Validates sequence, generation, counts, sizes, canonical order, uniqueness
 * and digest, then applies the image atomically at `state.end`. Any failure
 * discards staging and fails closed. Watch, catalogue, terminal, instance
 * binding and propagation stay closed until `state.active`.
 */
export function receiveTrunkStateRecord(
  state: TrunkStateReceiverState,
  record: TrunkStateRecord,
): TrunkStateReceiveResult {
  if (jcsByteLength(record) > TRUNK_STATE_RECORD_MAX_BYTES) return fail(state, 'sync-record-too-large');
  if (record.syncGeneration !== state.syncGeneration) return fail(state, 'sync-generation-invalid');

  if (record.t === 'state.begin') {
    if (record.stateRevision <= state.appliedRevision) return fail(state, 'sync-revision-stale');
    if (record.revocationCount > TRUNK_STATE_MAX_REVOCATIONS || record.grantCount > TRUNK_STATE_MAX_GRANTS) {
      return fail(state, 'sync-quota-exceeded');
    }
    const expectedParts = Math.ceil(record.revocationCount / TRUNK_STATE_ENTRIES_PER_PART)
      + Math.ceil(record.grantCount / TRUNK_STATE_ENTRIES_PER_PART);
    if (record.partCount !== expectedParts || expectedParts > TRUNK_STATE_MAX_PARTS) return fail(state, 'sync-count-invalid');
    return {
      ok: true,
      state: Object.freeze({ ...state, staged: Object.freeze([] as TrunkStatePart[]), begun: record }),
    };
  }

  if (record.t === 'state.part') {
    const begun = state.begun;
    if (!begun) return fail(state, 'sync-part-out-of-order');
    if (record.part !== state.staged.length) return fail(state, 'sync-part-out-of-order');
    if (record.entries.length === 0 || record.entries.length > TRUNK_STATE_ENTRIES_PER_PART) {
      return fail(state, 'sync-count-invalid');
    }
    for (const entry of record.entries) {
      // The kind must match the entry's own shape.
      if (record.kind === 'revocations' && !('instanceId' in entry)) return fail(state, 'sync-state-invalid');
      if (record.kind === 'grants' && !('fromMeshId' in entry)) return fail(state, 'sync-state-invalid');
      if (jcsByteLength(entry) > TRUNK_STATE_ENTRY_MAX_BYTES) return fail(state, 'sync-state-invalid');
    }
    if (jcsByteLength(record) > TRUNK_STATE_PART_MAX_BYTES) return fail(state, 'sync-record-too-large');
    const staged = Object.freeze([...state.staged, record]);
    // Full pages except the last of each kind; revocations first, grants after.
    const kinds = staged.map((entry) => entry.kind);
    const firstGrant = kinds.indexOf('grants');
    if (firstGrant !== -1 && kinds.lastIndexOf('revocations') > firstGrant) return fail(state, 'sync-order-invalid');
    return { ok: true, state: Object.freeze({ ...state, staged }) };
  }

  if (record.t === 'state.end') {
    const begun = state.begun;
    if (!begun) return fail(state, 'sync-part-out-of-order');
    if (record.partCount !== begun.partCount || state.staged.length !== begun.partCount) {
      return fail(state, 'sync-count-invalid');
    }
    const revocations: TrunkStateRevocation[] = [];
    const grants: TrunkStateGrant[] = [];
    for (const part of state.staged) {
      for (const entry of part.entries) {
        if (part.kind === 'revocations') revocations.push(entry as TrunkStateRevocation);
        else grants.push(entry as TrunkStateGrant);
      }
    }
    if (revocations.length > begun.revocationCount || grants.length > begun.grantCount) {
      return fail(state, 'sync-count-invalid');
    }
    if (revocations.length !== begun.revocationCount || grants.length !== begun.grantCount) {
      return fail(state, 'sync-count-invalid');
    }
    const image: TrunkStateImage = Object.freeze({
      stateRevision: begun.stateRevision,
      revocations: Object.freeze(revocations),
      grants: Object.freeze(grants),
    });
    if (computeStateImageSha256(image) !== record.imageSha256) return fail(state, 'sync-digest-mismatch');
    const applied: TrunkStateReceiverState = Object.freeze({
      syncGeneration: state.syncGeneration,
      appliedRevision: record.stateRevision,
      staged: Object.freeze([] as TrunkStatePart[]),
      activeRevision: record.stateRevision,
      activeImageSha256: record.imageSha256,
    });
    const ack: TrunkStateAck = Object.freeze({
      v: TRUNK_PROTOCOL_VERSION, t: 'state.applied' as const, ch: 0 as const, s: record.s + 1,
      syncGeneration: record.syncGeneration, stateRevision: record.stateRevision, imageSha256: record.imageSha256,
    });
    return { ok: true, state: applied, applied: image, ack };
  }

  // `state.applied` / `state.active` on a sender-side receiver carry no staging.
  return { ok: true, state };
}

/**
 * Node-side activation order: only `state.applied` may follow a successful
 * end, and `state.active` follows only when current authority still matches.
 * A revision that moved in flight restarts from a fresh generation.
 */
export function activateTrunkState(
  state: TrunkStateReceiverState,
  ack: TrunkStateAck,
  options: { readonly currentRevision: number; readonly nowMs: number; readonly readyAtMs: number },
): { readonly ok: true; readonly state: TrunkStateReceiverState } | { readonly ok: false; readonly code: TrunkStateSyncError } {
  if (ack.t !== 'state.applied') return { ok: false, code: 'sync-state-invalid' };
  if (state.activeRevision === undefined || ack.stateRevision !== state.activeRevision
    || ack.imageSha256 !== state.activeImageSha256) {
    return { ok: false, code: 'sync-state-invalid' };
  }
  if (options.nowMs - options.readyAtMs > TRUNK_STATE_ACTIVATION_DEADLINE_MS) {
    return { ok: false, code: 'sync-deadline-exceeded' };
  }
  if (options.currentRevision !== state.activeRevision) return { ok: false, code: 'sync-revision-stale' };
  return { ok: true, state };
}

/** True while the attachment may emit sync and connection-maintenance records only. */
export function isTrunkStateActive(state: TrunkStateReceiverState): boolean {
  return state.activeRevision !== undefined;
}

export type { TrunkCodecError };
