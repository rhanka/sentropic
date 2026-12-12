// RM-C catalogue wire (SPEC_EVOL_REMOTE_FASTLANE.md §7.2/§7.7 Suites 2–4):
// projection of the first 512 eligible rows in ascending sid order with the
// audited omission count, deterministic cat.snapshot.part / cat.snapshot.end
// / cat.delta records with catSeq and nodeId, the 256 KiB logical snapshot
// cap, and receiver staging that refuses bad order, counts, interleaving,
// trunk node mismatch and budget breaches while retaining the last fully
// applied slice.
import { describe, expect, it } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import { trunkRecordJcsBytes } from '../../src/trunk/wire.js';
import {
  TRUNK_SNAPSHOT_MAX_JCS_BYTES,
  TrunkSnapshotBudget,
  buildTrunkCatalogueDeltas,
  buildTrunkCatalogueSnapshot,
  buildTrunkCatalogueTooLargeErr,
  createTrunkCatalogueStaging as createTrunkCatalogueStagingRaw,
  projectTrunkCatalogue,
  trunkCatalogueChangePlan,
  type TrunkCatalogueSourceRow,
  type TrunkCatalogueStagingOptions,
} from '../../src/trunk/catalogue.js';
import { TRUNK_CAT_ROW_MAX_JCS_BYTES } from '../../src/trunk/records.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate } from '../../src/trunk/state-sync.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkApp } from './link-testkit.js';

// §7.2: the activation gate is mandatory on every trunk runtime surface, so
// a staging under test carries an explicitly open one unless it supplies
// its own (the closed-gate vectors arm their own gate).
const openGate = () => {
  const gate = createTrunkActivationGate({ now: () => 0 });
  gate.activate();
  return gate;
};

// One fresh receiver direction (§7.1) and one authenticated attachment
// (§7.2) per staging under test.
const createTrunkCatalogueStaging = (options: Partial<TrunkCatalogueStagingOptions> = {}) =>
  createTrunkCatalogueStagingRaw({
    sSequencer: createTrunkLinkSequencer(1),
    attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-test' },
    activationGate: openGate(),
    ...options,
  } as TrunkCatalogueStagingOptions);

const ISO = '2025-06-01T12:00:00Z';

const sourceRow = (sid: string, overrides: Record<string, unknown> = {}): TrunkCatalogueSourceRow =>
  ({
    sid,
    name: `name-${sid}`,
    workspaceLabel: `ws-${sid}`,
    cliHost: 'cli.example',
    workStatus: 'running',
    terminalHost: 'ws-01',
    startedAt: ISO,
    ...overrides,
  }) as TrunkCatalogueSourceRow;

const rows = (count: number, prefix = 's-'): TrunkCatalogueSourceRow[] => {
  const width = String(count - 1).length;
  const list: TrunkCatalogueSourceRow[] = [];
  for (let i = 0; i < count; i += 1) list.push(sourceRow(`${prefix}${String(i).padStart(width, '0')}`));
  return list;
};

const stage = (
  staging: ReturnType<typeof createTrunkCatalogueStaging>,
  record: Record<string, unknown>,
): { ok: boolean; code?: string } => staging.stage(record);

