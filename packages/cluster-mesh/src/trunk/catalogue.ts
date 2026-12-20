// Trunk protocol v1 catalogue wire (SPEC_EVOL_REMOTE_FASTLANE.md §7.2, §7.7
// Suites 2–4). The sender projects the first 512 eligible rows in ascending
// ASCII sid order, audits omitted rows as truncatedRows, pages snapshots
// into cat.snapshot.part records plus one cat.snapshot.end with catSeq and
// nodeId, and splits steady-state deltas of up to 16 entries per record.
// The 256 KiB logical snapshot cap counts the encoded JCS bytes of every
// part and the end record; receiver staging refuses bad order, counts,
// interleaving, trunk node mismatch and budget breaches while retaining the
// last fully applied slice.
//
// DESIGN-state-model.md §4.3 (I16/I17): the catalogue generation is the
// link generation. Retiring a generation restarts catSeq at 1 and discards an
// interrupted snapshot, while every committed slice is kept as stale history
// that can never source a delta — only a snapshot commits a fresh baseline.
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import { sanitizeTrunkLabel } from './labels.js';
import { validateTrunkRecord } from './records.js';
import type { TrunkRecordBuild } from './lifecycle.js';
import type { TrunkLinkOwner } from './link.js';
import { takeTrunkS, type TrunkSequencePort, type TrunkSInput } from './seq.js';
import type { TrunkActivationPredicate } from './state-sync.js';

export interface TrunkCatalogueSourceRow {
  sid: string;
  name: string;
  workspaceLabel: string;
  cliHost: string;
  workStatus: string;
  terminalHost: string;
  startedAt: string;
  instanceId?: string;
  instanceStatus?: 'live' | 'revoked';
  lastHeartbeat?: string;
  operable?: boolean;
  excluded?: boolean;
  generation?: string;
  incarnation?: string;
  shareRevision?: string;
  workspaceId?: string;
}

export interface TrunkCatalogueSlice {
  snapId: string;
  rows: TrunkCatalogueSourceRow[];
  truncatedRows: number;
  /**
   * §4.3: true while this slice is the committed baseline of the current
   * catalogue generation. A slice retained across a generation transition is
   * history — it stays readable but can never source a steady-state delta.
   */
  fresh: boolean;
}

export interface TrunkCatalogueProjection {
  visible: TrunkCatalogueSourceRow[];
  truncatedRows: number;
}

export const TRUNK_CAT_MAX_ROWS = 512;
export const TRUNK_CAT_ROWS_PER_PART = 16;
// §7.2: the logical per-node cat.snapshot ceiling — the complete encoded JCS
// bytes of every part and the end record for one (nodeId, snapId).
export const TRUNK_SNAPSHOT_MAX_JCS_BYTES = 262144;

const encoder = new TextEncoder();

const jcsBytes = (value: unknown): number => encoder.encode(jcsCanonicalize(value)).length;

const bySid = (a: { sid: string }, b: { sid: string }): number => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0);

const sanitizeRow = (row: TrunkCatalogueSourceRow): TrunkCatalogueSourceRow => ({
  ...row,
  name: sanitizeTrunkLabel(row.name),
  workspaceLabel: sanitizeTrunkLabel(row.workspaceLabel),
});

// §7.2: for each authenticated attachment the sender projects the first 512
// eligible rows in ascending ASCII byte order of sid and counts omitted rows
// as truncatedRows.
export function projectTrunkCatalogue(sourceRows: TrunkCatalogueSourceRow[]): TrunkCatalogueProjection {
  const sorted = sourceRows.map(sanitizeRow).sort(bySid);
  const visible = sorted.slice(0, TRUNK_CAT_MAX_ROWS);
  return { visible, truncatedRows: Math.max(0, sorted.length - visible.length) };
}

export type TrunkCatalogueChangePlan =
  | { kind: 'snapshot' }
  | { kind: 'delta'; upserts: TrunkCatalogueSourceRow[]; removes: string[] };

