// WET-2.2 trunk v1 — catalogue wire (§7.2, §7.3 rule 4, §7.7 Suites 2–5).
//
// A logical per-node `cat.snapshot` is a sequence of `cat.snapshot.part`
// records (0..32 zero-based parts, 1..16 rows each) followed by exactly one
// `cat.snapshot.end` record. There is no `cat.snapshot` wire record. Rows are
// projected in ascending ASCII byte order of `sid`, capped at 512 rows and
// 262 144 cumulative encoded JCS bytes for the whole logical snapshot
// including its end record.
import {
  compareAsciiBytes, jcsByteLength, TRUNK_DAY1_EXEMPT_RECORD_TYPES, TRUNK_PROTOCOL_VERSION, TRUNK_RECORD_MAX_BYTES,
  TRUNK_SNAPSHOT_MAX_BYTES, TrunkCodecError, truncateUtf8WholeScalar,
} from './jcs-codec.js';

export { TRUNK_SNAPSHOT_MAX_BYTES };

export const TRUNK_CATALOGUE_MAX_ROWS = 512;
export const TRUNK_CATALOGUE_ROWS_PER_PART = 16;
export const TRUNK_CATALOGUE_MAX_PARTS = 32;
export const TRUNK_CATALOGUE_DELTA_MAX_ENTRIES = 16;
export const TRUNK_CATALOGUE_ROW_MAX_BYTES = 480;
export const TRUNK_CATALOGUE_ENVELOPE_MAX_BYTES = 256;
export const TRUNK_CATALOGUE_LABEL_MAX_BYTES = 64;
export const TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES = 61;
export const TRUNK_CATALOGUE_ELLIPSIS = '\u2026';
export const TRUNK_CATALOGUE_SNAP_ID_MAX_BYTES = 36;

const C0_AND_DEL = /[\u0000-\u001f\u007f]/g;

/** Closest legal projection of the pinned §7.2 arithmetic: 512 × 480 + 33 × 256. */
export const TRUNK_CATALOGUE_SNAPSHOT_ROW_BYTES = TRUNK_CATALOGUE_MAX_ROWS * TRUNK_CATALOGUE_ROW_MAX_BYTES
  + (TRUNK_CATALOGUE_MAX_PARTS + 1) * TRUNK_CATALOGUE_ENVELOPE_MAX_BYTES;

export type TrunkInstanceStatus = 'live' | 'revoked';

export interface TrunkCatalogueRow {
  readonly sid: string;
  readonly name: string;
  readonly workspaceLabel?: string;
  readonly instanceId?: string | null;
  readonly instanceStatus?: TrunkInstanceStatus;
  readonly cliHost: string;
  readonly workStatus: string;
  readonly terminalHost?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface TrunkCatalogueSnapshot {
  readonly catSeq: number;
  readonly nodeId: string;
  readonly snapId: string;
  readonly part: number;
  /** 1..16 rows, all of one `(nodeId, snapId)` projection. */
  readonly rows: readonly TrunkCatalogueRow[];
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'cat.snapshot.part';
  readonly ch: 1;
  readonly s: number;
}

export interface TrunkCatalogueEnd {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'cat.snapshot.end';
  readonly ch: 1;
  readonly s: number;
  readonly catSeq: number;
  readonly nodeId: string;
  readonly snapId: string;
  readonly partCount: number;
  readonly totalRows: number;
  readonly truncatedRows: number;
}

export interface TrunkCatalogueDelta {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: 'cat.delta';
  readonly ch: 1;
  readonly s: number;
  readonly catSeq: number;
  readonly nodeId: string;
  readonly upserts: readonly TrunkCatalogueRow[];
  readonly removes: readonly string[];
}

export type TrunkCatalogueRecord = TrunkCatalogueSnapshot | TrunkCatalogueEnd | TrunkCatalogueDelta;

/**
 * Strip C0 and DEL, bound each label to 64 UTF-8 bytes **and** 64 JCS-escaped
 * content bytes, then to the longest whole Unicode-scalar prefix within both
 * 61-byte limits plus `…`. A quote or backslash counts as two JCS bytes.
 */
export function truncateCatalogueLabel(raw: string): string {
  const stripped = raw.replace(C0_AND_DEL, '');
  const escapedBytes = (value: string): number => jcsByteLength(value) - 2;
  if (
    new TextEncoder().encode(stripped).byteLength <= TRUNK_CATALOGUE_LABEL_MAX_BYTES
    && escapedBytes(stripped) <= TRUNK_CATALOGUE_LABEL_MAX_BYTES
  ) {
    return stripped;
  }
  let prefix = truncateUtf8WholeScalar(stripped, TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES);
  while (prefix.length > 0 && escapedBytes(prefix) > TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES) {
    prefix = truncateUtf8WholeScalar(prefix, new TextEncoder().encode(prefix).byteLength - 1);
  }
  return `${prefix}${TRUNK_CATALOGUE_ELLIPSIS}`;
}

function requireAsciiBytes(field: string, value: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TrunkCodecError('catalogue-invalid-row', `${field} must be a non-empty string`);
  }
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength > max || !/^[\x20-\x7e]*$/.test(value)) {
    throw new TrunkCodecError('catalogue-invalid-row', `${field} must be at most ${max} unescaped ASCII bytes`);
  }
  return value;
}