describe('trunk catalogue projection', () => {
  it('projects the first 512 rows in ascending sid order and audits omissions', () => {
    const projected = projectTrunkCatalogue(rows(513));
    expect(projected.visible).toHaveLength(512);
    expect(projected.truncatedRows).toBe(1);
    expect(projected.visible[0]?.sid).toBe('s-000');
    expect(projected.visible[511]?.sid).toBe('s-511');

    const inserted = projectTrunkCatalogue([...rows(513), sourceRow('s-0005')]);
    expect(inserted.visible).toHaveLength(512);
    expect(inserted.truncatedRows).toBe(2);

    const removedAtFrontier = projectTrunkCatalogue(rows(513).slice(0, 512));
    expect(removedAtFrontier.visible).toHaveLength(512);
    expect(removedAtFrontier.truncatedRows).toBe(0);

    const removedOmitted = projectTrunkCatalogue([...rows(513).slice(0, 511), rows(513)[512]!]);
    expect(removedOmitted.visible).toHaveLength(512);
    expect(removedOmitted.truncatedRows).toBe(0);
  });

  it('sanitizes escape-dense and oversize labels at projection', () => {
    const projected = projectTrunkCatalogue([sourceRow('s-1', { name: 'a"b\\c', workspaceLabel: 'x'.repeat(65) })]);
    const visible = projected.visible[0] as { name: string; workspaceLabel: string };
    expect(visible.name).toBe('a"b\\c');
    expect(visible.workspaceLabel.endsWith('…')).toBe(true);
    expect(
      validateTrunkRecord({
        v: 1,
        t: 'cat.snapshot.part',
        ch: 1,
        s: 0,
        catSeq: 1,
        nodeId: 'node-1',
        snapId: 'snap-1',
        part: 0,
        rows: projected.visible,
      }),
    ).toEqual({ ok: true });
  });

  it('plans atomic replacements exactly when the omission count or cap membership shifts', () => {
    const steady = projectTrunkCatalogue(rows(10));
    const steadyNext = projectTrunkCatalogue(
      rows(10).map((row) => (row.sid === 's-0' ? sourceRow('s-0', { workStatus: 'idle' }) : row)),
    );
    const steadyPlan = trunkCatalogueChangePlan(steady, steadyNext);
    expect(steadyPlan.kind).toBe('delta');
    if (steadyPlan.kind === 'delta') {
      expect(steadyPlan.upserts).toHaveLength(1);
      expect(steadyPlan.removes).toHaveLength(0);
    }

    const truncated = projectTrunkCatalogue(rows(513));
    const grew = projectTrunkCatalogue([...rows(513), sourceRow('s-0005')]);
    expect(trunkCatalogueChangePlan(truncated, grew).kind).toBe('snapshot');

    const gone = projectTrunkCatalogue(rows(513).slice(0, 511));
    expect(trunkCatalogueChangePlan(truncated, gone).kind).toBe('snapshot');

    const removedOnly = projectTrunkCatalogue([...rows(513).slice(0, 511), rows(513)[512]!]);
    expect(trunkCatalogueChangePlan(truncated, removedOnly).kind).toBe('snapshot');
  });
});