// §7.2: one atomic replacement snapshot if the omission count changes or a
// change at the cap shifts the membership of a truncated slice; otherwise a
// bounded steady-state delta of upserts and removes.
export function trunkCatalogueChangePlan(
  previous: TrunkCatalogueProjection,
  next: TrunkCatalogueProjection,
): TrunkCatalogueChangePlan {
  if (previous.truncatedRows !== next.truncatedRows) return { kind: 'snapshot' };
  const prevSids = new Set(previous.visible.map((row) => row.sid));
  const nextSids = new Set(next.visible.map((row) => row.sid));
  const membershipShifted = [...prevSids].some((sid) => !nextSids.has(sid)) || [...nextSids].some((sid) => !prevSids.has(sid));
  if (previous.truncatedRows > 0 && membershipShifted) return { kind: 'snapshot' };
  const prevBySid = new Map(previous.visible.map((row) => [row.sid, jcsCanonicalize(row)]));
  const upserts = next.visible.filter((row) => prevBySid.get(row.sid) !== jcsCanonicalize(row));
  const removes = previous.visible.filter((row) => !nextSids.has(row.sid)).map((row) => row.sid);
  return { kind: 'delta', upserts, removes };
}

export interface TrunkCatalogueBuildInput {
  nodeId: string;
  snapId: string;
  rows: TrunkCatalogueSourceRow[];
  catSeq: number;
  s: number;
}

export type TrunkCatalogueSnapshotBuild =
  | { ok: true; records: Record<string, unknown>[]; truncatedRows: number }
  | { ok: false; code: 'catalogue-too-large'; err: Record<string, unknown> };

// §7.2: a would-be snapshot still above the logical limit after sanitization
// and projection sends err { ch: 1, code: catalogue-too-large,
// retryable: false } before parts. The builder returns that record with the
// refusal so the sender emits it instead of any part.
export function buildTrunkCatalogueTooLargeErr(s: TrunkSInput, ch = 1): TrunkRecordBuild {
  const record: Record<string, unknown> = {
    v: 1,
    t: 'err',
    ch,
    s: takeTrunkS(s),
    code: 'catalogue-too-large',
    retryable: false,
  };
  const check = validateTrunkRecord(record);
  return check.ok ? { ok: true, record } : { ok: false, code: check.code };
}

// Pages one logical snapshot into ordered cat.snapshot.part records and one
// cat.snapshot.end; catSeq and s advance by exactly one per record. Empty
// slices use only the end record. The logical 256 KiB cap is enforced over
// every part plus the end before any part is sent (§7.2).
export function buildTrunkCatalogueSnapshot(input: TrunkCatalogueBuildInput): TrunkCatalogueSnapshotBuild {
  const projection = projectTrunkCatalogue(input.rows);
  const records: Record<string, unknown>[] = [];
  const pageCount = Math.ceil(projection.visible.length / TRUNK_CAT_ROWS_PER_PART);
  for (let part = 0; part < pageCount; part += 1) {
    const rows = projection.visible.slice(part * TRUNK_CAT_ROWS_PER_PART, (part + 1) * TRUNK_CAT_ROWS_PER_PART);
    records.push({
      v: 1,
      t: 'cat.snapshot.part',
      ch: 1,
      s: input.s + part,
      catSeq: input.catSeq + part,
      nodeId: input.nodeId,
      snapId: input.snapId,
      part,
      rows,
    });
  }
  const parts = records.length;
  const end: Record<string, unknown> = {
    v: 1,
    t: 'cat.snapshot.end',
    ch: 1,
    s: input.s + parts,
    catSeq: input.catSeq + parts,
    nodeId: input.nodeId,
    snapId: input.snapId,
    partCount: parts,
    totalRows: projection.visible.length,
    truncatedRows: projection.truncatedRows,
  };
  records.push(end);
  const totalBytes = records.reduce((sum, record) => sum + jcsBytes(record), 0);
  if (totalBytes > TRUNK_SNAPSHOT_MAX_JCS_BYTES) {
    const err = buildTrunkCatalogueTooLargeErr(input.s);
    return { ok: false, code: 'catalogue-too-large', err: err.ok ? err.record : { v: 1, t: 'err', ch: 1, s: input.s, code: 'catalogue-too-large', retryable: false } };
  }
  return { ok: true, records, truncatedRows: projection.truncatedRows };
}

export interface TrunkCatalogueDeltaInput {
  nodeId: string;
  upserts: TrunkCatalogueSourceRow[];
  removes: string[];
  catSeq: number;
  s: number;
}

export interface TrunkCatalogueDeltaBuild {
  records: Record<string, unknown>[];
}

