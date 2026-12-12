// Trunk protocol v1 authority synchronization (SPEC_EVOL_REMOTE_FASTLANE
// .md §7.2, §7.7 Suites 1 and 6): the bounded state image — revocations
// sorted by instanceId then grants sorted by (fromMeshId, fromTenantId),
// 16 entries per part, contiguous zero-based part indexes with full pages
// except the last of each kind, quotas of 4096 revocations / 256 grants /
// 272 parts, SHA-256 image digest over the concatenated JCS of the begin
// and ordered part records — plus receiver staging that validates
// sequence, generation, counts, canonical order, uniqueness, digest and
// monotonic authority, fails closed with sync-state-invalid, applies the
// image atomically at its end and grants no authority from a stale or
// incomplete image.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import { validateTrunkRecord } from './records.js';
import { takeTrunkS, type TrunkSInput } from './seq.js';

export const TRUNK_STATE_MAX_REVOCATIONS = 4096;
export const TRUNK_STATE_MAX_GRANTS = 256;
export const TRUNK_STATE_MAX_PARTS = 272;
export const TRUNK_STATE_PART_MAX_ENTRIES = 16;

export interface TrunkRevocationEntry {
  readonly instanceId: string;
  readonly revokedAt: string;
  readonly revokedBy: string;
}

export interface TrunkGrantEntry {
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKinds: readonly string[];
}

export interface TrunkAuthorityImageInput {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly revocations: readonly TrunkRevocationEntry[];
  readonly grants: readonly TrunkGrantEntry[];
  /** First link-wide `s` of the image (§7.1): explicit, never defaulted. */
  readonly firstS: TrunkSInput;
}

export interface TrunkAuthorityImage {
  readonly records: Record<string, unknown>[];
  readonly partCount: number;
  readonly imageSha256: string;
}

export type TrunkAuthorityImageBuild =
  | ({ ok: true } & TrunkAuthorityImage)
  | { ok: false; code: 'sync-state-too-large' | 'sync-state-invalid' };

const jcsBytes = (value: unknown): Buffer => Buffer.from(jcsCanonicalize(value), 'utf8');

const sortedRevocations = (entries: readonly TrunkRevocationEntry[]): TrunkRevocationEntry[] =>
  [...entries].sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));

const sortedGrants = (entries: readonly TrunkGrantEntry[]): TrunkGrantEntry[] =>
  [...entries].sort((a, b) =>
    a.fromMeshId < b.fromMeshId
      ? -1
      : a.fromMeshId > b.fromMeshId
        ? 1
        : a.fromTenantId < b.fromTenantId
          ? -1
          : a.fromTenantId > b.fromTenantId
            ? 1
            : 0,
  );

const strictlyAscending = (values: string[]): boolean => {
  for (let i = 1; i < values.length; i += 1) {
    if (!(values[i - 1]! < values[i]!)) return false;
  }
  return true;
};

export function buildTrunkAuthorityImage(input: TrunkAuthorityImageInput): TrunkAuthorityImageBuild {
  if (input.firstS === undefined) {
    throw new TypeError('trunk authority image requires an explicit firstS (§7.1)');
  }
  const revocations = sortedRevocations(input.revocations);
  const grants = sortedGrants(input.grants);
  const revocationParts = Math.ceil(revocations.length / TRUNK_STATE_PART_MAX_ENTRIES);
  const grantParts = Math.ceil(grants.length / TRUNK_STATE_PART_MAX_ENTRIES);
  const partCount = revocationParts + grantParts;
  if (
    revocations.length > TRUNK_STATE_MAX_REVOCATIONS
    || grants.length > TRUNK_STATE_MAX_GRANTS
    || partCount > TRUNK_STATE_MAX_PARTS
  ) {
    return { ok: false, code: 'sync-state-too-large' };
  }
  if (
    !strictlyAscending(revocations.map((entry) => entry.instanceId))
    || !strictlyAscending(grants.map((entry) => `${entry.fromMeshId}\u0000${entry.fromTenantId}`))
  ) {
    return { ok: false, code: 'sync-state-invalid' };
  }

  const sequencer = typeof input.firstS === 'object' ? input.firstS : null;
  const s = takeTrunkS(input.firstS);
  const begin: Record<string, unknown> = {
    v: 1,
    t: 'state.begin',
    ch: 0,
    s,
    syncGeneration: input.syncGeneration,
    stateRevision: input.stateRevision,
    revocationCount: revocations.length,
    grantCount: grants.length,
    partCount,
  };
  const records: Record<string, unknown>[] = [begin];
  let partIndex = 0;
  const emit = (kind: 'revocations' | 'grants', entries: readonly unknown[]): void => {
    for (let start = 0; start < entries.length; start += TRUNK_STATE_PART_MAX_ENTRIES) {
      const chunk = entries.slice(start, start + TRUNK_STATE_PART_MAX_ENTRIES);
      const part: Record<string, unknown> = {
        v: 1,
        t: 'state.part',
        ch: 0,
        s: sequencer ? sequencer.next() : s + 1 + partIndex,
        syncGeneration: input.syncGeneration,
        part: partIndex,
        kind,
        entries: chunk,
      };
      records.push(part);
      partIndex += 1;
    }
  };
  emit('revocations', revocations);
  emit('grants', grants);

  const hash = createHash('sha256');
  for (const record of records) hash.update(jcsBytes(record));
  const imageSha256 = hash.digest('hex');
  const end: Record<string, unknown> = {
    v: 1,
    t: 'state.end',
    ch: 0,
    s: sequencer ? sequencer.next() : s + 1 + partCount,
    syncGeneration: input.syncGeneration,
    stateRevision: input.stateRevision,
    partCount,
    imageSha256,
  };
  records.push(end);
  for (const record of records) {
    if (!validateTrunkRecord(record).ok) return { ok: false, code: 'sync-state-invalid' };
  }
  return { ok: true, records, partCount, imageSha256 };
}