describe('trunk catalogue snapshot records', () => {
  it('encodes the exact-JCS corpus for parts and end records', () => {
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1',
      snapId: 'snap-1',
      rows: [sourceRow('s-1', { name: 'a"b\\c', workspaceLabel: 'w"1' })],
      catSeq: 1,
      s: 0,
    });
    if (!built.ok) throw new Error('expected snapshot build to succeed');
    expect(built.records).toHaveLength(2);
    expect(jcsCanonicalize(built.records[0])).toBe(
      '{"catSeq":1,"ch":1,"nodeId":"node-1","part":0,"rows":[{"cliHost":"cli.example","name":"a\\"b\\\\c","sid":"s-1","startedAt":"2025-06-01T12:00:00Z","terminalHost":"ws-01","workStatus":"running","workspaceLabel":"w\\"1"}],"s":0,"snapId":"snap-1","t":"cat.snapshot.part","v":1}',
    );
    expect(jcsCanonicalize(built.records[1])).toBe(
      '{"catSeq":2,"ch":1,"nodeId":"node-1","partCount":1,"s":1,"snapId":"snap-1","t":"cat.snapshot.end","totalRows":1,"truncatedRows":0,"v":1}',
    );
    expect(built.truncatedRows).toBe(0);
  });

  it('pages 0, 1, 16, 17 and 512 source rows into ordered parts plus one end', () => {
    for (const [count, parts, records] of [
      [0, 0, 1],
      [1, 1, 2],
      [16, 1, 2],
      [17, 2, 3],
      [512, 32, 33],
    ] as const) {
      const built = buildTrunkCatalogueSnapshot({
        nodeId: 'node-1',
        snapId: 'snap-1',
        rows: rows(count),
        catSeq: 1,
        s: 0,
      });
      if (!built.ok) throw new Error(`expected ${count} rows to build`);
      expect(built.records, `${count} rows`).toHaveLength(records);
      expect(built.records[parts], `${count} rows`).toMatchObject({
        t: 'cat.snapshot.end',
        partCount: parts,
        totalRows: count,
      });
      for (let i = 0; i < parts; i += 1) {
        expect(built.records[i]).toMatchObject({ t: 'cat.snapshot.part', part: i, catSeq: i + 1, s: i });
      }
      for (const record of built.records) {
        expect(validateTrunkRecord(record), `${count} rows ${(record as { t: string }).t}`).toEqual({ ok: true });
        trunkRecordJcsBytes(record);
      }
    }
  });

  it('keeps the 512-row frontier inside the 254 208-byte arithmetic bound', () => {
    expect(512 * TRUNK_CAT_ROW_MAX_JCS_BYTES + 33 * 256).toBe(254208);
    expect(254208).toBeLessThan(TRUNK_SNAPSHOT_MAX_JCS_BYTES);
    const wide = rows(512).map((row) =>
      sourceRow(row.sid, {
        name: 'n'.repeat(64),
        workspaceLabel: 'w'.repeat(64),
        cliHost: 'c'.repeat(16),
        workStatus: 'k'.repeat(16),
        terminalHost: 't'.repeat(8),
        startedAt: '2025-06-01T12:00:00.123Z',
        instanceId: 'i'.repeat(36),
        instanceStatus: 'revoked',
      }),
    );
    const budget = new TrunkSnapshotBudget();
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: wide, catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected max-shape snapshot to build');
    for (const record of built.records) {
      expect(budget.add(record)).toBe(true);
    }
    expect(budget.bytes).toBeLessThanOrEqual(254208);
  });

  it('breaches the aggregate guard at 262 145 accumulated bytes, not at 262 144', () => {
    const budget = new TrunkSnapshotBudget();
    expect(budget.add('')).toBe(true);
    expect(budget.bytes).toBe(2);
    expect(budget.add('x'.repeat(262140))).toBe(true);
    expect(budget.bytes).toBe(262144);
    expect(budget.add('x')).toBe(false);
  });
});

describe('trunk catalogue delta records', () => {
  it('splits a legal 17-entry steady-state delta over consecutive records', () => {
    const upserts = rows(12).map((row) => sourceRow(row.sid, { workStatus: 'idle' }));
    const removes = ['g-1', 'g-2', 'g-3', 'g-4', 'g-5'];
    const built = buildTrunkCatalogueDeltas({ nodeId: 'node-1', upserts, removes, catSeq: 4, s: 3 });
    expect(built.records).toHaveLength(2);
    expect(built.records[0]).toMatchObject({ t: 'cat.delta', catSeq: 4, s: 3 });
    expect(built.records[1]).toMatchObject({ t: 'cat.delta', catSeq: 5, s: 4 });
    expect((built.records[0] as { upserts: unknown[] }).upserts).toHaveLength(12);
    expect((built.records[0] as { removes: unknown[] }).removes).toHaveLength(4);
    expect((built.records[1] as { upserts: unknown[] }).upserts).toHaveLength(0);
    expect((built.records[1] as { removes: unknown[] }).removes).toHaveLength(1);
    for (const record of built.records) {
      expect(validateTrunkRecord(record)).toEqual({ ok: true });
    }
  });
});