// Builds steady-state delta records, splitting more than 16 entries over
// consecutive cat.delta records with upserts before removes, order
// preserved (§7.2).
export function buildTrunkCatalogueDeltas(input: TrunkCatalogueDeltaInput): TrunkCatalogueDeltaBuild {
  const entries: (TrunkCatalogueSourceRow | string)[] = [
    ...input.upserts.map(sanitizeRow),
    ...input.removes,
  ];
  const records: Record<string, unknown>[] = [];
  for (let index = 0; index < entries.length; index += TRUNK_CAT_ROWS_PER_PART) {
    const chunk = entries.slice(index, index + TRUNK_CAT_ROWS_PER_PART);
    records.push({
      v: 1,
      t: 'cat.delta',
      ch: 1,
      s: input.s + records.length,
      catSeq: input.catSeq + records.length,
      nodeId: input.nodeId,
      upserts: chunk.filter((entry) => typeof entry !== 'string'),
      removes: chunk.filter((entry): entry is string => typeof entry === 'string'),
    });
  }
  return { records };
}

// Accumulator for the logical snapshot byte budget: the complete encoded
// JCS bytes of every part and the end record for one (nodeId, snapId),
// checked before staging and again at end (§7.2). Valid record shapes top
// out below the boundary, so the guard is exercised independently with
// byte fixtures (§7.7 Suite 2).
export class TrunkSnapshotBudget {
  private total = 0;

  add(value: unknown): boolean {
    const bytes = jcsBytes(value);
    if (this.total + bytes > TRUNK_SNAPSHOT_MAX_JCS_BYTES) return false;
    this.total += bytes;
    return true;
  }

  get bytes(): number {
    return this.total;
  }
}

export interface TrunkCatalogueTruncationAudit {
  readonly nodeId: string;
  readonly previous: number;
  readonly truncatedRows: number;
}

// §7.2: link, catalogue and terminal state are keyed internally by the
// authenticated attachment (meshId, tenantId, enrolmentRef), with nodeId
// and sid scoped inside it. Two tenants enrolling the same nodeId never
// share a slice (§7.7 Suite 5).
export interface TrunkAttachmentScope {
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
}

export function trunkAttachmentKey(scope: TrunkAttachmentScope, nodeId: string): string {
  return [scope.meshId, scope.tenantId, scope.enrolmentRef, nodeId].join('\u0000');
}

export interface TrunkCatalogueStagingOptions {
  nodeId?: string;
  snapshotMaxJcsBytes?: number;
  /**
   * §7.5: the owning link. When supplied it provides the receiver's
   * per-direction sequencer and the activation gate, and a refusal
   * terminates it — a lane never holds link-wide state of its own.
   */
  readonly link?: TrunkLinkOwner;
  /**
   * Standalone wiring: the receiver's per-direction link sequencer (§7.1),
   * shared across every channel of this direction. Staging observes each
   * catalogue record on it exactly once at record entry, in receive order,
   * before any content check — a refused record still consumed its own `s`,
   * so the link-wide counter never depends on which check failed. The
   * caller observes every non-catalogue record of the direction on the
   * same sequencer and never re-observes a catalogue record.
   */
  readonly sSequencer?: TrunkSequencePort;
  /** §7.2: changes in the omission count are audited (and exposed on the slice). */
  onTruncatedRows?: (event: TrunkCatalogueTruncationAudit) => void;
  /** The authenticated attachment this staging instance serves (§7.2). */
  readonly attachment: TrunkAttachmentScope;
  /** Standalone wiring: §7.2 — staging stays closed until the gate opens at state.active. */
  readonly activationGate?: TrunkActivationPredicate;
}

/**
 * §7.2/§7.3 rule 4: a refused catalogue record closes the connection. The
 * result names that teardown and whether the record was ever admitted
 * (`preAdmission`), so no refusal is silently treated as channel-local.
 */
export type TrunkCatalogueStagingResult =
  | { ok: true }
  | { ok: false; code: string; closesLink: true; preAdmission: boolean }
  // F11: a previous-generation staging refuses locally — it closes nothing
  // in the replacement link and its holder must not act as if it did.
  | { ok: false; code: string; closesLink: false; preAdmission: boolean };