export function sanitizeCatalogueRow(row: TrunkCatalogueRow): TrunkCatalogueRow {
  const instanceId = row.instanceId === null || row.instanceId === undefined
    ? null
    : requireAsciiBytes('instanceId', row.instanceId, 36);
  const cleaned: TrunkCatalogueRow = {
    sid: requireAsciiBytes('sid', row.sid, 36),
    name: truncateCatalogueLabel(row.name),
    cliHost: requireAsciiBytes('cliHost', row.cliHost, 16),
    workStatus: requireAsciiBytes('workStatus', row.workStatus, 16),
    ...(row.workspaceLabel === undefined ? {} : { workspaceLabel: truncateCatalogueLabel(row.workspaceLabel) }),
    ...(instanceId === null ? {} : { instanceId }),
    ...(row.instanceStatus === undefined ? {} : { instanceStatus: row.instanceStatus }),
    ...(row.terminalHost === undefined ? {} : { terminalHost: requireAsciiBytes('terminalHost', row.terminalHost, 8) }),
    ...(row.createdAt === undefined ? {} : { createdAt: requireAsciiBytes('createdAt', row.createdAt, 24) }),
    ...(row.updatedAt === undefined ? {} : { updatedAt: requireAsciiBytes('updatedAt', row.updatedAt, 24) }),
  };
  return Object.freeze(cleaned);
}

export interface TrunkCatalogueProjection {
  /** First 512 eligible rows, sanitized, ascending ASCII byte order of `sid`. */
  readonly visible: readonly TrunkCatalogueRow[];
  /** Rows omitted by the 512-row cap, reported as `truncatedRows` and audited on change. */
  readonly truncatedRows: number;
  readonly totalSourceRows: number;
  readonly truncated: boolean;
}

export function projectCatalogueRows(rows: readonly TrunkCatalogueRow[]): TrunkCatalogueProjection {
  const seen = new Set<string>();
  const unique: TrunkCatalogueRow[] = [];
  for (const row of rows) {
    if (seen.has(row.sid)) continue;
    seen.add(row.sid);
    unique.push(row);
  }
  unique.sort((left, right) => compareAsciiBytes(left.sid, right.sid));
  const visible = unique.slice(0, TRUNK_CATALOGUE_MAX_ROWS).map(sanitizeCatalogueRow);
  return Object.freeze({
    visible: Object.freeze(visible),
    truncatedRows: unique.length - visible.length,
    totalSourceRows: unique.length,
    truncated: unique.length > visible.length,
  });
}