describe('trunk catalogue staging', () => {
  it('reassembles parts and end into the applied slice', () => {
    const staging = createTrunkCatalogueStaging();
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1',
      snapId: 'snap-1',
      rows: rows(17),
      catSeq: 1,
      s: 0,
    });
    if (!built.ok) throw new Error('expected build');
    for (const record of built.records) expect(stage(staging, record).ok).toBe(true);
    const slice = staging.slice('node-1');
    expect(slice?.rows).toHaveLength(17);
    expect(slice?.snapId).toBe('snap-1');
    expect(slice?.truncatedRows).toBe(0);
  });

  it('refuses duplicate and skipped part indexes and catSeq repeats or skips', () => {
    const staging = createTrunkCatalogueStaging();
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1',
      snapId: 'snap-1',
      rows: rows(33),
      catSeq: 1,
      s: 0,
    });
    if (!built.ok) throw new Error('expected build');
    expect(stage(staging, built.records[0]).ok).toBe(true);
    expect(stage(staging, built.records[0])).toMatchObject({ ok: false, code: 'catalogue-duplicate-part' });
    // The refusal discards staging: part 1 now arrives with nothing open.
    expect(stage(staging, built.records[1])).toMatchObject({ ok: false, code: 'catalogue-skipped-part' });
    const repeated = createTrunkCatalogueStaging();
    expect(stage(repeated, built.records[0]).ok).toBe(true);
    expect(stage(repeated, { ...built.records[1], catSeq: 1 })).toMatchObject({ ok: false, code: 'catalogue-cat-seq' });
    const skipped = createTrunkCatalogueStaging();
    expect(stage(skipped, built.records[0]).ok).toBe(true);
    expect(stage(skipped, { ...built.records[1], catSeq: 3 })).toMatchObject({ ok: false, code: 'catalogue-cat-seq' });
  });

  it('refuses an end with wrong counters and keeps the slice unapplied', () => {
    const staging = createTrunkCatalogueStaging();
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1',
      snapId: 'snap-1',
      rows: rows(33),
      catSeq: 1,
      s: 0,
    });
    if (!built.ok) throw new Error('expected build');
    stage(staging, built.records[0]);
    stage(staging, built.records[1]);
    stage(staging, built.records[2]);
    expect(stage(staging, { ...built.records[3], partCount: 1 })).toMatchObject({ ok: false, code: 'catalogue-end-count-mismatch' });
    expect(staging.slice('node-1')).toBeNull();
    // A bad end discards staging: the correct end cannot resume it.
    expect(stage(staging, built.records[3])).toMatchObject({ ok: false, code: 'catalogue-unknown-snapshot' });
  });

  it('refuses interleaved snapshots on one node but not sibling nodes on one socket', () => {
    const staging = createTrunkCatalogueStaging();
    const a = buildTrunkCatalogueSnapshot({ nodeId: 'node-a', snapId: 'snap-a', rows: rows(17, 'a-'), catSeq: 1, s: 0 });
    // The refused interleaved end consumed the link-wide s 2 (§7.1), so
    // node-b's records continue at s 3 while catSeq restarts at 3.
    const b = buildTrunkCatalogueSnapshot({ nodeId: 'node-b', snapId: 'snap-b', rows: rows(17, 'b-'), catSeq: 3, s: 3 });
    if (!a.ok || !b.ok) throw new Error('expected builds');
    expect(stage(staging, a.records[0]).ok).toBe(true); // catSeq 1, node-a part 0
    expect(stage(staging, a.records[1]).ok).toBe(true); // catSeq 2, node-a part 1
    expect(stage(staging, { ...a.records[2], snapId: 'snap-x' })).toMatchObject({ ok: false, code: 'catalogue-interleaved' });
    // The interleaved end discards node-a staging; node-b is unaffected.
    expect(stage(staging, b.records[0]).ok).toBe(true); // catSeq 3, node-b part 0
    expect(stage(staging, a.records[2]!)).toMatchObject({ ok: false, code: 'catalogue-unknown-snapshot' });
    expect(stage(staging, b.records[1]).ok).toBe(true); // node-b part 1
    expect(stage(staging, b.records[2]).ok).toBe(true); // node-b end
    expect(staging.slice('node-a')).toBeNull();
    expect(staging.slice('node-b')?.rows).toHaveLength(17);
    expect(staging.slice('node-b')?.rows[0]).toMatchObject({ sid: 'b-00' });
  });

  it('refuses a trunk node mismatch against the authenticated attachment', () => {
    const staging = createTrunkCatalogueStaging({ nodeId: 'node-a' });
    const a = buildTrunkCatalogueSnapshot({ nodeId: 'node-a', snapId: 'snap-a', rows: rows(1, 'a-'), catSeq: 1, s: 0 });
    const b = buildTrunkCatalogueSnapshot({ nodeId: 'node-b', snapId: 'snap-b', rows: rows(1, 'b-'), catSeq: 2, s: 1 });
    if (!a.ok || !b.ok) throw new Error('expected builds');
    expect(stage(staging, a.records[0]).ok).toBe(true);
    expect(stage(staging, a.records[1]).ok).toBe(true);
    expect(stage(staging, b.records[0])).toMatchObject({ ok: false, code: 'catalogue-node-mismatch' });
  });

  it('discards staging on a budget breach and retains the previous slice', () => {
    const staging = createTrunkCatalogueStaging({ snapshotMaxJcsBytes: 500 });
    const first = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 0 });
    if (!first.ok) throw new Error('expected build');
    for (const record of first.records) expect(stage(staging, record).ok).toBe(true);
    expect(staging.slice('node-1')?.snapId).toBe('snap-1');

    const wide = rows(40).map((row) => sourceRow(row.sid, { name: 'n'.repeat(60), workspaceLabel: 'w'.repeat(60) }));
    const second = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-2', rows: wide, catSeq: 3, s: 2 });
    if (!second.ok) throw new Error('expected build');
    let breached = false;
    for (const record of second.records) {
      const result = stage(staging, record);
      if (!result.ok) {
        expect(result.code).toBe('catalogue-too-large');
        breached = true;
        break;
      }
    }
    expect(breached).toBe(true);
    expect(staging.slice('node-1')?.snapId).toBe('snap-1');
    expect(staging.slice('node-1')?.rows).toHaveLength(1);
  });

  it('applies validated deltas to the slice by sid', () => {
    const staging = createTrunkCatalogueStaging();
    const snapshot = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(3), catSeq: 1, s: 0 });
    if (!snapshot.ok) throw new Error('expected build');
    for (const record of snapshot.records) stage(staging, record);
    const deltas = buildTrunkCatalogueDeltas({
      nodeId: 'node-1',
      upserts: [sourceRow('s-1', { workStatus: 'idle' })],
      removes: ['s-2'],
      catSeq: 3,
      s: 2,
    });
    expect(deltas.records).toHaveLength(1);
    expect(stage(staging, deltas.records[0]).ok).toBe(true);
    const slice = staging.slice('node-1');
    expect(slice?.rows).toHaveLength(2);
    expect(slice?.rows.map((row) => (row as { sid: string }).sid)).toEqual(['s-0', 's-1']);
    expect(slice?.rows[1]).toMatchObject({ workStatus: 'idle' });
  });

  it('refuses a delta interleaved into an open snapshot and discards staging', () => {
    const staging = createTrunkCatalogueStaging();
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(17), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    expect(stage(staging, built.records[0]).ok).toBe(true);
    const delta = { v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 2, nodeId: 'node-1', upserts: [], removes: ['s-0'] };
    expect(stage(staging, delta)).toMatchObject({ ok: false, code: 'catalogue-interleaved' });
    expect(stage(staging, built.records[2]!)).toMatchObject({ ok: false, code: 'catalogue-unknown-snapshot' });
    expect(staging.slice('node-1')).toBeNull();
  });

  it('discards staging on a bad end so the correct end cannot resume it', () => {
    const staging = createTrunkCatalogueStaging();
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(17), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    for (const record of built.records.slice(0, 2)) expect(stage(staging, record).ok).toBe(true);
    expect(stage(staging, { ...built.records[2], totalRows: 16 })).toMatchObject({ ok: false, code: 'catalogue-end-count-mismatch' });
    expect(stage(staging, built.records[2]!)).toMatchObject({ ok: false, code: 'catalogue-unknown-snapshot' });
    expect(staging.slice('node-1')).toBeNull();
  });

  it('refuses duplicate sids, inconsistent truncation, a gapped s and a first catSeq above 1 at end', () => {
    const dupStaging = createTrunkCatalogueStaging();
    const dup = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1', snapId: 'snap-d', catSeq: 1, s: 0,
      rows: [sourceRow('s-1'), sourceRow('s-1')],
    });
    if (!dup.ok) throw new Error('expected build');
    expect(stage(dupStaging, dup.records[0]!).ok).toBe(true);
    expect(stage(dupStaging, dup.records[1]!)).toMatchObject({ ok: false, code: 'catalogue-duplicate-sid' });
    expect(dupStaging.slice('node-1')).toBeNull();

    const truncStaging = createTrunkCatalogueStaging();
    const trunc = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-t', rows: rows(17), catSeq: 1, s: 0 });
    if (!trunc.ok) throw new Error('expected build');
    for (const record of trunc.records.slice(0, 2)) expect(stage(truncStaging, record).ok).toBe(true);
    expect(stage(truncStaging, { ...trunc.records[2], truncatedRows: 1 })).toMatchObject({
      ok: false, code: 'catalogue-truncated-inconsistent',
    });

    const gapStaging = createTrunkCatalogueStaging();
    const gap = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-g', rows: rows(17), catSeq: 1, s: 0 });
    if (!gap.ok) throw new Error('expected build');
    expect(stage(gapStaging, gap.records[0]!).ok).toBe(true);
    expect(stage(gapStaging, { ...gap.records[1], s: 5 })).toMatchObject({ ok: false, code: 'catalogue-s-sequence' });
    expect(stage(gapStaging, gap.records[1]!)).toMatchObject({ ok: false, code: 'catalogue-skipped-part' });

    const firstStaging = createTrunkCatalogueStaging();
    const first = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-f', rows: rows(1), catSeq: 5, s: 0 });
    if (!first.ok) throw new Error('expected build');
    expect(stage(firstStaging, first.records[0]!)).toMatchObject({ ok: false, code: 'catalogue-cat-seq' });
  });

  it('refuses a record above the 8 192-byte guard before schema checks', () => {
    const staging = createTrunkCatalogueStaging();
    const oversize = {
      v: 1, t: 'cat.snapshot.part', ch: 1, s: 0, catSeq: 1, nodeId: 'node-1', snapId: 'snap-1', part: 0,
      rows: [sourceRow('s-0', { name: 'n'.repeat(9000) })],
    };
    expect(stage(staging, oversize)).toMatchObject({ ok: false, code: 'catalogue-record-oversize' });
  });

  it('audits a change in the omission count exactly once per change', () => {
    const audits: { nodeId: string; previous: number; truncatedRows: number }[] = [];
    const staging = createTrunkCatalogueStaging({ onTruncatedRows: (event) => audits.push(event) });
    const first = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(513), catSeq: 1, s: 0 });
    if (!first.ok) throw new Error('expected build');
    for (const record of first.records) expect(stage(staging, record).ok).toBe(true);
    expect(audits).toEqual([{ nodeId: 'node-1', previous: 0, truncatedRows: 1 }]);
    expect(staging.slice('node-1')?.truncatedRows).toBe(1);

    const again = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-2', rows: rows(513), catSeq: 34, s: 33 });
    if (!again.ok) throw new Error('expected build');
    for (const record of again.records) expect(stage(staging, record).ok).toBe(true);
    expect(audits).toHaveLength(1);
  });

  it('contains a throwing truncation audit callback without losing the admitted snapshot', () => {
    const staging = createTrunkCatalogueStaging({
      onTruncatedRows: () => { throw new Error('audit sink unavailable'); },
    });
    const first = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(513), catSeq: 1, s: 0 });
    if (!first.ok) throw new Error('expected build');
    for (const record of first.records) expect(stage(staging, record)).toEqual({ ok: true });
    expect(staging.slice('node-1')?.truncatedRows).toBe(1);
    expect(staging.slice('node-1')?.rows).toHaveLength(512);
    // catSeq advanced exactly once per record despite the audit failure:
    // the next snapshot continues at 34 instead of replaying the end.
    const again = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-2', rows: rows(513), catSeq: 34, s: 33 });
    if (!again.ok) throw new Error('expected build');
    for (const record of again.records) expect(stage(staging, record).ok).toBe(true);
  });

  it('keeps dispatcher admission defined when the link catalogue audit callback throws', () => {
    const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-test' };
    const link = createTrunkTestLink({ attachment: scope, authorizedNodes: ['node-1'], role: 'app' });
    activateTrunkApp(link, scope);
    const receiver = createTrunkCatalogueStagingRaw({
      attachment: scope,
      link,
      onTruncatedRows: () => { throw new Error('audit sink unavailable'); },
    });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(513), catSeq: 1, s: 2 });
    if (!built.ok) throw new Error('expected build');
    for (const record of built.records) expect(receiver.stage(record)).toEqual({ ok: true });
    expect(receiver.slice('node-1')?.truncatedRows).toBe(1);
    expect(link.phase()).toBe('ACTIVE');
    expect(link.termination()).toBeNull();
    const delta = { v: 1, t: 'cat.delta', ch: 1, s: 35, catSeq: 34, nodeId: 'node-1', upserts: [], removes: ['s-000'] };
    expect(receiver.stage(delta)).toEqual({ ok: true });
    expect(receiver.slice('node-1')?.rows).toHaveLength(511);
  });

  it('skips an empty change set instead of emitting an empty delta', () => {
    expect(buildTrunkCatalogueDeltas({ nodeId: 'node-1', upserts: [], removes: [], catSeq: 1, s: 0 }).records).toEqual([]);
  });

  it('follows the per-direction s across all channels, not a channel-1 private counter', () => {
    const receiverS = createTrunkLinkSequencer(1);
    const staging = createTrunkCatalogueStaging({ sSequencer: receiverS });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(17), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    expect(stage(staging, built.records[0]!).ok).toBe(true); // s 0
    // A channel-0 ping in the same direction legally consumes s 1; the
    // receiver observes it on the shared link sequencer (§7.1).
    expect(receiverS.observe(1)).toBe(true);
    expect(stage(staging, { ...built.records[1], s: 2 }).ok).toBe(true);
    expect(stage(staging, { ...built.records[2], s: 3 }).ok).toBe(true);
    expect(staging.slice('node-1')?.rows).toHaveLength(17);
  });

  it('pins s = 0 on the first record of a generation and requires the receiver sequencer', () => {
    expect(() => createTrunkCatalogueStagingRaw({} as never)).toThrow(TypeError);
    const staging = createTrunkCatalogueStaging({ sSequencer: createTrunkLinkSequencer(1) });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 5 });
    if (!built.ok) throw new Error('expected build');
    expect(stage(staging, built.records[0]!)).toMatchObject({ ok: false, code: 'catalogue-s-sequence' });
  });

  it('observes the link-wide s exactly once per received record, even when the record is refused', () => {
    const receiverS = createTrunkLinkSequencer(1);
    const staging = createTrunkCatalogueStaging({ sSequencer: receiverS });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(17), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    // A record refused for its content still consumed its own link-wide s:
    // the receiver observed it once, in receive order (§7.1).
    expect(stage(staging, { ...built.records[0], catSeq: 7 })).toMatchObject({ ok: false, code: 'catalogue-cat-seq' });
    expect(receiverS.peek()).toBe(1);
    // A repeated s is refused without consuming a second slot.
    expect(stage(staging, built.records[0]!)).toMatchObject({ ok: false, code: 'catalogue-s-sequence' });
    expect(receiverS.peek()).toBe(1);
    // The link therefore stays aligned: the next record continues at s = 1.
    expect(stage(staging, { ...built.records[0], s: 1 }).ok).toBe(true);
    expect(receiverS.peek()).toBe(2);
  });

  it('never resets the shared link sequencer from channel-1 staging', () => {
    const receiverS = createTrunkLinkSequencer(1);
    const staging = createTrunkCatalogueStaging({ sSequencer: receiverS });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    for (const record of built.records) expect(stage(staging, record).ok).toBe(true);
    staging.reset();
    // Catalogue staging is one channel of a shared direction: its reset
    // clears slices and catSeq only, never the link-wide s (§7.1).
    expect(receiverS.peek()).toBe(2);
    expect(stage(staging, built.records[0]!)).toMatchObject({ ok: false, code: 'catalogue-s-sequence' });
  });

  it('requires the trunk activation gate: catalogue staging is never opt-in', () => {
    expect(() => createTrunkCatalogueStagingRaw({
      sSequencer: createTrunkLinkSequencer(1),
      attachment: { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-test' },
    } as never)).toThrow(TypeError);
  });

  it('keeps catalogue staging closed until the activation gate opens', () => {
    const gate = createTrunkActivationGate({ now: () => 0 });
    gate.arm();
    const staging = createTrunkCatalogueStaging({ activationGate: gate });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    expect(stage(staging, built.records[0]!)).toMatchObject({ ok: false, code: 'sync-state-invalid' });
    expect(gate.activate()).toBe(true);
    for (const record of built.records) expect(stage(staging, record).ok).toBe(true);
    expect(staging.slice('node-1')?.rows).toHaveLength(1);
  });

  it('builds the mandatory catalogue-too-large err record', () => {
    const err = buildTrunkCatalogueTooLargeErr(4);
    if (!err.ok) throw new Error('expected err to build');
    expect(err.record).toMatchObject({ v: 1, t: 'err', ch: 1, s: 4, code: 'catalogue-too-large', retryable: false });
    expect(validateTrunkRecord(err.record)).toEqual({ ok: true });
  });
});

