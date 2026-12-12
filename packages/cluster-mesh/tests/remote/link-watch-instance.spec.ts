// RM-C Lot E watch and instance handlers (DESIGN-state-model.md §1.1, §3.4,
// §4.3; SPEC_EVOL_REMOTE_FASTLANE.md §7.2): a subscription is connection-local
// owner state rather than an unwired family, and an instance binds under the
// exact enrolled key it names, answered with one instance.bound whose nonce is
// single-use and rotated on every outcome without closing the link.
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { rawEd25519PublicKey, trunkEd25519Fingerprint } from '../../src/trunk/handshake.js';
import { buildTrunkAuthorityImage, type TrunkGrantEntry, type TrunkRevocationEntry } from '../../src/trunk/state-sync.js';
import {
  TRUNK_TEST_ATTACHMENT,
  TRUNK_TEST_NONCE,
  activateTrunkLink,
  createTrunkTestLink,
  outboundCapFor,
  startTrunkSync,
  trunkTestActive,
  withoutS,
} from './link-testkit.js';

const SCOPE = TRUNK_TEST_ATTACHMENT;
const ISO = '2026-12-11T00:00:00.000Z';
const ENDPOINT = 'wss://remote.example/trunk/v1';
const FRESH_NONCE = 'BBBBBBBBBBBBBBBBBBBBBB';

const nextInbound = (link: TrunkLinkOwner): number =>
  link.snapshot().sequences[link.role() === 'node' ? 'app-to-node' : 'node-to-app'];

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
  const active = trunkTestActive(image, nextInbound(link));
  expect(dispatch(link, active).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};

const activateAppWith = (link: TrunkLinkOwner, image: ReturnType<typeof imageWith>): void => {
  const transport = startTrunkSync(link);
  const capability = outboundCapFor(link);
  const head = image.records[0] as Record<string, unknown>;
  for (const record of image.records) expect(link.dispatchOutbound(capability, withoutS(record)).ok).toBe(true);
  expect(link.dispatchInbound(transport, {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: 1,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: image.imageSha256,
  }).ok).toBe(true);
  expect(link.dispatchOutbound(capability, withoutS(trunkTestActive(image))).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};

const watch = (link: TrunkLinkOwner, kind: 'start' | 'stop'): Record<string, unknown> => ({
  v: 1,
  t: `watch.${kind}`,
  ch: 0,
  s: link.snapshot().sequences['app-to-node'],
});

describe('RM-C Lot E watch handler', () => {
  it('records the subscription of the attachment and clears it with the generation', () => {
    const link = nodeLink();
    expect(link.watching()).toBe(false);
    expect(dispatch(link, watch(link, 'start'))).toEqual({ ok: true, observed: true, emitted: [] });
    expect(link.watching()).toBe(true);
    expect(dispatch(link, watch(link, 'start')).ok).toBe(true);
    expect(link.watching()).toBe(true);
    expect(dispatch(link, watch(link, 'stop')).ok).toBe(true);
    expect(link.watching()).toBe(false);
    expect(dispatch(link, watch(link, 'start')).ok).toBe(true);
    expect(link.watching()).toBe(true);
    // §2.2/I5: a watch is connection-local and never survives a reconnect.
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.watching()).toBe(false);
  });

  it('retires watch, instance and propagation state at termination', () => {
    const link = nodeLink();
    const inbound = () => link.snapshot().sequences['app-to-node'];
    expect(dispatch(link, watch(link, 'start')).ok).toBe(true);
    expect(dispatch(link, {
      v: 1, t: 'instance.bound', ch: 0, s: inbound(), instanceId: 'inst-1',
      status: 'live', reason: '', bindNonce: FRESH_NONCE,
    }).ok).toBe(true);
    expect(dispatch(link, {
      v: 1, t: 'prop.grant', ch: 0, s: inbound(), stateRevision: 2,
    }).ok).toBe(true);
    expect(dispatch(link, {
      v: 1, t: 'prop.ack', ch: 0, s: inbound(), xferId: 'x-1', status: 'accepted', reason: '',
    }).ok).toBe(true);
    expect(link.watching()).toBe(true);
    expect(link.instanceStatus('inst-1')).toBe('live');
    expect(link.instanceNonce()).toBe(FRESH_NONCE);
    expect(link.propagationFence()).toBe(2);
    expect(link.propagationAck('x-1')).toEqual({ status: 'accepted', reason: '' });

    link.terminate('revoked', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'revoked', preAdmission: false });
    // Termination retires exactly the state generation replacement retires:
    // nothing operational survives into a retained read.
    expect(link.watching()).toBe(false);
    expect(link.instanceStatus('inst-1')).toBeNull();
    expect(link.instanceNonce()).toBeNull();
    expect(link.propagationFence()).toBeNull();
    expect(link.propagationAck('x-1')).toBeNull();
  });

  it('retires instance and propagation state at generation replacement', () => {
    const link = nodeLink();
    const inbound = () => link.snapshot().sequences['app-to-node'];
    expect(dispatch(link, {
      v: 1, t: 'instance.bound', ch: 0, s: inbound(), instanceId: 'inst-1',
      status: 'live', reason: '', bindNonce: FRESH_NONCE,
    }).ok).toBe(true);
    expect(dispatch(link, {
      v: 1, t: 'prop.grant', ch: 0, s: inbound(), stateRevision: 2,
    }).ok).toBe(true);
    expect(dispatch(link, {
      v: 1, t: 'prop.ack', ch: 0, s: inbound(), xferId: 'x-1', status: 'accepted', reason: '',
    }).ok).toBe(true);
    expect(link.instanceStatus('inst-1')).toBe('live');
    expect(link.propagationFence()).toBe(2);
    expect(link.propagationAck('x-1')).toEqual({ status: 'accepted', reason: '' });

    link.beginGeneration(2, link.lifecycleToken());
    // §2.2/I5: a reconnect clears every connection-local family, so the
    // fresh generation rebinds instances and re-earns its acks and fences.
    expect(link.instanceStatus('inst-1')).toBeNull();
    expect(link.propagationFence()).toBeNull();
    expect(link.propagationAck('x-1')).toBeNull();
  });

  it('closes the link when a subscription arrives before activation', () => {
    const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'node' });
    startTrunkSync(link);
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(dispatch(link, watch(link, 'start'))).toMatchObject({
      ok: false,
      code: 'sync-state-invalid',
      observed: true,
      terminated: true,
    });
    expect(link.watching()).toBe(false);
  });

  it('refuses a subscription that travels the wrong way on the hop', () => {
    const link = createTrunkTestLink({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app' });
    activateAppWith(link, imageWith({ firstS: 2 }));
    expect(dispatch(link, {
      v: 1, t: 'watch.start', ch: 0, s: nextInbound(link),
    })).toMatchObject({ ok: false, code: 'record-not-admitted', observed: true, terminated: false });
    expect(link.watching()).toBe(false);
  });
});