export interface TrunkCataloguePagerOptions {
  readonly nodeId: string;
  readonly snapId: string;
  /** Trunk hop sequence for every part/end record; defaults to `1` for standalone fixtures. */
  readonly linkSeq?: number;
  /** First `catSeq` of this snapshot on channel 1. */
  readonly firstCatSeq: number;
}

export type TrunkCataloguePagingResult =
  | { readonly ok: true; readonly records: readonly TrunkCatalogueRecord[]; readonly nextCatSeq: number }
  | { readonly ok: false; readonly code: 'catalogue-too-large'; readonly encodedBytes: number };

/**
 * Page one logical snapshot. Empty or offline slices emit only the end record
 * with zero parts and rows. A snapshot that still exceeds the logical ceiling
 * after projection fails with `catalogue-too-large` **before** any part.
 */
export function pageCatalogueSnapshot(
  rows: readonly TrunkCatalogueRow[],
  options: TrunkCataloguePagerOptions,
): TrunkCataloguePagingResult {
  requireAsciiBytes('nodeId', options.nodeId, 36);
  requireAsciiBytes('snapId', options.snapId, TRUNK_CATALOGUE_SNAP_ID_MAX_BYTES);
  const s = options.linkSeq ?? 1;
  const projection = projectCatalogueRows(rows);
  const partCount = Math.ceil(projection.visible.length / TRUNK_CATALOGUE_ROWS_PER_PART);
  if (partCount > TRUNK_CATALOGUE_MAX_PARTS) {
    throw new TrunkCodecError('catalogue-invalid-part', `snapshot needs ${partCount} parts, cap is ${TRUNK_CATALOGUE_MAX_PARTS}`);
  }
  const records: TrunkCatalogueRecord[] = [];
  for (let part = 0; part < partCount; part += 1) {
    records.push({
      v: TRUNK_PROTOCOL_VERSION, t: 'cat.snapshot.part', ch: 1, s,
      catSeq: options.firstCatSeq + part, nodeId: options.nodeId, snapId: options.snapId, part,
      rows: projection.visible.slice(part * TRUNK_CATALOGUE_ROWS_PER_PART, (part + 1) * TRUNK_CATALOGUE_ROWS_PER_PART),
    });
  }
  records.push({
    v: TRUNK_PROTOCOL_VERSION, t: 'cat.snapshot.end', ch: 1, s,
    catSeq: options.firstCatSeq + partCount, nodeId: options.nodeId, snapId: options.snapId,
    partCount, totalRows: projection.visible.length, truncatedRows: projection.truncatedRows,
  });
  const encodedBytes = records.reduce((total, record) => total + jcsByteLength(record), 0);
  if (encodedBytes > TRUNK_SNAPSHOT_MAX_BYTES) {
    return { ok: false, code: 'catalogue-too-large', encodedBytes };
  }
  return { ok: true, records: Object.freeze(records), nextCatSeq: options.firstCatSeq + partCount + 1 };
}

/** A would-be snapshot still above the ceiling sends `catalogue-too-large` before parts. */
export function isCatalogueRecordTooLarge(record: TrunkCatalogueRecord): boolean {
  const encoded = jcsByteLength(record);
  const exempt = TRUNK_DAY1_EXEMPT_RECORD_TYPES.includes(record.t);
  return encoded > TRUNK_RECORD_MAX_BYTES || (!exempt && encoded > 8_192);
}

