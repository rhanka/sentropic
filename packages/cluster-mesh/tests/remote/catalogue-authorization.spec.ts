// RM-C Lot E catalogue authorization end to end (DESIGN-state-model.md §3.4,
// §4.3, I18): no catalogue record reaches staging or publication for a node
// the authenticated attachment does not authorize. A staged page for a foreign
// node is a protocol refusal that closes the connection; a local publish for a
// foreign node is refused before any `s`, ledger or queue slot is consumed, and
// the authorized path keeps the generation's own counter.
import { describe, expect, it } from 'vitest';
import { buildTrunkCatalogueSnapshot, type TrunkCatalogueSourceRow } from '../../src/trunk/catalogue.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import {
  TRUNK_TEST_ATTACHMENT,
  activateTrunkApp,
  activateTrunkLink,
  createTrunkTestLink,
} from './link-testkit.js';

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

const nextIn = (link: TrunkLinkOwner): number => link.snapshot().sequences['node-to-app'];

const nextOut = (link: TrunkLinkOwner): number => link.snapshot().sequences['app-to-node'];

const dispatch = (link: TrunkLinkOwner, record: Record<string, unknown>) =>
  link.dispatchInbound(link.transport(), record);

const appLink = (nodes: readonly string[]): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: nodes, role: 'app' });
  activateTrunkApp(link, SCOPE);
  return link;
};

const nodeLink = (nodes: readonly string[]): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: nodes, role: 'node' });
  activateTrunkLink(link, SCOPE);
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
  sourceRows: TrunkCatalogueSourceRow[],
  catSeq: number,
): Record<string, unknown> => ({
  v: 1,
  t: 'cat.snapshot.part',
  ch: 1,
  s: nextIn(link),
  catSeq,
  nodeId,
  snapId: 'snap-1',
  part: 0,
  rows: sourceRows,
});

const deltaFrom = (nodeId: string): Record<string, unknown> => ({
  v: 1,
  t: 'cat.delta',
  ch: 1,
  nodeId,
  upserts: [],
  removes: ['s-01'],
});

const catalogueCapability = (link: TrunkLinkOwner) =>
  link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 });

describe('RM-C Lot E catalogue authorization (I18)', () => {
  it('refuses to stage a page for a node outside the authenticated attachment', () => {
    const link = appLink(['node-1']);
    const before = nextIn(link);
    expect(dispatch(link, partOn(link, 'node-9', rows(1), 1))).toMatchObject({
      ok: false,
      code: 'catalogue-node-mismatch',
      observed: true,
      terminated: true,
    });
    // The complete current record still consumed its own link-wide slot.
    expect(nextIn(link)).toBe(before + 1);
    expect(link.catalogueSlice('node-9')).toBeNull();
    expect(link.catalogueSlice('node-1')).toBeNull();
  });

  it('refuses a foreign node page that claims an authorized node slice id', () => {
    const link = appLink(['node-1']);
    expect(dispatch(link, partOn(link, 'node-9', rows(1), 1))).toMatchObject({
      ok: false,
      code: 'catalogue-node-mismatch',
      terminated: true,
    });
    // Nothing of the foreign page was staged under the authorized node key.
    expect(link.catalogueSlice('node-1')).toBeNull();
  });

  it('never lets a foreign node page replace an authorized committed slice', () => {
    const link = appLink(['node-1']);
    for (const record of snapshotOn(link, 'node-1', 'snap-1', rows(2), 1)) {
      expect(dispatch(link, record).ok).toBe(true);
    }
    expect(dispatch(link, partOn(link, 'node-9', rows(1), 3))).toMatchObject({
      ok: false,
      code: 'catalogue-node-mismatch',
      observed: true,
      terminated: true,
    });
    expect(link.catalogueSlice('node-1')).toMatchObject({ snapId: 'snap-1', fresh: true });
    expect(link.catalogueSlice('node-1')?.rows).toHaveLength(2);
    expect(link.catalogueSlice('node-9')).toBeNull();
  });

  it('refuses a catalogue publish for an unauthorized node without consuming s', () => {
    const link = nodeLink(['node-1']);
    const before = nextOut(link);
    const queued = link.admittedOutbound().length;
    expect(link.dispatchOutbound(catalogueCapability(link), deltaFrom('node-9')))
      .toEqual({ ok: false, code: 'credit-node-mismatch' });
    expect(nextOut(link)).toBe(before);
    // A local publish refusal is an application refusal: the link stays live.
    expect(link.assertActive()).toEqual({ ok: true });
    expect(link.termination()).toBeNull();
    expect(link.admittedOutbound()).toHaveLength(queued);
  });

  it('publishes for the authorized node and stamps the owner counter', () => {
    const link = nodeLink(['node-1']);
    const capability = catalogueCapability(link);
    const published = link.dispatchOutbound(capability, { ...deltaFrom('node-1'), catSeq: 99 });
    if (!published.ok) throw new Error(`expected publish: ${published.code}`);
    expect(published.s).toBe(2);
    expect(published.record).toMatchObject({ t: 'cat.delta', catSeq: 1, nodeId: 'node-1', ch: 1 });
    expect(link.admittedOutbound().at(-1)).toMatchObject({ catSeq: 1 });

    const second = link.dispatchOutbound(capability, deltaFrom('node-1'));
    if (!second.ok) throw new Error(`expected publish: ${second.code}`);
    expect(second.record).toMatchObject({ catSeq: 2 });
  });

  it('keeps every authorized node of one attachment publishable on the shared counter', () => {
    const link = nodeLink(['node-1', 'node-2']);
    const capability = catalogueCapability(link);
    const fromNode2 = link.dispatchOutbound(capability, deltaFrom('node-2'));
    if (!fromNode2.ok) throw new Error(`expected publish: ${fromNode2.code}`);
    expect(fromNode2.record).toMatchObject({ nodeId: 'node-2', catSeq: 1 });
    const foreign = link.dispatchOutbound(capability, deltaFrom('node-9'));
    expect(foreign).toEqual({ ok: false, code: 'credit-node-mismatch' });
    const back = link.dispatchOutbound(capability, deltaFrom('node-1'));
    if (!back.ok) throw new Error(`expected publish: ${back.code}`);
    expect(back.record).toMatchObject({ catSeq: 2 });
    expect(link.creditLedger(1, 'node-to-app')).toMatchObject({ cumulativeRecords: 2 });
  });

  it('never stages a catalogue record on the hop that sends it', () => {
    const link = nodeLink(['node-1']);
    // §7.2 fixes catalogue traffic node→app: a received page on the node hop is
    // refused by the matrix, observed once, and never reaches staging.
    expect(dispatch(link, {
      ...deltaFrom('node-1'),
      s: link.snapshot().sequences['app-to-node'],
      catSeq: 1,
    })).toMatchObject({ ok: false, observed: true, terminated: false });
    expect(link.catalogueSlice('node-1')).toBeNull();
  });
});
