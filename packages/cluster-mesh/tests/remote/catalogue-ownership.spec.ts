// RM-C Lot E catalogue ownership (DESIGN-state-model.md §4.3, I16, I17):
// the link owner is the only holder of the catalogue sequence space and of
// snapshot staging, so a reconnect restarts catSeq at 1, discards an
// interrupted snapshot, retires a completed slice to history and requires a
// fresh snapshot before any delta. A rejected page preserves the last
// committed slice, and a fresh snapshot replaces a stale baseline in one step.
import { describe, expect, it } from 'vitest';
import {
  buildTrunkCatalogueSnapshot,
  type TrunkCatalogueSourceRow,
  type TrunkCatalogueTruncationAudit,
} from '../../src/trunk/catalogue.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { activateTrunkApp, activateTrunkLink, createTrunkTestLink, TRUNK_TEST_ATTACHMENT } from './link-testkit.js';

const SCOPE = TRUNK_TEST_ATTACHMENT;
const ISO = '2026-12-11T00:00:00.000Z';

const row = (sid: string): TrunkCatalogueSourceRow => ({
  sid,
  name: `name-${sid}`,
  workspaceLabel: `ws-${sid}`,
  cliHost: 'cli-1',
  workStatus: '_working',
  terminalHost: 'node-1',
  startedAt: ISO,
});

const rows = (count: number, prefix = 's-'): TrunkCatalogueSourceRow[] =>
  Array.from({ length: count }, (_, index) => row(`${prefix}${String(index).padStart(2, '0')}`));

/** The prospective next node→app `s` of this hop (§7.1). */
const nextIn = (link: TrunkLinkOwner): number => link.snapshot().sequences['node-to-app'];

const dispatch = (link: TrunkLinkOwner, record: Record<string, unknown>) =>
  link.dispatchInbound(link.transport(), record);

const appLink = (nodes: readonly string[] = ['node-1']): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: nodes, role: 'app' });
  activateTrunkApp(link, SCOPE);
  return link;
};

const nodeLink = (nodes: readonly string[] = ['node-1']): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: nodes, role: 'node' });
  activateTrunkLink(link, SCOPE);
  return link;
};

/** §2.2: a reconnect authenticates a new transport and installs a fresh generation. */
const reconnect = (link: TrunkLinkOwner): TrunkLinkOwner => {
  link.beginGeneration(link.generation() + 1, link.lifecycleToken());
  if (link.role() === 'app') activateTrunkApp(link, SCOPE);
  else activateTrunkLink(link, SCOPE);
  return link;
};

const snapshotOn = (
  link: TrunkLinkOwner,
  nodeId: string,
  snapId: string,
  sourceRows: TrunkCatalogueSourceRow[],
  catSeq: number,
): Record<string, unknown>[] => {
  const built = buildTrunkCatalogueSnapshot({ nodeId, snapId, rows: sourceRows, catSeq, s: nextIn(link) });
  if (!built.ok) throw new Error(`expected snapshot: ${built.code}`);
  return built.records;
};

const partOn = (
  link: TrunkLinkOwner,
  nodeId: string,
  snapId: string,
  sourceRows: TrunkCatalogueSourceRow[],
  catSeq: number,
  part: number,
): Record<string, unknown> => ({
  v: 1,
  t: 'cat.snapshot.part',
  ch: 1,
  s: nextIn(link),
  catSeq,
  nodeId,
  snapId,
  part,
  rows: sourceRows,
});

const endOn = (
  link: TrunkLinkOwner,
  nodeId: string,
  snapId: string,
  catSeq: number,
  partCount: number,
  totalRows: number,
  truncatedRows = 0,
): Record<string, unknown> => ({
  v: 1,
  t: 'cat.snapshot.end',
  ch: 1,
  s: nextIn(link),
  catSeq,
  nodeId,
  snapId,
  partCount,
  totalRows,
  truncatedRows,
});