export interface TrunkAppliedAuthority {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly imageSha256: string;
  readonly revocations: readonly TrunkRevocationEntry[];
  readonly grants: readonly TrunkGrantEntry[];
}

/**
 * §2.1: the activation gate is a derived predicate supplied by the link
 * owner, never an independently writable flag a surface may flip.
 */
export interface TrunkActivationPredicate {
  assertOpen(): { ok: true } | { ok: false; code: 'sync-state-invalid' };
}

export type TrunkAuthorityStageResult = { ok: true } | { ok: false; code: 'sync-state-invalid' };

export interface TrunkAuthorityStaging {
  stage(record: unknown): TrunkAuthorityStageResult;
  /**
   * Non-mutating `state.begin` admission check, mirroring `stageBegin`:
   * the link owner validates a successor attempt against it before it
   * resets staging or commits any lifecycle transition (review F6/F7).
   */
  peekBegin(record: unknown): TrunkAuthorityStageResult;
  /** True while an incomplete image is staged inside this staging. */
  hasPending(): boolean;
  appliedRevision(): number | null;
  activeGeneration(): number | null;
  activeImage(): TrunkAppliedAuthority | null;
  isInstanceRevoked(instanceId: string): boolean;
  instanceActAllowed(instanceId: string): boolean;
  reset(): void;
}

export interface TrunkAuthorityStagingOptions {
  /**
   * §7.2: mandatory — no instance acts until the link owner's activation
   * predicate opens at state.active. The owner supplies the predicate; a
   * bounded algorithm never owns an activation flag of its own (§2.1).
   */
  readonly activationGate: TrunkActivationPredicate;
  /** Outbound refusal leaves the last admitted attempt available for retry. */
  readonly preservePendingOnRefusal?: boolean;
}

interface PendingImage {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly revocationCount: number;
  readonly grantCount: number;
  readonly partCount: number;
  readonly revocationParts: number;
  nextPart: number;
  revocations: TrunkRevocationEntry[];
  grants: TrunkGrantEntry[];
  hash: ReturnType<typeof createHash>;
  lastRevocationId: string | null;
  lastGrantKey: string | null;
}

const partsFor = (count: number, perPart: number): number => Math.ceil(count / perPart);