interface OpenSnapshot {
  snapId: string;
  parts: TrunkCatalogueSourceRow[][];
  rows: number;
  bytes: number;
}

export interface TrunkCatalogueStaging {
  stage(record: Record<string, unknown>): TrunkCatalogueStagingResult;
  slice(nodeId: string): TrunkCatalogueSlice | null;
  sliceFor(scope: TrunkAttachmentScope, nodeId: string): TrunkCatalogueSlice | null;
  /** §4.3/I17: start a new catalogue generation — catSeq at 1, nothing staged. */
  retire(): void;
  reset(): void;
}

// Receiver-side catalogue staging: at most one open snapshot per node,
// contiguous zero-based part indexes, catSeq advancing by exactly one over
// all channel-1 records, cumulative byte budget checked before staging and
// again at end, and count checks on the end record. A breach or refusal
// discards staging and preserves the last fully applied slice.
const CATALOGUE_RECORD_MAX_BYTES = 8192;

export function createTrunkCatalogueStaging(options: TrunkCatalogueStagingOptions): TrunkCatalogueStaging {
  if (!options?.attachment) {
    throw new TypeError('trunk catalogue staging requires the authenticated attachment (§7.2)');
  }
  const link = options.link;
  if (link === undefined) {
    if (!options.sSequencer) {
      throw new TypeError('trunk catalogue staging requires the receiver sSequencer (§7.1)');
    }
    if (!options.activationGate) {
      throw new TypeError('trunk catalogue staging requires the trunk activation gate (§7.2)');
    }
  } else {
    if (options.sSequencer !== undefined || options.activationGate !== undefined) {
      // One owner for link-wide state: staging wired to a link cannot also
      // be handed the sequencer or gate it must never reset (§7.5).
      throw new TypeError('trunk catalogue staging takes s and the gate from its link, never from a second owner (§7.5)');
    }
    const boundScope = link.attachment();
    if (options.attachment.meshId !== boundScope.meshId
      || options.attachment.tenantId !== boundScope.tenantId
      || options.attachment.enrolmentRef !== boundScope.enrolmentRef) {
      throw new TypeError('trunk catalogue staging attachment must be the link attachment (§7.2)');
    }
  }
  if (link !== undefined) return link.attachCatalogue(options);
  const { stage, slice, sliceFor, retire, reset } = createTrunkCatalogueReducer(options);
  return { stage, slice, sliceFor, retire, reset };
}