describe('RM-C Lot E catalogue generation transitions', () => {
  it('starts a fresh generation at catSeq = 1', () => {
    const link = reconnect(appLink());
    expect(dispatch(link, partOn(link, 'node-1', 'snap-1', rows(1), 1, 0)).ok).toBe(true);
    expect(dispatch(link, endOn(link, 'node-1', 'snap-1', 2, 1, 1)).ok).toBe(true);
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });
  });

  it('retires the receiver configuration with its generation', () => {
    const audits: TrunkCatalogueTruncationAudit[] = [];
    const link = appLink(['node-1', 'node-2']);
    link.attachCatalogue({
      nodeId: 'node-1',
      snapshotMaxJcsBytes: 64,
      onTruncatedRows: (event) => audits.push(event),
    });
    reconnect(link);
    // No receiver is attached in the fresh generation, so the previous
    // receiver's node filter and byte ceiling cannot refuse its records …
    expect(dispatch(link, partOn(link, 'node-2', 'snap-1', rows(1, 'b-'), 1, 0)).ok).toBe(true);
    expect(dispatch(link, endOn(link, 'node-2', 'snap-1', 2, 1, 1)).ok).toBe(true);
    // … and its audit callback never observes the new generation.
    for (const record of snapshotOn(link, 'node-1', 'snap-2', rows(513), 3)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    expect(audits).toEqual([]);
    expect(link.catalogueSlice('node-1')?.truncatedRows).toBe(1);
  });

  it('fences a retained receiver surface at its generation', () => {
    const link = appLink();
    const surface = link.attachCatalogue({ nodeId: 'node-1' });
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(3), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    expect(surface.slice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });
    expect(surface.sliceFor(SCOPE, 'node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });

    link.beginGeneration(2, link.lifecycleToken());
    // §4.3/I17: the retained surface belongs to the retired generation and
    // observes nothing of its replacement …
    expect(surface.slice('node-1')).toBeNull();
    expect(surface.sliceFor(SCOPE, 'node-1')).toBeNull();
    // … while cross-generation historical reads stay on the owner API.
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: false });
    expect(link.catalogueSliceFor(SCOPE, 'node-1')).toMatchObject({ snapId: 'snap-1', fresh: false });
  });

  it('refuses a catalogue counter carried over from the previous generation', () => {
    const link = appLink();
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(1), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    reconnect(link);
    // The previous generation ended at catSeq 2; a fresh one only admits 1.
    expect(dispatch(link, partOn(link, 'node-1', 'snap-2', rows(1), 3, 0))).toMatchObject({
      ok: false,
      code: 'catalogue-cat-seq',
      observed: true,
      terminated: true,
    });
  });

  it('discards an interrupted snapshot on reconnect instead of resuming it', () => {
    const link = appLink();
    const [firstPart] = snapshotOn(link, 'node-1', 'snap-1', rows(17), 1);
    expect(dispatch(link, firstPart as Record<string, unknown>).ok).toBe(true);
    expect(link.catalogueSlice('node-1')).toBeNull();
    reconnect(link);
    // The continuation of the interrupted snapshot arrives with nothing open.
    expect(dispatch(link, partOn(link, 'node-1', 'snap-1', rows(1), 1, 1))).toMatchObject({
      ok: false,
      code: 'catalogue-skipped-part',
      observed: true,
      terminated: true,
    });
    expect(link.catalogueSlice('node-1')).toBeNull();
  });

  it('keeps a completed slice as stale history and refuses it as a delta baseline', () => {
    const link = appLink();
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(3), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });

    reconnect(link);
    // §4.3: retained slices are historical data, not fresh-generation authority.
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: false });
    expect(link.catalogueSlice('node-1')?.rows).toHaveLength(3);
    expect(
      dispatch(link, {
        v: 1,
        t: 'cat.delta',
        ch: 1,
        s: nextIn(link),
        catSeq: 1,
        nodeId: 'node-1',
        upserts: [],
        removes: ['s-00'],
      }),
    ).toMatchObject({ ok: false, code: 'catalogue-stale-slice', observed: true, terminated: true });
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: false });
  });

  it('replaces a stale baseline atomically at the fresh end', () => {
    const link = appLink();
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(3), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    reconnect(link);
    // Parts of the replacement never mutate the retained slice …
    expect(dispatch(link, partOn(link, 'node-1', 'snap-2', rows(2), 1, 0)).ok).toBe(true);
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: false });
    expect(link.catalogueSlice('node-1')?.rows).toHaveLength(3);
    // … and one end commits the replacement in a single step.
    expect(dispatch(link, endOn(link, 'node-1', 'snap-2', 2, 1, 2)).ok).toBe(true);
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-2', fresh: true, truncatedRows: 0 });
    expect(link.catalogueSlice('node-1')?.rows.map((entry) => entry.sid)).toEqual(['s-00', 's-01']);
  });

  it('preserves the last committed slice when a rejected page closes the link', () => {
    const link = appLink();
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(3), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    const second = snapshotOn(link, 'node-1', 'snap-2', rows(17), 3);
    expect(dispatch(link, second[0] as Record<string, unknown>).ok).toBe(true);
    expect(dispatch(link, { ...(second[1] as Record<string, unknown>), catSeq: 9 })).toMatchObject({
      ok: false,
      code: 'catalogue-cat-seq',
      observed: true,
      terminated: true,
    });
    // §7.2: the offending connection closes, the last fully applied slice stays.
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });
    expect(link.catalogueSlice('node-1')?.rows).toHaveLength(3);
  });

  it('reads a slice only inside the authenticated attachment', () => {
    const link = appLink();
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(1), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    expect(link.catalogueSliceFor(SCOPE, 'node-1')).toMatchObject({ snapId: 'snap-1' });
    expect(link.catalogueSliceFor({ ...SCOPE, tenantId: 'other-tenant' }, 'node-1')).toBeNull();
    expect(link.catalogueSliceFor({ ...SCOPE, enrolmentRef: 'er-2' }, 'node-1')).toBeNull();
    expect(link.catalogueSlice('node-2')).toBeNull();
  });
});