export function splitCatalogueDelta(delta: Omit<TrunkCatalogueDelta, 'upserts' | 'removes'> & {
  readonly upserts?: readonly TrunkCatalogueRow[];
  readonly removes?: readonly string[];
}): readonly TrunkCatalogueDelta[] {
  const upserts = (delta.upserts ?? []).map(sanitizeCatalogueRow);
  const removes = (delta.removes ?? []).map((sid) => requireAsciiBytes('sid', sid, 36));
  // Entries are split over consecutive deltas: upserts first, then removes,
  // each record carrying at most 16 entries in total.
  const records: TrunkCatalogueDelta[] = [];
  let upsertIndex = 0;
  let removeIndex = 0;
  let catSeq = delta.catSeq;
  while (upsertIndex < upserts.length || removeIndex < removes.length) {
    const batchUpserts = upserts.slice(upsertIndex, upsertIndex + TRUNK_CATALOGUE_DELTA_MAX_ENTRIES);
    upsertIndex += batchUpserts.length;
    const batchRemoves = removes.slice(removeIndex, removeIndex + TRUNK_CATALOGUE_DELTA_MAX_ENTRIES - batchUpserts.length);
    removeIndex += batchRemoves.length;
    records.push({
      v: TRUNK_PROTOCOL_VERSION, t: 'cat.delta', ch: 1, s: delta.s, catSeq,
      nodeId: delta.nodeId, upserts: batchUpserts, removes: batchRemoves,
    });
    catSeq += 1;
  }
  return Object.freeze(records);
}

export type TrunkStagingError =
  | 'catalogue-part-out-of-order' | 'catalogue-part-duplicate' | 'catalogue-node-mismatch'
  | 'catalogue-catseq-gap' | 'catalogue-end-mismatch' | 'catalogue-staged-interleaving'
  | 'catalogue-too-large' | 'catalogue-delta-interleaving';

export interface TrunkCatalogueStagerOptions {
  readonly expectedCatSeq: number;
  readonly authenticatedNodeId: string;
  /** Bytes already counted for a snapshot still being staged (0 at start of connection). */
  readonly stagedBytesBefore?: number;
}

export interface TrunkCatalogueStagerState {
  readonly heap: readonly TrunkCatalogueRecord[];
  readonly expectedCatSeq: number;
  readonly stagedBytesBefore: number;
}

export type TrunkCatalogueStageResult =
  | {
      readonly ok: true;
      readonly state: TrunkCatalogueStagerState;
      /** Present when the end record committed a full slice. */
      readonly committed?: {
        readonly nodeId: string; readonly snapId: string;
        readonly rows: readonly TrunkCatalogueRow[]; readonly truncatedRows: number;
      };
      /** Present for an accepted steady-state delta. */
      readonly delta?: TrunkCatalogueDelta;
    }
  | { readonly ok: false; readonly error: TrunkStagingError; readonly state: TrunkCatalogueStagerState; readonly closeConnection: true };

const initialStagerState = (options: TrunkCatalogueStagerOptions): TrunkCatalogueStagerState => Object.freeze({
  heap: Object.freeze([] as TrunkCatalogueRecord[]),
  expectedCatSeq: options.expectedCatSeq,
  stagedBytesBefore: options.stagedBytesBefore ?? 0,
});

const stagingFailure = (state: TrunkCatalogueStagerState, error: TrunkStagingError): TrunkCatalogueStageResult => ({
  ok: false, error, state: Object.freeze({ ...state, heap: Object.freeze([] as TrunkCatalogueRecord[]) }), closeConnection: true,
});

/**
 * Receiver-side staging (§7.3 rule 4): at most one slice staged at a time,
 * commit only at the matching end after checking order, `partCount`,
 * `totalRows`, distinct `sid` values, declared truncation and the 262 144-byte
 * cumulative budget including the end. A bad order or budget breach discards
 * staging and closes the connection, preserving the last fully applied slice.
 */