const instanceKey = generateKeyPairSync('ed25519');
const instanceRaw = rawEd25519PublicKey(instanceKey.publicKey);

const instanceBind = (
  link: TrunkLinkOwner,
  instanceId: string,
  nonce: string,
  keys: { key: typeof instanceKey; raw: Uint8Array } = { key: instanceKey, raw: instanceRaw },
): Record<string, unknown> => {
  const core = {
    meshId: SCOPE.meshId,
    endpoint: ENDPOINT,
    tenantId: SCOPE.tenantId,
    enrolmentRef: SCOPE.enrolmentRef,
    nodeId: 'node-1',
    instanceId,
    instancePublicKey: Buffer.from(keys.raw).toString('base64'),
    bindNonce: nonce,
  };
  return {
    v: 1,
    t: 'instance.bind',
    ch: 0,
    s: nextInbound(link),
    instanceId,
    instancePublicKey: core.instancePublicKey,
    instanceFingerprint: trunkEd25519Fingerprint(keys.raw),
    bindNonce: nonce,
    sig: edSign(null, Buffer.from(jcsCanonicalize(core), 'utf8'), keys.key.privateKey).toString('base64'),
  };
};

const instanceApp = (instanceKeyOf: (instanceId: string) => Uint8Array | null) => {
  const link = createTrunkTestLink({
    attachment: SCOPE,
    authorizedNodes: ['node-1'],
    role: 'app',
    instanceKeyOf,
  });
  activateAppWith(link, imageWith({ firstS: 2 }));
  return link;
};

const emittedOnly = (emitted: readonly Record<string, unknown>[]) => {
  expect(emitted).toHaveLength(1);
  return emitted[0] as Record<string, unknown>;
};

