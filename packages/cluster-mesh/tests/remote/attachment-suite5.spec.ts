// RM-C §7.7 Suite 5: the same nodeId enrolled in two tenants must never
// share catalogue or lane state. Ingestion resolves only the authorized
// attachment (meshId, tenantId, enrolmentRef, nodeId); a same-sid collision
// across tenants stays isolated; a tenant switch starts a fresh scope.
import { describe, expect, it } from 'vitest';
import {
  buildTrunkCatalogueSnapshot,
  createTrunkCatalogueStaging as createTrunkCatalogueStagingRaw,
  trunkAttachmentKey,
  type TrunkCatalogueSourceRow,
  type TrunkCatalogueStagingOptions,
} from '../../src/trunk/catalogue.js';
import {
  createTrunkCreditLane as createTrunkCreditLaneRaw,
  type TrunkCreditLaneOptions,
} from '../../src/trunk/credit.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate } from '../../src/trunk/state-sync.js';

// §7.2: the activation gate is mandatory on every trunk runtime surface;
// these vectors exercise the post-activation runtime, so they run on an
// explicitly open gate.
const openGate = () => {
  const gate = createTrunkActivationGate({ now: () => 0 });
  gate.activate();
  return gate;
};

// One fresh link direction (§7.1) per lane under test.
const createTrunkCreditLane = (
  options: Omit<TrunkCreditLaneOptions, 'sSequencer' | 'activationGate'>
    & Partial<Pick<TrunkCreditLaneOptions, 'sSequencer' | 'activationGate'>>,
) => createTrunkCreditLaneRaw({
  sSequencer: createTrunkLinkSequencer(options.linkGeneration),
  activationGate: openGate(),
  ...options,
} as TrunkCreditLaneOptions);

// One fresh receiver direction (§7.1) per staging under test.
const createTrunkCatalogueStaging = (options: Partial<TrunkCatalogueStagingOptions> = {}) =>
  createTrunkCatalogueStagingRaw({
    sSequencer: createTrunkLinkSequencer(1),
    activationGate: openGate(),
    ...options,
  } as TrunkCatalogueStagingOptions);

const row = (sid: string, name: string): TrunkCatalogueSourceRow => ({
  sid,
  name,
  workspaceLabel: 'ws',
  cliHost: 'cli',
  workStatus: 'running',
  terminalHost: 'ws-01',
  startedAt: '2025-06-01T12:00:00Z',
});

const TENANT_A = { meshId: 'remote-prod', tenantId: 'tenant-a', enrolmentRef: 'er-a' } as const;
const TENANT_B = { meshId: 'remote-prod', tenantId: 'tenant-b', enrolmentRef: 'er-b' } as const;

const feed = (
  staging: ReturnType<typeof createTrunkCatalogueStaging>,
  snapId: string,
  rows: TrunkCatalogueSourceRow[],
): void => {
  const built = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId, rows, catSeq: 1, s: 0 });
  if (!built.ok) throw new Error('expected build');
  for (const record of built.records) expect(staging.stage(record).ok).toBe(true);
};

describe('RM-C Suite 5 attachment isolation', () => {
  it('keys slices by the full attachment tuple, not nodeId alone', () => {
    expect(trunkAttachmentKey(TENANT_A, 'node-1')).not.toBe(trunkAttachmentKey(TENANT_B, 'node-1'));
    const a = createTrunkCatalogueStaging({ attachment: TENANT_A });
    const b = createTrunkCatalogueStaging({ attachment: TENANT_B });
    feed(a, 'snap-a', [row('s-1', 'alpha')]);
    feed(b, 'snap-b', [row('s-1', 'beta')]);
    expect(a.slice('node-1')?.rows[0]?.name).toBe('alpha');
    expect(b.slice('node-1')?.rows[0]?.name).toBe('beta');
    expect(a.sliceFor(TENANT_B, 'node-1')).toBeNull();
    expect(b.sliceFor(TENANT_A, 'node-1')).toBeNull();
    expect(a.sliceFor(TENANT_A, 'node-1')?.snapId).toBe('snap-a');
  });

  it('refuses ingestion for a node outside the authorized attachment', () => {
    const staging = createTrunkCatalogueStaging({ attachment: TENANT_A, nodeId: 'node-1' });
    const foreign = buildTrunkCatalogueSnapshot({
      nodeId: 'node-9', snapId: 'snap-x', rows: [row('s-1', 'alpha')], catSeq: 1, s: 0,
    });
    if (!foreign.ok) throw new Error('expected build');
    expect(staging.stage(foreign.records[0]!)).toEqual({ ok: false, code: 'catalogue-node-mismatch' });
    expect(staging.slice('node-9')).toBeNull();
    expect(staging.sliceFor(TENANT_B, 'node-1')).toBeNull();
  });

  it('starts a fresh credit domain on tenant switch and reset', () => {
    const staging = createTrunkCatalogueStaging({ attachment: TENANT_A });
    feed(staging, 'snap-a', [row('s-1', 'alpha')]);
    expect(staging.slice('node-1')).not.toBeNull();
    staging.reset();
    expect(staging.slice('node-1')).toBeNull();
    const switched = createTrunkCatalogueStaging({ attachment: TENANT_B });
    expect(switched.sliceFor(TENANT_A, 'node-1')).toBeNull();
    feed(switched, 'snap-b', [row('s-1', 'beta')]);
    expect(switched.slice('node-1')?.rows[0]?.name).toBe('beta');
  });

  it('scopes credit-lane delta coalescing to the lane attachment', () => {
    const delta = (status: string) => ({
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1',
      upserts: [{ ...row('s-1', 'x'), workStatus: status }], removes: [] as string[],
    });
    const laneA = createTrunkCreditLane({
      hopId: 'sock-a', direction: 'app-to-browser', ch: 1, linkGeneration: 1,
      attachmentKey: trunkAttachmentKey(TENANT_A, 'node-1'),
    });
    const laneB = createTrunkCreditLane({
      hopId: 'sock-b', direction: 'app-to-browser', ch: 1, linkGeneration: 1,
      attachmentKey: trunkAttachmentKey(TENANT_B, 'node-1'),
    });
    laneA.push('node-1', delta('running'));
    laneB.push('node-1', delta('idle'));
    expect(laneA.pendingCount()).toBe(1);
    expect(laneB.pendingCount()).toBe(1);
    const pulledA = laneA.pull();
    const pulledB = laneB.pull();
    expect((pulledA?.record.upserts as { workStatus: string }[])[0]?.workStatus).toBe('running');
    expect((pulledB?.record.upserts as { workStatus: string }[])[0]?.workStatus).toBe('idle');
  });

  it('requires the authenticated attachment: no staging or lane keys by nodeId alone', () => {
    expect(() => createTrunkCatalogueStagingRaw({
      sSequencer: createTrunkLinkSequencer(1),
      activationGate: openGate(),
    } as never)).toThrow(TypeError);
    expect(() => createTrunkCreditLaneRaw({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, linkGeneration: 1,
      sSequencer: createTrunkLinkSequencer(1),
      activationGate: openGate(),
    } as never)).toThrow(TypeError);
  });
});