export function stageCatalogueRecord(
  state: TrunkCatalogueStagerState,
  record: TrunkCatalogueRecord,
  authenticatedNodeId: string,
): TrunkCatalogueStageResult {
  if (record.catSeq !== state.expectedCatSeq) return stagingFailure(state, 'catalogue-catseq-gap');
  const encoded = jcsByteLength(record);
  if (encoded > TRUNK_RECORD_MAX_BYTES || (record.t !== 'term.out' && encoded > 8_192)) {
    return stagingFailure(state, 'catalogue-too-large');
  }
  const next = { ...state, expectedCatSeq: record.catSeq + 1 };

  if (record.t === 'cat.delta') {
    if (state.heap.length > 0) return stagingFailure(state, 'catalogue-delta-interleaving');
    const total = record.upserts.length + record.removes.length;
    if (total > TRUNK_CATALOGUE_DELTA_MAX_ENTRIES) return stagingFailure(state, 'catalogue-too-large');
    return { ok: true, state: Object.freeze(next), delta: record };
  }

  if (record.nodeId !== authenticatedNodeId) return stagingFailure(state, 'catalogue-node-mismatch');

  if (record.t === 'cat.snapshot.part') {
    if (record.rows.length === 0 || record.rows.length > TRUNK_CATALOGUE_ROWS_PER_PART) {
      return stagingFailure(state, 'catalogue-part-out-of-order');
    }
    const head = state.heap[0];
    const snapId = head && (head.t === 'cat.snapshot.part' || head.t === 'cat.snapshot.end') ? head.snapId : record.snapId;
    if (snapId !== record.snapId) return stagingFailure(state, 'catalogue-staged-interleaving');
    const partCount = state.heap.length;
    if (record.part !== partCount) {
      return stagingFailure(state, record.part < partCount ? 'catalogue-part-duplicate' : 'catalogue-part-out-of-order');
    }
    if (partCount + 1 > TRUNK_CATALOGUE_MAX_PARTS) return stagingFailure(state, 'catalogue-too-large');
    const staged = { ...next, heap: Object.freeze([...state.heap, record]) };
    const bytes = staged.stagedBytesBefore + staged.heap.reduce((total, entry) => total + jcsByteLength(entry), 0);
    if (bytes > TRUNK_SNAPSHOT_MAX_BYTES) return stagingFailure(staged, 'catalogue-too-large');
    return { ok: true, state: Object.freeze(staged) };
  }

  const head = state.heap[0];
  const headSnapId = head && (head.t === 'cat.snapshot.part' || head.t === 'cat.snapshot.end') ? head.snapId : record.snapId;
  if (headSnapId !== record.snapId) return stagingFailure(state, 'catalogue-staged-interleaving');
  const parts = state.heap.filter((entry): entry is TrunkCatalogueSnapshot => entry.t === 'cat.snapshot.part');
  if (record.partCount !== parts.length) return stagingFailure(state, 'catalogue-end-mismatch');
  const stagedRows = parts.flatMap((entry) => entry.rows);
  if (record.totalRows !== stagedRows.length) return stagingFailure(state, 'catalogue-end-mismatch');
  if (new Set(stagedRows.map((row) => row.sid)).size !== stagedRows.length) {
    return stagingFailure(state, 'catalogue-end-mismatch');
  }
  const bytes = state.stagedBytesBefore + [...state.heap, record].reduce((total, entry) => total + jcsByteLength(entry), 0);
  if (bytes > TRUNK_SNAPSHOT_MAX_BYTES) return stagingFailure({ ...next, heap: Object.freeze([...state.heap, record]) }, 'catalogue-too-large');
  return {
    ok: true,
    // `next.heap` still carries the staged parts: the end record is part of the sequence.
    // `next.heap` keeps the committed parts until the end record: the end is part of the sequence.
    state: Object.freeze(next),
    committed: Object.freeze({
      nodeId: record.nodeId, snapId: record.snapId,
      rows: Object.freeze(stagedRows), truncatedRows: record.truncatedRows,
    }),
  };
}

export function createTrunkCatalogueStagerState(options: TrunkCatalogueStagerOptions): TrunkCatalogueStagerState {
  return initialStagerState(options);
}
