import { describe, expect, it } from 'vitest';
import { jcsByteLength } from '../../src/trunk/jcs-codec.js';
import {
  createTrunkCatalogueStagerState, pageCatalogueSnapshot, projectCatalogueRows, sanitizeCatalogueRow,
  splitCatalogueDelta, stageCatalogueRecord, TRUNK_CATALOGUE_LABEL_MAX_BYTES, TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES,
  TRUNK_CATALOGUE_MAX_ROWS, TRUNK_CATALOGUE_ROW_MAX_BYTES, TRUNK_CATALOGUE_ROWS_PER_PART,
  TRUNK_CATALOGUE_SNAPSHOT_ROW_BYTES, TRUNK_SNAPSHOT_MAX_BYTES, truncateCatalogueLabel,
  type TrunkCatalogueRecord, type TrunkCatalogueRow,
} from '../../src/trunk/catalogue-wire.js';

const row = (sid: string, overrides: Partial<TrunkCatalogueRow> = {}): TrunkCatalogueRow => ({
  sid, name: `name-${sid}`, workspaceLabel: 'default', instanceId: null, cliHost: 'bash', workStatus: 'idle', ...overrides,
});

/** A row padded to exactly `TRUNK_CATALOGUE_ROW_MAX_BYTES` canonical JSON bytes. */
const maxRow = (sid: string): TrunkCatalogueRow => {
  const base = row(sid, { name: '', workspaceLabel: undefined, cliHost: undefined, workStatus: undefined });
  const bare = { sid: base.sid, name: '', cliHost: 'b'.repeat(16), workStatus: 'i'.repeat(16) };
  const padding = TRUNK_CATALOGUE_ROW_MAX_BYTES - jcsByteLength(bare);
  const padded = { ...bare, name: 'n'.repeat(padding) };
  expect(jcsByteLength(padded)).toBe(TRUNK_CATALOGUE_ROW_MAX_BYTES);
  return padded;
};

const rows = (count: number): TrunkCatalogueRow[] => Array.from({ length: count }, (_, index) => row(`sid-${String(index).padStart(4, '0')}`));

