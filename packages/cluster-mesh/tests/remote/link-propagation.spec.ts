// RM-C Lot E propagation handlers (DESIGN-state-model.md §1.1, §3.4;
// SPEC_EVOL_REMOTE_FASTLANE.md §7.2): a grant fences propagation for the
// attachment until a complete newer image is active, a push is authorized
// against the destination grant of the active image and the instance state,
// and every push is answered with exactly one prop.ack on the same link.
import { describe, expect, it } from 'vitest';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import {
  buildTrunkAuthorityImage,
  type TrunkGrantEntry,
  type TrunkRevocationEntry,
} from '../../src/trunk/state-sync.js';
import {
  TRUNK_TEST_ATTACHMENT,
  activateTrunkLink,
  createTrunkTestLink,
  outboundCapFor,
  startTrunkSync,
  trunkTestActive,
  withoutS,
} from './link-testkit.js';

const SCOPE = TRUNK_TEST_ATTACHMENT;
const ISO = '2026-12-11T00:00:00.000Z';

const nextInbound = (link: TrunkLinkOwner): number =>
  link.snapshot().sequences[link.role() === 'node' ? 'app-to-node' : 'node-to-app'];

const nextOutbound = (link: TrunkLinkOwner): number =>
  link.snapshot().sequences[link.role() === 'node' ? 'node-to-app' : 'app-to-node'];

const dispatch = (link: TrunkLinkOwner, record: Record<string, unknown>) =>
  link.dispatchInbound(link.transport(), record);

const nodeLink = (nodes: readonly string[] = ['node-1']): TrunkLinkOwner => {
  const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: nodes, role: 'node' });
  activateTrunkLink(link, SCOPE);
  return link;
};

const imageWith = (input: {
  grants?: readonly TrunkGrantEntry[];
  revocations?: readonly TrunkRevocationEntry[];
  syncGeneration?: number;
  stateRevision?: number;
  firstS: number;
}) => {
  const built = buildTrunkAuthorityImage({
    syncGeneration: 1,
    stateRevision: 1,
    grants: [],
    revocations: [],
    ...input,
  });
  if (!built.ok) throw new Error(`expected image: ${built.code}`);
  return built;
};

/** §2.2: a complete newer image, then the activation that lifts its fencing. */
const refreshNode = (link: TrunkLinkOwner, image: ReturnType<typeof imageWith>): void => {
  for (const record of image.records) expect(dispatch(link, record).ok).toBe(true);
  expect(dispatch(link, trunkTestActive(image, nextInbound(link))).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};

const activateAppWith = (link: TrunkLinkOwner, image: ReturnType<typeof imageWith>): void => {
  const transport = startTrunkSync(link);
  const capability = outboundCapFor(link);
  const head = image.records[0] as Record<string, unknown>;
  // §3.3: one state page is in flight at a time, so the fixture drains the
  // admitted queue in wire order after each candidate, as a delivering
  // transport does before the next record is offered.
  const send = (record: Record<string, unknown>): void => {
    const sent = link.dispatchOutbound(capability, record);
    if (!sent.ok) throw new Error(`expected dispatch: ${sent.code}`);
    for (const queued of link.admittedOutbound()) {
      expect(link.settleOutbound(transport, queued, true)).toBe(true);
    }
  };
  for (const record of image.records) send(withoutS(record));
  expect(link.dispatchInbound(transport, {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: 1,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: image.imageSha256,
  }).ok).toBe(true);
  send(withoutS(trunkTestActive(image)));
  expect(link.phase()).toBe('ACTIVE');
};

const emittedOnly = (emitted: readonly Record<string, unknown>[]) => {
  expect(emitted).toHaveLength(1);
  return emitted[0] as Record<string, unknown>;
};

const propagationCapability = (link: TrunkLinkOwner) =>
  link.issueCapability({ purpose: 'propagation', direction: 'node-to-app' });

const pushRecord = (xferId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  t: 'prop.push',
  ch: 0,
  xferId,
  fromMeshId: 'remote-prod',
  fromTenantId: 'sentropic',
  fromEnrolmentRef: 'er-2',
  resourceKind: 'session',
  resourceId: 'res-1',
  meta: {},
  ...overrides,
});