describe('RM-C Lot E one catalogue counter across authorized nodes', () => {
  it('interleaves two authorized nodes over one catalogue counter', () => {
    const link = appLink(['node-1', 'node-2']);
    // §7.2: the counter spans every authorized node of the connection.
    expect(dispatch(link, partOn(link, 'node-1', 'snap-1', rows(1, 'a-'), 1, 0)).ok).toBe(true);
    expect(dispatch(link, partOn(link, 'node-2', 'snap-2', rows(1, 'b-'), 2, 0)).ok).toBe(true);
    expect(dispatch(link, endOn(link, 'node-1', 'snap-1', 3, 1, 1)).ok).toBe(true);
    expect(dispatch(link, endOn(link, 'node-2', 'snap-2', 4, 1, 1)).ok).toBe(true);
    expect(link.catalogueSlice('node-1')?.rows.map((entry) => entry.sid)).toEqual(['a-00']);
    expect(link.catalogueSlice('node-2')?.rows.map((entry) => entry.sid)).toEqual(['b-00']);
  });

  it('refuses a catalogue sequence repeated across two authorized nodes', () => {
    const link = appLink(['node-1', 'node-2']);
    expect(dispatch(link, partOn(link, 'node-1', 'snap-1', rows(1, 'a-'), 1, 0)).ok).toBe(true);
    expect(dispatch(link, partOn(link, 'node-2', 'snap-2', rows(1, 'b-'), 1, 0))).toMatchObject({
      ok: false,
      code: 'catalogue-cat-seq',
      observed: true,
      terminated: true,
    });
  });

  it('keeps the sending hop on one generation-scoped catalogue counter', () => {
    const link = nodeLink();
    const publish = (nodeId: string) => link.dispatchOutbound(
      link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 }),
      { v: 1, t: 'cat.delta', ch: 1, catSeq: 99, nodeId, upserts: [], removes: ['s-01'] },
    );
    const first = publish('node-1');
    if (!first.ok) throw new Error(`expected publish: ${first.code}`);
    expect(first.record).toMatchObject({ t: 'cat.delta', catSeq: 1, nodeId: 'node-1' });
    expect(first.s).toBe(2);

    reconnect(link);
    const fresh = publish('node-1');
    if (!fresh.ok) throw new Error(`expected publish: ${fresh.code}`);
    expect(fresh.record).toMatchObject({ catSeq: 1 });
    expect(fresh.s).toBe(2);
  });
});