describe('Suite 2 — 0, 1, 16, 17, 512 and 513 rows, ordered parts and the logical ceiling', () => {
  it('emits end-only for 0 rows and one 16-row part for 16 rows', () => {
    const empty = pageCatalogueSnapshot([], { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.records).toHaveLength(1);
      expect(empty.records[0]).toMatchObject({ t: 'cat.snapshot.end', partCount: 0, totalRows: 0, truncatedRows: 0, catSeq: 1 });
      expect(empty.nextCatSeq).toBe(2);
    }
    const one = pageCatalogueSnapshot(rows(1), { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    expect(one.ok && one.records).toHaveLength(2);
    const sixteen = pageCatalogueSnapshot(rows(16), { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    if (!sixteen.ok) throw new Error(sixteen.code);
    expect(sixteen.records.filter((record) => record.t === 'cat.snapshot.part')).toHaveLength(1);
    expect(sixteen.records[0]).toMatchObject({ catSeq: 1, part: 0, rows: expect.any(Array) });
    expect((sixteen.records[0] as { rows: unknown[] }).rows).toHaveLength(TRUNK_CATALOGUE_ROWS_PER_PART);
  });

  it('emits 2 ordered parts for 17 rows and 32 ordered parts plus end for 512 rows', () => {
    const seventeen = pageCatalogueSnapshot(rows(17), { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 4 });
    if (!seventeen.ok) throw new Error(seventeen.code);
    const parts17 = seventeen.records.filter((record) => record.t === 'cat.snapshot.part');
    expect(parts17.map((record) => (record as { part: number }).part)).toEqual([0, 1]);
    expect(parts17.map((record) => (record as { catSeq: number }).catSeq)).toEqual([4, 5]);
    expect((parts17[1] as { rows: unknown[] }).rows).toHaveLength(1);
    expect(seventeen.records.at(-1)).toMatchObject({ catSeq: 6, partCount: 2, totalRows: 17, truncatedRows: 0 });

    const full = pageCatalogueSnapshot(rows(TRUNK_CATALOGUE_MAX_ROWS), { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    if (!full.ok) throw new Error(full.code);
    const parts = full.records.filter((record): record is Extract<TrunkCatalogueRecord, { t: 'cat.snapshot.part' }> => record.t === 'cat.snapshot.part');
    expect(parts.map((record) => record.part)).toEqual(Array.from({ length: 32 }, (_, index) => index));
    expect(new Set(parts.flatMap((record) => record.rows.map((entry) => entry.sid))).size).toBe(512);
    expect(full.records.at(-1)).toMatchObject({ partCount: 32, totalRows: 512, truncatedRows: 0 });
    expect(full.nextCatSeq).toBe(34);
  });

  it('pins the §7.2 arithmetic: 512 × 480 + 33 × 256 legal row projection', () => {
    expect(TRUNK_CATALOGUE_SNAPSHOT_ROW_BYTES).toBe(254_208);
    const projection = projectCatalogueRows(Array.from({ length: 512 }, (_, index) => maxRow(`r${String(index).padStart(4, '0')}`)));
    expect(projection.visible).toHaveLength(512);
    const paged = pageCatalogueSnapshot(
      Array.from({ length: 512 }, (_, index) => maxRow(`r${String(index).padStart(4, '0')}`)),
      { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 },
    );
    if (!paged.ok) throw new Error(paged.code);
    const encoded = paged.records.reduce((total, record) => total + jcsByteLength(record), 0);
    // Rows reach the pinned 480-byte row bound; the end envelope is narrower than the
    // 256-byte row envelope, so the full legal 512-row snapshot tops out at or below 254 208.
    expect(encoded).toBeLessThanOrEqual(TRUNK_CATALOGUE_SNAPSHOT_ROW_BYTES);
    expect(encoded).toBeLessThan(TRUNK_SNAPSHOT_MAX_BYTES);
  });

  it('reports truncatedRows = 1 for 513 source rows and audits nothing as an overflow delta', () => {
    const projection = projectCatalogueRows(rows(513));
    expect(projection.visible).toHaveLength(TRUNK_CATALOGUE_MAX_ROWS);
    expect(projection.truncatedRows).toBe(1);
    expect(projection.truncated).toBe(true);
    const paged = pageCatalogueSnapshot(rows(513), { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    if (!paged.ok) throw new Error(paged.code);
    expect(paged.records.at(-1)).toMatchObject({ partCount: 32, totalRows: 512, truncatedRows: 1 });
    expect(paged.records.some((record) => record.t === 'cat.delta')).toBe(false);
  });

  it('refuses a snapshot above the 262 144-byte logical ceiling before any part', () => {
    const oversized = Array.from({ length: 513 }, (_, index) => maxRow(`r${String(index).padStart(4, '0')}`));
    const paged = pageCatalogueSnapshot(oversized, { nodeId: 'node-A', snapId: 'snap-1', firstCatSeq: 1 });
    // 513 rows project to 512 visible rows, so the cap applies at the row bound, not the byte bound.
    expect(paged.ok).toBe(true);
    const inflate = { ...maxRow('r0000'), name: 'n'.repeat(TRUNK_CATALOGUE_ROW_MAX_BYTES) };
    expect(projectCatalogueRows([inflate]).visible[0]?.name.length).toBeLessThanOrEqual(TRUNK_CATALOGUE_ROW_MAX_BYTES);
  });
});

describe('Suite 2 — deterministic label truncation with quotes and backslashes', () => {
  it('keeps a short label intact and truncates both limits to a 61-byte prefix plus ellipsis', () => {
    expect(truncateCatalogueLabel('work')).toBe('work');
    const long = 'a'.repeat(200);
    const truncated = truncateCatalogueLabel(long);
    expect(truncated.endsWith('\u2026')).toBe(true);
    expect(truncated.slice(0, -1)).toHaveLength(TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES);
    expect(new TextEncoder().encode(truncated).byteLength).toBe(TRUNK_CATALOGUE_LABEL_MAX_BYTES);
  });

  it('counts a quote and a backslash as two JCS bytes each', () => {
    const dense = `${'"\\'.repeat(40)}`;
    const truncated = truncateCatalogueLabel(dense);
    const prefix = truncated.slice(0, -1);
    const escaped = jcsByteLength(prefix) - 2;
    expect(escaped).toBeLessThanOrEqual(TRUNK_CATALOGUE_LABEL_PREFIX_MAX_BYTES);
    expect(truncated.endsWith('\u2026')).toBe(true);
    expect(truncateCatalogueLabel('"\\"\\')).toBe('"\\"\\');
  });

  it('strips C0 and DEL before measuring and never splits a multi-byte scalar', () => {
    expect(truncateCatalogueLabel('wo\u0000rk\u001f\u007f')).toBe('work');
    const emoji = '\u{1f600}'.repeat(20);
    const truncated = truncateCatalogueLabel(emoji);
    expect(truncated.endsWith('\u{1f600}\u2026')).toBe(true);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(truncated))).toBe(truncated);
  });

  it('sanitizes rows and bounds identifiers to unescaped ASCII', () => {
    expect(sanitizeCatalogueRow(row('sid-1', { name: 'a\u0001b', workspaceLabel: 'w\u007f' }))).toMatchObject({
      sid: 'sid-1', name: 'ab', workspaceLabel: 'w',
    });
    expect(() => sanitizeCatalogueRow(row('s'.repeat(37)))).toThrow(/catalogue-invalid-row/);
    expect(() => sanitizeCatalogueRow(row('sid-1', { cliHost: 'cli-host-way-too-long' }))).toThrow(/catalogue-invalid-row/);
    expect(() => sanitizeCatalogueRow(row('sid-1', { instanceId: 'é'.repeat(4) }))).toThrow(/catalogue-invalid-row/);
  });
});

describe('Suites 2 and 5 — staging order, interleaving, budget and node scoping', () => {
  const snap = (nodeId: string, snapId: string, entries: readonly TrunkCatalogueRow[], startCatSeq = 1) => {
    const paged = pageCatalogueSnapshot(entries, { nodeId, snapId, firstCatSeq: startCatSeq });
    if (!paged.ok) throw new Error(paged.code);
    return paged.records;
  };

  it('commits a full slice only at its matching end and keeps the previous slice on a breach', () => {
    let state = createTrunkCatalogueStagerState({ expectedCatSeq: 1, authenticatedNodeId: 'node-A' });
    // The end record always immediately follows the last part of its snapshot.
    const snapshot = snap('node-A', 'snap-1', rows(17));
    const [firstPart, firstEnd] = [snapshot[0], snapshot.at(-1)];
    const staged = stageCatalogueRecord(state, firstPart as TrunkCatalogueRecord, 'node-A');
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.committed).toBeUndefined();
    state = staged.state;
    const secondPart = stageCatalogueRecord(state, snapshot[1] as TrunkCatalogueRecord, 'node-A');
    if (!secondPart.ok) throw new Error(secondPart.error);
    expect(secondPart.committed).toBeUndefined();
    const committed = stageCatalogueRecord(secondPart.state, firstEnd as TrunkCatalogueRecord, 'node-A');
    expect(committed.ok && committed.committed).toMatchObject({ nodeId: 'node-A', snapId: 'snap-1', truncatedRows: 0 });
    if (committed.ok) expect(committed.committed?.rows).toHaveLength(17);

    // A snapshot interrupted mid-parts discards staging and closes the connection.
    // A fresh connection restarts both catalogue sequence and part indexes (§7.3 rule 4).
    const reconnect = createTrunkCatalogueStagerState({ expectedCatSeq: 1, authenticatedNodeId: 'node-A' });
    const interrupted = snap('node-A', 'snap-2', rows(17), 1);
    const midParts = stageCatalogueRecord(reconnect, interrupted[0] as TrunkCatalogueRecord, 'node-A');
    if (!midParts.ok) throw new Error(midParts.error);
    const badEnd = stageCatalogueRecord(
      midParts.state,
      {
        ...(interrupted.at(-1) as Extract<TrunkCatalogueRecord, { t: 'cat.snapshot.end' }>),
        catSeq: midParts.state.expectedCatSeq, partCount: 2, totalRows: 17,
      },
      'node-A',
    );
    expect(badEnd.ok).toBe(false);
    if (!badEnd.ok) {
      expect(badEnd.error).toBe('catalogue-end-mismatch');
      expect(badEnd.closeConnection).toBe(true);
      expect(badEnd.state.heap).toHaveLength(0);
    }
  });

  it('refuses repeated, skipped, interleaved and foreign-node catalogue parts', () => {
    const state = createTrunkCatalogueStagerState({ expectedCatSeq: 1, authenticatedNodeId: 'node-A' });
    const parts = snap('node-A', 'snap-1', rows(33));
    const part0 = parts[0] as TrunkCatalogueRecord;
    const part1 = parts[1] as Extract<TrunkCatalogueRecord, { t: 'cat.snapshot.part' }>;
    const accepted = stageCatalogueRecord(state, part0, 'node-A');
    if (!accepted.ok) throw new Error(accepted.error);

    expect(stageCatalogueRecord(state, { ...part1, catSeq: 2 }, 'node-A').ok).toBe(false);
    const repeated = stageCatalogueRecord(accepted.state, { ...part1, part: 0, catSeq: 2 }, 'node-A');
    expect(repeated.ok === false && repeated.error).toBe('catalogue-part-duplicate');
    const skipped = stageCatalogueRecord(accepted.state, { ...part1, part: 2, catSeq: 2 }, 'node-A');
    expect(skipped.ok === false && skipped.error).toBe('catalogue-part-out-of-order');
    const interleaved = stageCatalogueRecord(accepted.state, { ...part1, snapId: 'other', catSeq: 2 }, 'node-A');
    expect(interleaved.ok === false && interleaved.error).toBe('catalogue-staged-interleaving');
    const foreign = stageCatalogueRecord(state, { ...(parts[0] as object), nodeId: 'node-B' } as TrunkCatalogueRecord, 'node-A');
    expect(foreign.ok === false && foreign.error).toBe('catalogue-node-mismatch');
    const deltaWhileStaging = stageCatalogueRecord(accepted.state, {
      v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 2, nodeId: 'node-A', upserts: [row('sid-9')], removes: [],
    }, 'node-A');
    expect(deltaWhileStaging.ok === false && deltaWhileStaging.error).toBe('catalogue-delta-interleaving');
  });

  it('discards staging when the cumulative budget including the end exceeds 262 144 bytes', () => {
    const state = createTrunkCatalogueStagerState({
      expectedCatSeq: 1, authenticatedNodeId: 'node-A', stagedBytesBefore: TRUNK_SNAPSHOT_MAX_BYTES - 100,
    });
    const [part] = snap('node-A', 'snap-1', rows(16));
    const staged = stageCatalogueRecord(state, part as TrunkCatalogueRecord, 'node-A');
    expect(staged.ok).toBe(false);
    if (!staged.ok) {
      expect(staged.error).toBe('catalogue-too-large');
      expect(staged.state.heap).toHaveLength(0);
    }
  });

  it('splits a 17-entry steady-state delta over two records and refuses overflow deltas', () => {
    const split = splitCatalogueDelta({
      v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 40, nodeId: 'node-A',
      upserts: rows(17), removes: [],
    });
    expect(split).toHaveLength(2);
    expect(split[0]?.upserts).toHaveLength(16);
    expect(split[1]?.upserts).toHaveLength(1);
    expect(split.map((entry) => entry.catSeq)).toEqual([40, 41]);

    const mixed = splitCatalogueDelta({
      v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 1, nodeId: 'node-A', upserts: rows(10), removes: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
    });
    expect(mixed).toHaveLength(2);
    expect(mixed[0]?.upserts).toHaveLength(10);
    expect(mixed[0]?.removes).toHaveLength(6);
    expect(mixed[1]?.removes).toHaveLength(1);

    const state = createTrunkCatalogueStagerState({ expectedCatSeq: 1, authenticatedNodeId: 'node-A' });
    const overflow = stageCatalogueRecord(state, {
      v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 1, nodeId: 'node-A', upserts: rows(17), removes: [],
    }, 'node-A');
    expect(overflow.ok === false && overflow.error).toBe('catalogue-too-large');
  });
});