// N5: a closed-gate catalogue record was never admitted, so it consumes no
// link-wide `s` slot, while a received-record refusal has already consumed
// its own — and both terminate the link (§7.3 rule 4) instead of leaving a
// violated sequence counter behind on a live connection.
describe('trunk catalogue refusal ownership against the trunk link', () => {
  const LINK_ATTACHMENT = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-test' } as const;

  // The staging under test is the app side: it observes node→app (§7.2).
  const openReceiver = () => createTrunkTestLink({
    attachment: LINK_ATTACHMENT,
    authorizedNodes: ['node-1'],
    role: 'app',
  });

  it('refuses to mix a link with hand-wired shared state', () => {
    expect(() => createTrunkCatalogueStagingRaw({
      attachment: LINK_ATTACHMENT,
      sSequencer: createTrunkLinkSequencer(1),
      activationGate: openGate(),
      link: openReceiver(),
    } as never)).toThrow(TypeError);
    expect(() => createTrunkCatalogueStagingRaw({
      link: openReceiver(),
      attachment: { meshId: 'remote-prod', tenantId: 'other', enrolmentRef: 'er-test' },
    } as never)).toThrow(TypeError);
  });

  it('observes a closed-gate catalogue record once and closes the link', () => {
    const link = openReceiver();
    const staging = createTrunkCatalogueStagingRaw({ attachment: LINK_ATTACHMENT, link });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 0 });
    if (!built.ok) throw new Error('expected build');
    expect(staging.stage(built.records[0]!)).toEqual({
      ok: false, code: 'sync-state-invalid', closesLink: true, preAdmission: false,
    });
    // The complete current envelope consumes one slot and stages nothing.
    // The counters outlive the link (I1: every capability died with it), so
    // the slot accounting is read from the frozen aggregate snapshot.
    expect(link.snapshot().sequences['node-to-app']).toBe(1);
    expect(staging.slice('node-1')).toBeNull();
    // §7.2/§7.3 rule 4: catalogue traffic before state.active closes the
    // connection, so the link is terminated, not merely refused here.
    expect(link.termination()).toEqual({ code: 'sync-state-invalid', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('observes the slot of a received catalogue record before closing the link on refusal', () => {
    const link = openReceiver();
    // §7.2 app side: the receiver is operational once its own activation
    // completed, so `auth` (s = 0) and the `state.applied` acknowledgement
    // (s = 1) already occupy node→app slots.
    activateTrunkApp(link, LINK_ATTACHMENT);
    const staging = createTrunkCatalogueStagingRaw({ attachment: LINK_ATTACHMENT, link });
    const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'snap-1', rows: rows(1), catSeq: 1, s: 2 });
    if (!built.ok) throw new Error('expected build');
    expect(staging.stage(built.records[0]!).ok).toBe(true);
    const broken = { ...built.records[1]!, catSeq: 9 };
    expect(staging.stage(broken)).toEqual({
      ok: false, code: 'catalogue-cat-seq', closesLink: true, preAdmission: false,
    });
    // The received records consumed their own link-wide slots (§7.1) …
    expect(link.snapshot().sequences['node-to-app']).toBe(4);
    // … the divergence still discards staging (§7.3 rule 4) …
    expect(staging.slice('node-1')).toBeNull();
    // … and it terminates the link, so no further record is judged on it.
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});