export function createTrunkAuthorityStaging(options: TrunkAuthorityStagingOptions): TrunkAuthorityStaging {
  if (!options?.activationGate) {
    throw new TypeError('trunk authority staging requires the trunk activation gate (§7.2)');
  }
  let pending: PendingImage | null = null;
  let applied: TrunkAppliedAuthority | null = null;
  // Durable revision high-water mark: survives reset() so revision
  // monotonicity holds across links, while syncGeneration is scoped to
  // one connection generation and restarts at 1 on a new link (§7.2).
  let revisionFloor: number | null = null;
  let floorHash: string | null = null;

  const invalid = (): TrunkAuthorityStageResult => {
    if (!options.preservePendingOnRefusal) pending = null;
    return { ok: false, code: 'sync-state-invalid' };
  };

  // Generation monotonicity is scoped to this link: reset() clears the
  // applied image, so generation 1 of a new link is accepted. Revision
  // monotonicity is enforced at end against the durable floor.
  const beginCountsValid = (record: Record<string, unknown>): boolean => {
    const revocationCount = record.revocationCount as number;
    const grantCount = record.grantCount as number;
    const partCount = record.partCount as number;
    return partCount === partsFor(revocationCount, TRUNK_STATE_PART_MAX_ENTRIES) + partsFor(grantCount, TRUNK_STATE_PART_MAX_ENTRIES);
  };

  const peekBegin = (record: unknown): TrunkAuthorityStageResult => {
    if (!validateTrunkRecord(record).ok) return { ok: false, code: 'sync-state-invalid' };
    const begin = record as Record<string, unknown>;
    if ((begin.t as string) !== 'state.begin') return { ok: false, code: 'sync-state-invalid' };
    const generation = begin.syncGeneration as number;
    if (applied && generation <= applied.syncGeneration) return { ok: false, code: 'sync-state-invalid' };
    if (pending && generation <= pending.syncGeneration) return { ok: false, code: 'sync-state-invalid' };
    if (!beginCountsValid(begin)) return { ok: false, code: 'sync-state-invalid' };
    return { ok: true };
  };

  const stageBegin = (record: Record<string, unknown>): TrunkAuthorityStageResult => {
    const generation = record.syncGeneration as number;
    if (applied && generation <= applied.syncGeneration) return invalid();
    if (pending && generation <= pending.syncGeneration) return invalid();
    const revocationCount = record.revocationCount as number;
    const grantCount = record.grantCount as number;
    const partCount = record.partCount as number;
    if (!beginCountsValid(record)) {
      return invalid();
    }
    const hash = createHash('sha256');
    hash.update(jcsBytes(record));
    pending = {
      syncGeneration: generation,
      stateRevision: record.stateRevision as number,
      revocationCount,
      grantCount,
      partCount,
      revocationParts: partsFor(revocationCount, TRUNK_STATE_PART_MAX_ENTRIES),
      nextPart: 0,
      revocations: [],
      grants: [],
      hash,
      lastRevocationId: null,
      lastGrantKey: null,
    };
    return { ok: true };
  };

  const stagePart = (record: Record<string, unknown>): TrunkAuthorityStageResult => {
    if (!pending) return invalid();
    const image = pending;
    if (record.syncGeneration !== image.syncGeneration) return invalid();
    if (record.part !== image.nextPart) return invalid();
    const kind = record.kind as 'revocations' | 'grants';
    const expectedKind = image.nextPart < image.revocationParts ? 'revocations' : 'grants';
    if (kind !== expectedKind) return invalid();
    const entries = record.entries as unknown[];
    const isLastOfKind = kind === 'revocations'
      ? image.nextPart === image.revocationParts - 1
      : image.nextPart === image.partCount - 1;
    if (entries.length > TRUNK_STATE_PART_MAX_ENTRIES || (!isLastOfKind && entries.length !== TRUNK_STATE_PART_MAX_ENTRIES)) {
      return invalid();
    }
    if (kind === 'revocations') {
      const ids = (entries as TrunkRevocationEntry[]).map((entry) => entry.instanceId);
      if (!strictlyAscending(ids)) return invalid();
      // Canonical order and uniqueness hold across the complete image, not
      // only inside one part: each part continues past the previous one.
      if (image.lastRevocationId !== null && !(image.lastRevocationId < ids[0]!)) return invalid();
      image.lastRevocationId = ids[ids.length - 1]!;
      image.revocations.push(...(entries as TrunkRevocationEntry[]));
    } else {
      const keys = (entries as TrunkGrantEntry[]).map((entry) => `${entry.fromMeshId}\u0000${entry.fromTenantId}`);
      if (!strictlyAscending(keys)) return invalid();
      if (image.lastGrantKey !== null && !(image.lastGrantKey < keys[0]!)) return invalid();
      image.lastGrantKey = keys[keys.length - 1]!;
      image.grants.push(...(entries as TrunkGrantEntry[]));
    }
    image.hash.update(jcsBytes(record));
    image.nextPart += 1;
    return { ok: true };
  };

  const stageEnd = (record: Record<string, unknown>): TrunkAuthorityStageResult => {
    if (!pending) return invalid();
    const image = pending;
    if (record.syncGeneration !== image.syncGeneration) return invalid();
    if (record.stateRevision !== image.stateRevision) return invalid();
    if (record.partCount !== image.partCount || image.nextPart !== image.partCount) return invalid();
    if (image.revocations.length !== image.revocationCount || image.grants.length !== image.grantCount) {
      return invalid();
    }
    const imageSha256 = image.hash.copy().digest('hex');
    if (record.imageSha256 !== imageSha256) return invalid();
    if (revisionFloor !== null && image.stateRevision < revisionFloor) return invalid();
    if (
      revisionFloor !== null
      && image.stateRevision === revisionFloor
      && imageSha256 !== floorHash
    ) {
      return invalid(); // one durable revision must mean one image
    }
    revisionFloor = image.stateRevision;
    floorHash = imageSha256;
    applied = {
      syncGeneration: image.syncGeneration,
      stateRevision: image.stateRevision,
      imageSha256,
      revocations: image.revocations,
      grants: image.grants,
    };
    pending = null;
    return { ok: true };
  };

  return {
    peekBegin,
    stage(record: unknown): TrunkAuthorityStageResult {
      const check = validateTrunkRecord(record);
      if (!check.ok) return invalid();
      const type = (record as Record<string, unknown>).t as string;
      if (type === 'state.begin') return stageBegin(record as Record<string, unknown>);
      if (type === 'state.part') return stagePart(record as Record<string, unknown>);
      if (type === 'state.end') return stageEnd(record as Record<string, unknown>);
      return invalid();
    },
    hasPending(): boolean {
      return pending !== null;
    },
    appliedRevision(): number | null {
      return revisionFloor;
    },
    activeGeneration(): number | null {
      return applied ? applied.syncGeneration : null;
    },
    activeImage(): TrunkAppliedAuthority | null {
      return applied;
    },
    isInstanceRevoked(instanceId: string): boolean {
      return applied ? applied.revocations.some((entry) => entry.instanceId === instanceId) : false;
    },
    instanceActAllowed(instanceId: string): boolean {
      // A stale or incomplete image grants no authority, and an applied
      // image grants none either until state.active opens the gate (§7.2).
      if (!options.activationGate.assertOpen().ok) return false;
      return applied !== null && !applied.revocations.some((entry) => entry.instanceId === instanceId);
    },
    reset(): void {
      // New link: the previous link grants no authority and its generation
      // scope restarts at 1; the revision floor persists (§7.5). The
      // activation predicate belongs to the link owner, which closes it once
      // per generation transition — staging never resets it a second time.
      pending = null;
      applied = null;
    },
  };
}