/** Connection-local catalogue state. The owner holds the only live trunk reducer. */
export function createTrunkCatalogueReducer(options: Omit<TrunkCatalogueStagingOptions, 'link'>) {
  const scope = options.attachment;
  const sequencer: TrunkSequencePort = options.sSequencer as TrunkSequencePort;
  const standaloneGate = options.activationGate;
  // §4.3: the owner holds one reducer for the connection and configures the
  // receiver on it after installation, so the node filter, the byte ceiling
  // and the audit sink are read from the live options at each call.
  const maxBytes = (): number => options.snapshotMaxJcsBytes ?? TRUNK_SNAPSHOT_MAX_JCS_BYTES;
  const auditOf = (): TrunkCatalogueStagingOptions['onTruncatedRows'] => options.onTruncatedRows;
  let lastCatSeq: number | null = null;
  const open = new Map<string, OpenSnapshot>();
  const slices = new Map<string, TrunkCatalogueSlice>();
  const keyOf = (nodeId: string): string => trunkAttachmentKey(scope, nodeId);

  // §7.2: catSeq starts at 1 and advances by exactly 1 per catalogue record.
  const catSeqContinues = (catSeq: number): boolean =>
    lastCatSeq === null ? catSeq === 1 : catSeq === lastCatSeq + 1;
  // §7.1/§7.3 rule 4: s advances by exactly 1 per direction across all
  // channels, so continuity is judged by the shared receiver sequencer
  // (a fresh generation pins the first record at s = 0), never by a
  // channel-1 private counter.
  const observeS = (record: Record<string, unknown>): boolean => {
    if (typeof record.s !== 'number' || !Number.isInteger(record.s)) return false;
    return sequencer.observe(record.s);
  };
  // Every refusal discards the node's open staging and closes the
  // connection (§7.3 rule 4); the last fully applied slice is preserved. A
  // pre-admission rejection is named as such: the record never entered the
  // pipeline, so it consumed no `s` slot and no catSeq.
  const close = (code: string, preAdmission: boolean, nodeId?: string): TrunkCatalogueStagingResult => {
    if (nodeId !== undefined) open.delete(nodeId);
    return { ok: false, code, closesLink: true, preAdmission };
  };
  const refuse = (code: string, nodeId?: string): TrunkCatalogueStagingResult => close(code, false, nodeId);
  const advance = (record: Record<string, unknown>): void => {
    lastCatSeq = record.catSeq as number;
  };

  const stageDomain = (record: Record<string, unknown>, sObserved: boolean): TrunkCatalogueStagingResult => {
    const isObject = typeof record === 'object' && record !== null && !Array.isArray(record);
    const nodeOf = isObject && typeof record.nodeId === 'string' ? record.nodeId : undefined;
    const nodeKey = nodeOf === undefined ? undefined : keyOf(nodeOf);
    // §7.7 Suite 1: the 8 192-byte encoded guard runs before schema checks.
    if (isObject && jcsBytes(record) > CATALOGUE_RECORD_MAX_BYTES) {
      return refuse('catalogue-record-oversize', nodeKey);
    }
    const schema = validateTrunkRecord(record);
    if (!schema.ok) return refuse('catalogue-invalid-record', nodeKey);
    if (
      record.t !== 'cat.snapshot.part' &&
      record.t !== 'cat.snapshot.end' &&
      record.t !== 'cat.delta'
    ) {
      return refuse('catalogue-unknown-record', nodeKey);
    }
    if (options.nodeId !== undefined && record.nodeId !== options.nodeId) {
      // §7.3 rule 4: wrong link nodeId discards staging and closes the connection.
      return refuse('catalogue-node-mismatch');
    }
    // From here on nodeId is the internal attachment-scoped map key.
    const nodeId = keyOf(record.nodeId as string);
    if (record.t === 'cat.snapshot.part') {
      const snapId = record.snapId as string;
      const current = open.get(nodeId);
      if (current && current.snapId !== snapId) return refuse('catalogue-interleaved', nodeId);
      const expectedPart = current ? current.parts.length : 0;
      const part = record.part as number;
      if (part < expectedPart) return refuse('catalogue-duplicate-part', nodeId);
      if (part > expectedPart) return refuse('catalogue-skipped-part', nodeId);
      if (!catSeqContinues(record.catSeq as number)) return refuse('catalogue-cat-seq', nodeId);
      if (!sObserved) return refuse('catalogue-s-sequence', nodeId);
      const bytes = jcsBytes(record);
      if ((current?.bytes ?? 0) + bytes > maxBytes()) return refuse('catalogue-too-large', nodeId);
      const rows = record.rows as TrunkCatalogueSourceRow[];
      const staging = current ?? { snapId, parts: [], rows: 0, bytes: 0 };
      staging.parts.push(rows);
      staging.rows += rows.length;
      staging.bytes += bytes;
      open.set(nodeId, staging);
      advance(record);
      return { ok: true };
    }
    if (record.t === 'cat.snapshot.end') {
      const staging = open.get(nodeId);
      // §7.7 Suite 2: an empty snapshot has zero pages and only its end record.
      if (!staging && (record.partCount !== 0 || record.totalRows !== 0)) {
        return refuse('catalogue-unknown-snapshot');
      }
      const current = staging ?? { snapId: record.snapId as string, parts: [], rows: 0, bytes: 0 };
      if (current.snapId !== (record.snapId as string)) return refuse('catalogue-interleaved', nodeId);
      if (!catSeqContinues(record.catSeq as number)) return refuse('catalogue-cat-seq', nodeId);
      if (!sObserved) return refuse('catalogue-s-sequence', nodeId);
      if ((record.partCount as number) !== current.parts.length || (record.totalRows as number) !== current.rows) {
        return refuse('catalogue-end-count-mismatch', nodeId);
      }
      const flat = current.parts.flat();
      if (new Set(flat.map((row) => row.sid)).size !== flat.length) {
        return refuse('catalogue-duplicate-sid', nodeId);
      }
      // Omitted rows exist only past the 512-row projection cap (§7.2).
      if ((record.truncatedRows as number) > 0 && (record.totalRows as number) !== TRUNK_CAT_MAX_ROWS) {
        return refuse('catalogue-truncated-inconsistent', nodeId);
      }
      const bytes = jcsBytes(record);
      if (current.bytes + bytes > maxBytes()) return refuse('catalogue-too-large', nodeId);
      const previousTruncated = slices.get(nodeId)?.truncatedRows ?? 0;
      slices.set(nodeId, {
        snapId: current.snapId,
        rows: flat,
        truncatedRows: record.truncatedRows as number,
        // One end commits the replacement in a single step (§4.3).
        fresh: true,
      });
      open.delete(nodeId);
      advance(record);
      if ((record.truncatedRows as number) !== previousTruncated) {
        // N1/I8: the slice is committed; an audit sink failure must not
        // escape into the dispatcher and void its defined admission result.
        try {
          auditOf()?.({ nodeId: record.nodeId as string, previous: previousTruncated, truncatedRows: record.truncatedRows as number });
        } catch {
          // Audit notification is best-effort beside committed state.
        }
      }
      return { ok: true };
    }
    // cat.delta: interleaving into staged parts discards staging (§7.3 rule 4).
    if (open.has(nodeId)) return refuse('catalogue-interleaved', nodeId);
    if (!catSeqContinues(record.catSeq as number)) return refuse('catalogue-cat-seq', nodeId);
    if (!sObserved) return refuse('catalogue-s-sequence', nodeId);
    const slice = slices.get(nodeId);
    if (!slice) return refuse('catalogue-unknown-slice');
    // §4.3/I17: a slice retained from a previous generation is history — a
    // delta may only refine the baseline a snapshot committed in this one.
    if (!slice.fresh) return refuse('catalogue-stale-slice', nodeId);
    const bySidMap = new Map(slice.rows.map((row) => [row.sid, row]));
    for (const upsert of record.upserts as TrunkCatalogueSourceRow[]) bySidMap.set(upsert.sid, upsert);
    for (const sid of record.removes as string[]) bySidMap.delete(sid);
    slice.rows = [...bySidMap.values()].sort(bySid);
    advance(record);
    return { ok: true };
  };

  const stageStandalone = (record: Record<string, unknown>): TrunkCatalogueStagingResult => {
    if (standaloneGate === undefined) {
      // §7.5: only the link owner observes the direction's `s` and holds the
      // gate for a reducer it created; a standalone reducer without them has
      // no one to judge the record and must say so instead of crashing.
      throw new TypeError('trunk catalogue staging outside its link requires the sSequencer and gate of a standalone receiver (§7.5)');
    }
    if (!standaloneGate.assertOpen().ok) return close('sync-state-invalid', true);
    return stageDomain(record, record !== null && typeof record === 'object' && observeS(record));
  };
  const fetchSlice = (nodeId: string): TrunkCatalogueSlice | null => {
    const slice = slices.get(keyOf(nodeId));
    return slice === undefined ? null : structuredClone(slice);
  };

  return {
    stage: stageStandalone,
    stageAdmitted: (record: Record<string, unknown>) => stageDomain(record, true),
    discardPending: () => open.clear(),
    slice: fetchSlice,
    sliceFor(requested: TrunkAttachmentScope, nodeId: string): TrunkCatalogueSlice | null {
      if (requested.meshId !== scope.meshId || requested.tenantId !== scope.tenantId || requested.enrolmentRef !== scope.enrolmentRef) {
        return null;
      }
      return fetchSlice(nodeId);
    },
    retire(): void {
      // §4.3/I17: a replacement generation owns a fresh catalogue sequence
      // space, so catSeq restarts at 1 and an interrupted snapshot is gone
      // rather than resumed. Committed slices are retained as history
      // (§7.2 "preserving the last fully applied slice") but lose freshness,
      // so no delta can refine them in the new generation.
      open.clear();
      lastCatSeq = null;
      for (const [nodeId, value] of slices) slices.set(nodeId, { ...value, fresh: false });
    },
    reset(): void {
      open.clear();
      slices.clear();
      lastCatSeq = null;
      // The receiver's link sequencer belongs to the connection
      // generation, not to one channel's staging: resetting it here would
      // rewind s under active ch 0 / ch >= 2 traffic of the same
      // direction (§7.1). Link teardown resets it, never channel staging.
    },
  };
}