const grant: TrunkGrantEntry = {
  fromMeshId: 'remote-prod',
  fromTenantId: 'sentropic',
  resourceKinds: ['session'],
};

describe('RM-C Lot E propagation handlers', () => {
  it('fences propagation at a grant until a complete newer image is active', () => {
    const link = nodeLink();
    const capability = propagationCapability(link);
    const first = link.dispatchOutbound(capability, pushRecord('x-1'));
    if (!first.ok) throw new Error(`expected push: ${first.code}`);
    expect(first.record).toMatchObject({ t: 'prop.push', xferId: 'x-1' });

    expect(dispatch(link, {
      v: 1, t: 'prop.grant', ch: 0, s: link.snapshot().sequences['app-to-node'], stateRevision: 2,
    }).ok).toBe(true);
    expect(link.propagationFence()).toBe(2);
    const before = nextOutbound(link);
    expect(link.dispatchOutbound(capability, pushRecord('x-2')))
      .toEqual({ ok: false, code: 'propagation-fenced' });
    expect(nextOutbound(link)).toBe(before);

    refreshNode(link, imageWith({ syncGeneration: 2, stateRevision: 2, firstS: nextInbound(link) }));
    expect(link.propagationFence()).toBeNull();
    const after = link.dispatchOutbound(capability, pushRecord('x-3'));
    if (!after.ok) throw new Error(`expected push: ${after.code}`);
    expect(after.record).toMatchObject({ xferId: 'x-3' });
  });

  it('keeps the highest outstanding propagation fence across grants', () => {
    const link = nodeLink();
    const grantFence = (stateRevision: number) => expect(dispatch(link, {
      v: 1, t: 'prop.grant', ch: 0, s: link.snapshot().sequences['app-to-node'], stateRevision,
    }).ok).toBe(true);
    grantFence(5);
    expect(link.propagationFence()).toBe(5);
    // A regressive grant never lowers the outstanding fence: only a
    // complete image at or beyond the maximum lifts it.
    grantFence(3);
    expect(link.propagationFence()).toBe(5);
    grantFence(7);
    expect(link.propagationFence()).toBe(7);
    refreshNode(link, imageWith({ syncGeneration: 2, stateRevision: 5, firstS: nextInbound(link) }));
    expect(link.propagationFence()).toBe(7);
    refreshNode(link, imageWith({ syncGeneration: 3, stateRevision: 7, firstS: nextInbound(link) }));
    expect(link.propagationFence()).toBeNull();
  });

  it('refuses a push naming an instance the app revoked', () => {
    const link = nodeLink();
    const capability = propagationCapability(link);
    expect(dispatch(link, {
      v: 1,
      t: 'instance.revoked',
      ch: 0,
      s: link.snapshot().sequences['app-to-node'],
      instanceId: 'inst-1',
      revokedAt: ISO,
      revokedBy: 'tenant-admin',
      stateRevision: 1,
    }).ok).toBe(true);
    const before = nextOutbound(link);
    expect(link.dispatchOutbound(capability, pushRecord('x-1', { instanceId: 'inst-1' })))
      .toEqual({ ok: false, code: 'instance-revoked' });
    expect(nextOutbound(link)).toBe(before);
    const other = link.dispatchOutbound(capability, pushRecord('x-2', { instanceId: 'inst-2' }));
    if (!other.ok) throw new Error(`expected push: ${other.code}`);
  });

  it('refuses an outbound push naming an instance the active image revoked', () => {
    const link = nodeLink();
    refreshNode(link, imageWith({
      syncGeneration: 2,
      stateRevision: 2,
      firstS: nextInbound(link),
      revocations: [{ instanceId: 'inst-1', revokedAt: ISO, revokedBy: 'tenant-admin' }],
    }));
    // One authoritative revocation state: the image revocation is the
    // effective status even though this connection never recorded it.
    expect(link.instanceStatus('inst-1')).toBe('revoked');
    const capability = propagationCapability(link);
    const before = nextOutbound(link);
    expect(link.dispatchOutbound(capability, pushRecord('x-1', { instanceId: 'inst-1' })))
      .toEqual({ ok: false, code: 'instance-revoked' });
    expect(nextOutbound(link)).toBe(before);
    const other = link.dispatchOutbound(capability, pushRecord('x-2', { instanceId: 'inst-2' }));
    if (!other.ok) throw new Error(`expected push: ${other.code}`);
  });

  it('authorizes a push against the destination grant and answers with one ack', () => {
    const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app' });
    activateAppWith(link, imageWith({ grants: [grant], firstS: 2 }));
    const accepted = dispatch(link, { ...pushRecord('x-1'), s: nextInbound(link) });
    if (!accepted.ok) throw new Error(`expected admission: ${accepted.code}`);
    const ack = emittedOnly(accepted.emitted);
    expect(ack).toMatchObject({
      t: 'prop.ack', ch: 0, s: 6, xferId: 'x-1', status: 'accepted', reason: '',
    });
    expect(link.assertActive()).toEqual({ ok: true });

    const refused = dispatch(link, {
      ...pushRecord('x-2', { fromTenantId: 'other-tenant' }),
      s: nextInbound(link),
    });
    if (!refused.ok) throw new Error(`expected admission: ${refused.code}`);
    expect(emittedOnly(refused.emitted)).toMatchObject({
      t: 'prop.ack', xferId: 'x-2', status: 'refused', reason: 'propagation-not-allowed',
    });
    expect(link.assertActive()).toEqual({ ok: true });
  });

  it('refuses a push for an instance the active image already revoked', () => {
    const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app' });
    activateAppWith(link, imageWith({
      grants: [grant],
      revocations: [{ instanceId: 'inst-9', revokedAt: ISO, revokedBy: 'tenant-admin' }],
      firstS: 2,
    }));
    const result = dispatch(link, { ...pushRecord('x-1', { instanceId: 'inst-9' }), s: nextInbound(link) });
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    expect(emittedOnly(result.emitted)).toMatchObject({
      status: 'refused', reason: 'instance-revoked',
    });
    expect(link.assertActive()).toEqual({ ok: true });
  });

  it('refuses a push while the authority image is only being refreshed', () => {
    const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app' });
    activateAppWith(link, imageWith({ grants: [grant], firstS: 2 }));
    const refresh = imageWith({ grants: [grant], syncGeneration: 2, stateRevision: 2, firstS: nextOutbound(link) });
    expect(link.dispatchOutbound(outboundCapFor(link), withoutS(refresh.records[0] as Record<string, unknown>)).ok)
      .toBe(true);
    expect(link.phase()).toBe('REFRESHING');
    const result = dispatch(link, { ...pushRecord('x-1'), s: nextInbound(link) });
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    expect(emittedOnly(result.emitted)).toMatchObject({
      status: 'refused', reason: 'propagation-unvalidated',
    });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('records the app acknowledgement of a push by transfer id', () => {
    const link = nodeLink();
    expect(dispatch(link, {
      v: 1, t: 'prop.ack', ch: 0, s: link.snapshot().sequences['app-to-node'],
      xferId: 'x-1', status: 'accepted', reason: '',
    }).ok).toBe(true);
    expect(link.propagationAck('x-1')).toEqual({ status: 'accepted', reason: '' });
    expect(dispatch(link, {
      v: 1, t: 'prop.ack', ch: 0, s: link.snapshot().sequences['app-to-node'],
      xferId: 'x-2', status: 'refused', reason: 'quota-exceeded',
    }).ok).toBe(true);
    expect(link.propagationAck('x-2')).toEqual({ status: 'refused', reason: 'quota-exceeded' });
    expect(link.propagationAck('x-3')).toBeNull();
  });
});