// §7.2 bounded authority synchronization: missing, stale, over-limit or
// invalid synchronization fails closed with sync-state-invalid, or times
// out and closes if it does not reach activation within 15 s of ready or
// refresh begin. Until state.active, only sync and connection
// maintenance/closure pass; watch/catalogue, terminal open/resume/control,
// instance binding and propagation stay closed behind this gate.
export const TRUNK_ACTIVATION_DEADLINE_MS = 15000;

export interface TrunkActivationGate {
  arm(atMs?: number): void;
  activate(): boolean;
  isOpen(): boolean;
  expired(): boolean;
  assertOpen(): { ok: true } | { ok: false; code: 'sync-state-invalid' };
  reset(): void;
}

export function createTrunkActivationGate(options: {
  now?: () => number;
  deadlineMs?: number;
} = {}): TrunkActivationGate {
  const now = options.now ?? (() => Date.now());
  const deadlineMs = options.deadlineMs ?? TRUNK_ACTIVATION_DEADLINE_MS;
  let armedAtMs: number | null = null;
  let active = false;
  // The deadline bounds reaching activation only: once activate()
  // succeeds inside it, the gate stays open until reset (§7.2).
  const expired = (): boolean => !active && armedAtMs !== null && now() - armedAtMs > deadlineMs;
  return {
    arm(atMs?: number): void {
      armedAtMs = atMs ?? now();
      active = false;
    },
    activate(): boolean {
      if (armedAtMs === null) armedAtMs = now();
      if (expired()) return false;
      active = true;
      return true;
    },
    isOpen(): boolean {
      return active && !expired();
    },
    expired,
    assertOpen(): { ok: true } | { ok: false; code: 'sync-state-invalid' } {
      return active && !expired() ? { ok: true } : { ok: false, code: 'sync-state-invalid' };
    },
    reset(): void {
      armedAtMs = null;
      active = false;
    },
  };
}

export function buildTrunkStateApplied(active: TrunkAppliedAuthority, s: TrunkSInput): Record<string, unknown> {
  return {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: takeTrunkS(s),
    syncGeneration: active.syncGeneration,
    stateRevision: active.stateRevision,
    imageSha256: active.imageSha256,
  };
}

export function buildTrunkStateActive(active: TrunkAppliedAuthority, s: TrunkSInput): Record<string, unknown> {
  return {
    v: 1,
    t: 'state.active',
    ch: 0,
    s: takeTrunkS(s),
    syncGeneration: active.syncGeneration,
    stateRevision: active.stateRevision,
    imageSha256: active.imageSha256,
  };
}