describe('RM-C Lot E instance handlers', () => {
  it('binds an instance signed by the enrolled instance key and rotates the nonce', () => {
    const link = instanceApp((instanceId) => (instanceId === 'inst-1' ? instanceRaw : null));
    const result = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    const bound = emittedOnly(result.emitted);
    expect(bound).toMatchObject({
      v: 1,
      t: 'instance.bound',
      ch: 0,
      s: 5,
      instanceId: 'inst-1',
      status: 'live',
      reason: '',
    });
    expect(bound.bindNonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(bound.bindNonce).not.toBe(TRUNK_TEST_NONCE);
    expect(link.instanceStatus('inst-1')).toBe('live');
    expect(link.admittedOutbound().at(-1)).toMatchObject({ t: 'instance.bound', status: 'live' });
  });

  it('refuses an instance signed by another key without closing the link', () => {
    const other = generateKeyPairSync('ed25519');
    const link = instanceApp(() => instanceRaw);
    const result = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE, {
      key: other,
      raw: rawEd25519PublicKey(other.publicKey),
    }));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    expect(emittedOnly(result.emitted)).toMatchObject({ status: 'refused', reason: 'bad-signature' });
    expect(link.instanceStatus('inst-1')).toBe('refused');
    expect(link.assertActive()).toEqual({ ok: true });
    expect(link.termination()).toBeNull();
  });

  it('refuses an unknown instance without trusting the asserted key', () => {
    const link = instanceApp(() => null);
    const result = dispatch(link, instanceBind(link, 'inst-9', TRUNK_TEST_NONCE));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    expect(emittedOnly(result.emitted)).toMatchObject({ status: 'refused', reason: 'unknown-instance' });
    expect(link.instanceStatus('inst-9')).toBe('refused');
    expect(link.assertActive()).toEqual({ ok: true });
    expect(link.termination()).toBeNull();
  });

  it('refuses a replayed bind nonce and accepts the rotated one', () => {
    const link = instanceApp(() => instanceRaw);
    const first = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE));
    if (!first.ok) throw new Error(`expected admission: ${first.code}`);
    const rotated = emittedOnly(first.emitted).bindNonce as string;
    // §7.2: the nonce from ready is single-use, rotated in every instance.bound.
    const replay = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE));
    if (!replay.ok) throw new Error(`expected admission: ${replay.code}`);
    expect(emittedOnly(replay.emitted)).toMatchObject({ status: 'refused', reason: 'bad-signature' });
    const next = emittedOnly(replay.emitted).bindNonce as string;
    expect(next).not.toBe(rotated);
    const accepted = dispatch(link, instanceBind(link, 'inst-1', next));
    if (!accepted.ok) throw new Error(`expected admission: ${accepted.code}`);
    expect(emittedOnly(accepted.emitted)).toMatchObject({ status: 'live' });
    expect(link.instanceStatus('inst-1')).toBe('live');
  });

  it('refuses binding an instance the active authority image revoked', () => {
    const link = createTrunkTestLink({
      attachment: SCOPE,
      authorizedNodes: ['node-1'],
      role: 'app',
      instanceKeyOf: (instanceId) => (instanceId === 'inst-1' ? instanceRaw : null),
    });
    activateAppWith(link, imageWith({
      firstS: 2,
      revocations: [{ instanceId: 'inst-1', revokedAt: ISO, revokedBy: 'tenant-admin' }],
    }));
    // A valid signature over the current nonce never re-admits an instance
    // the authoritative image revoked (REVIEW-de B BLOCKER).
    const result = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    const bound = emittedOnly(result.emitted);
    expect(bound).toMatchObject({ status: 'refused', reason: 'instance-revoked' });
    expect(link.instanceStatus('inst-1')).toBe('revoked');
    // The refusal rotates the nonce but never downgrades the revocation:
    // the next, correctly signed bind is refused the same way.
    const retry = dispatch(link, instanceBind(link, 'inst-1', bound.bindNonce as string));
    if (!retry.ok) throw new Error(`expected admission: ${retry.code}`);
    expect(emittedOnly(retry.emitted)).toMatchObject({ status: 'refused', reason: 'instance-revoked' });
    expect(link.instanceStatus('inst-1')).toBe('revoked');
    expect(link.assertActive()).toEqual({ ok: true });
  });

  it('keeps a revocation above a later live binding outcome', () => {
    const link = nodeLink();
    const inbound = () => link.snapshot().sequences['app-to-node'];
    expect(dispatch(link, {
      v: 1,
      t: 'instance.revoked',
      ch: 0,
      s: inbound(),
      instanceId: 'inst-1',
      revokedAt: ISO,
      revokedBy: 'tenant-admin',
      stateRevision: 1,
    }).ok).toBe(true);
    expect(link.instanceStatus('inst-1')).toBe('revoked');
    // A stale live outcome arriving after the revocation never revives it.
    expect(dispatch(link, {
      v: 1,
      t: 'instance.bound',
      ch: 0,
      s: inbound(),
      instanceId: 'inst-1',
      status: 'live',
      reason: '',
      bindNonce: FRESH_NONCE,
    }).ok).toBe(true);
    expect(link.instanceStatus('inst-1')).toBe('revoked');
  });

  it('refuses a bind as bad-signature when the link names several nodes', () => {
    const link = createTrunkTestLink({
      attachment: SCOPE,
      authorizedNodes: ['node-1', 'node-2'],
      role: 'app',
      instanceKeyOf: () => instanceRaw,
    });
    activateAppWith(link, imageWith({ firstS: 2 }));
    // Documented decision (REBUILD-E §5): a bind whose link tuple cannot
    // name exactly one authorized node is a signature failure, never an
    // unknown instance.
    const result = dispatch(link, instanceBind(link, 'inst-1', TRUNK_TEST_NONCE));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    expect(emittedOnly(result.emitted)).toMatchObject({ status: 'refused', reason: 'bad-signature' });
    expect(link.assertActive()).toEqual({ ok: true });
  });

  it('keeps the current instance challenge on both owner roles', () => {
    // App role: the challenge opened by ready is owner-held, and every
    // instance.bound rotates it in owner state as well as on the wire.
    const app = instanceApp(() => instanceRaw);
    expect(app.instanceNonce()).toBe(TRUNK_TEST_NONCE);
    const first = dispatch(app, instanceBind(app, 'inst-1', TRUNK_TEST_NONCE));
    if (!first.ok) throw new Error(`expected admission: ${first.code}`);
    const rotated = emittedOnly(first.emitted).bindNonce as string;
    expect(app.instanceNonce()).toBe(rotated);
    const second = dispatch(app, instanceBind(app, 'inst-1', rotated));
    if (!second.ok) throw new Error(`expected admission: ${second.code}`);
    expect(emittedOnly(second.emitted)).toMatchObject({ status: 'live' });
    expect(app.instanceNonce()).not.toBe(rotated);

    // Node role: ready seeds the first challenge and every instance.bound
    // retains its replacement nonce for the next bind.
    const node = nodeLink();
    expect(node.instanceNonce()).toBe(TRUNK_TEST_NONCE);
    const inbound = () => node.snapshot().sequences['app-to-node'];
    expect(dispatch(node, {
      v: 1,
      t: 'instance.bound',
      ch: 0,
      s: inbound(),
      instanceId: 'inst-1',
      status: 'live',
      reason: '',
      bindNonce: FRESH_NONCE,
    }).ok).toBe(true);
    expect(node.instanceNonce()).toBe(FRESH_NONCE);
    expect(dispatch(node, {
      v: 1,
      t: 'instance.bound',
      ch: 0,
      s: inbound(),
      instanceId: 'inst-1',
      status: 'refused',
      reason: 'bad-signature',
      bindNonce: 'CCCCCCCCCCCCCCCCCCCCCC',
    }).ok).toBe(true);
    expect(node.instanceNonce()).toBe('CCCCCCCCCCCCCCCCCCCCCC');
    // The challenge is generation-fenced: a fresh generation starts empty.
    node.beginGeneration(2, node.lifecycleToken());
    expect(node.instanceNonce()).toBeNull();
  });

  // NEW-2 (REVIEW-f): the rotation is committed only with the emitted
  // instance.bound, never before bound.ok — a concurrent reader during the
  // bind (here the enrolled-key lookup) still sees the current challenge.
  it('rotates instanceNonce only after the bound record is admitted', () => {
    let app!: TrunkLinkOwner;
    let observedDuringBind: string | null | undefined;
    app = instanceApp(() => {
      observedDuringBind = app.instanceNonce();
      return instanceRaw;
    });
    const staleTransport = app.transport();
    expect(app.instanceNonce()).toBe(TRUNK_TEST_NONCE);
    const result = dispatch(app, instanceBind(app, 'inst-1', TRUNK_TEST_NONCE));
    if (!result.ok) throw new Error(`expected admission: ${result.code}`);
    const bound = emittedOnly(result.emitted);
    expect(observedDuringBind).toBe(TRUNK_TEST_NONCE);
    expect(app.instanceNonce()).toBe(bound.bindNonce);
    // A delayed completion of that pending bound settles nothing after the
    // generation it was emitted on has been replaced.
    app.beginGeneration(2, app.lifecycleToken());
    expect(app.settleOutbound(staleTransport, bound, true)).toBe(false);
    expect(app.instanceNonce()).toBeNull();
  });

  it('records the instance outcomes pushed by the app and refuses its next act', () => {
    const link = nodeLink();
    expect(dispatch(link, {
      v: 1,
      t: 'instance.bound',
      ch: 0,
      s: link.snapshot().sequences['app-to-node'],
      instanceId: 'inst-1',
      status: 'live',
      reason: '',
      bindNonce: FRESH_NONCE,
    }).ok).toBe(true);
    expect(link.instanceStatus('inst-1')).toBe('live');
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
    // §7.2: the link stays open and the instance's next act is refused.
    expect(link.instanceStatus('inst-1')).toBe('revoked');
    expect(link.assertActive()).toEqual({ ok: true });
  });
});
