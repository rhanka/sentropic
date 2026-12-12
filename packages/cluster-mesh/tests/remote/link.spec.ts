// RM-C rebuild Lot A — the TrunkLinkOwner aggregate and its capability
// handles (DESIGN-state-model.md §1.1, §1.2, §2.3 I1–I8; §7.1, §7.2, §7.5).
// A link is one state machine: one owner holds the authenticated identity,
// the connection generation, the activation phase and deadline, both `s`
// spaces and the terminal bindings. Surfaces receive owner-issued
// capabilities, never a mutable gate, sequencer or registry, and a
// capability of an old generation can never touch the replacement link.
import { describe, expect, it } from 'vitest';
import {
  createTrunkLinkOwner,
  type TrunkLinkOwner,
  type TrunkLinkRole,
} from '../../src/trunk/link.js';
import { buildTrunkReady } from '../../src/trunk/handshake.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';

const ATTACHMENT = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-1' } as const;
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
const T0 = '2026-12-11T00:00:00.000Z';

const openOwner = (
  overrides: Partial<{ role: TrunkLinkRole; now: () => number }> = {},
): TrunkLinkOwner => createTrunkLinkOwner({
  attachment: ATTACHMENT,
  authorizedNodes: ['node-1', 'node-2'],
  role: 'node',
  ...overrides,
});

const hello = (s: number): Record<string, unknown> => ({
  v: 1,
  t: 'hello',
  ch: 0,
  s,
  nonce: NONCE,
  meshId: ATTACHMENT.meshId,
  endpoint: 'wss://remote.example/trunk/v1',
  tenantId: ATTACHMENT.tenantId,
  serverTime: T0,
  protocolVersions: ['trunk/1'],
});

const ready = (s: number): Record<string, unknown> => {
  const built = buildTrunkReady({
    linkGeneration: 1,
    serverTime: T0,
    bindNonce: NONCE,
    syncGeneration: 1,
    linkAuthExpiresAt: '2026-12-11T01:00:00.000Z',
    refreshExpiresAt: '2026-12-12T00:00:00.000Z',
    hardExpiresAt: '2027-03-11T00:00:00.000Z',
    stepUpRequired: false,
  }, s);
  if (!built.ok) throw new Error('expected ready to build');
  return built.record;
};

const emptyImage = (firstS: number) => {
  const image = buildTrunkAuthorityImage({
    syncGeneration: 1,
    stateRevision: 1,
    revocations: [],
    grants: [],
    firstS,
  });
  if (!image.ok) throw new Error('expected image to build');
  return image;
};

const withoutS = (record: Record<string, unknown>): Record<string, unknown> => {
  const { s: _ignored, ...rest } = record;
  return rest;
};

/**
 * Drive the node side of one clean handshake and activation inside the
 * deadline: hello app→node, ready node→app (outbound, so the node allocates
 * its own first slot), the image app→node and state.active app→node.
 */
const activate = (link: TrunkLinkOwner): void => {
  const transport = link.transport();
  expect(link.dispatchInbound(transport, hello(0)).ok).toBe(true);
  expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(ready(0))).ok).toBe(true);
  expect(link.phase()).toBe('INITIAL_SYNC');
  const image = emptyImage(1);
  for (const record of image.records) expect(link.dispatchInbound(transport, record).ok).toBe(true);
  const active = {
    v: 1,
    t: 'state.active',
    ch: 0,
    s: 3,
    syncGeneration: image.records[0]?.syncGeneration,
    stateRevision: image.records[0]?.stateRevision,
    imageSha256: image.imageSha256,
  };
  expect(link.dispatchInbound(transport, active).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};

describe('RM-C link owner aggregate (Lot A)', () => {
  it('copies the authenticated identity so constructor inputs and returned snapshots cannot alter authorization', () => {
    const attachment = { ...ATTACHMENT };
    const nodes = ['node-1'];
    const link = createTrunkLinkOwner({ attachment, authorizedNodes: nodes, role: 'node' });

    // §7.2 / I7: the authenticated tuple is a defensive copy, never the caller's object.
    attachment.tenantId = 'attacker-tenant';
    nodes.push('node-9');
    expect(link.attachment()).toEqual(ATTACHMENT);
    expect(link.authorizedNodes()).toEqual(['node-1']);
    expect(link.isNodeAuthorized('node-9')).toBe(false);

    // I2 / I7: a borrowed snapshot is immutable and detached from the aggregate.
    const snapshot = link.snapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.attachment)).toBe(true);
    expect(Object.isFrozen(snapshot.authorizedNodes)).toBe(true);
    expect(Object.isFrozen(snapshot.sequences)).toBe(true);
    expect(link.snapshot()).not.toBe(snapshot);
    expect(() => { (snapshot.authorizedNodes as string[]).push('node-9'); }).toThrow(TypeError);
    expect(() => { (snapshot.attachment as { tenantId: string }).tenantId = 'attacker-tenant'; })
      .toThrow(TypeError);
    expect(() => { (snapshot.sequences as Record<string, number>)['node-to-app'] = 99; })
      .toThrow(TypeError);
    expect(() => { (link.attachment() as { tenantId: string }).tenantId = 'attacker-tenant'; })
      .toThrow(TypeError);
    expect(link.isNodeAuthorized('node-9')).toBe(false);
    expect(link.attachment().tenantId).toBe(ATTACHMENT.tenantId);
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
  });

  it('hands out owner-issued capabilities instead of a mutable gate, sequencer or registry', () => {
    const link = openOwner();
    const owner = link as unknown as Record<string, unknown>;
    // §1.2: the four public mutable accessors are gone, and no reset exists.
    expect(owner.activationGate).toBeUndefined();
    expect(owner.sequencer).toBeUndefined();
    expect(owner.terminals).toBeUndefined();
    expect(owner.onTransition).toBeUndefined();
    expect(owner.reset).toBeUndefined();

    // A node-role owner allocates node→app and observes app→node: one
    // capability per bound direction, and neither can act for the other.
    const outbound = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app' });
    const inbound = link.issueCapability({ purpose: 'catalogue-staging', direction: 'app-to-node' });
    expect(Object.isFrozen(outbound)).toBe(true);
    expect((outbound as unknown as Record<string, unknown>).reset).toBeUndefined();
    expect((outbound as unknown as Record<string, unknown>).arm).toBeUndefined();

    // §7.1: one `s` space per direction, shared by every capability of it.
    // Nothing has been emitted yet on this handshaking link. Allocation is
    // dispatcher submission only — capabilities carry no next()/observe() (F1).
    const transport = link.transport();
    const sibling = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const ping = { v: 1, t: 'ping', ch: 0 };
    expect(outbound.peek()).toBe(0);
    expect(link.dispatchOutbound(outbound, ping)).toMatchObject({ ok: true, s: 0 });
    expect(link.dispatchOutbound(sibling, ping)).toMatchObject({ ok: true, s: 1 });
    expect(link.dispatchOutbound(outbound, ping)).toMatchObject({ ok: true, s: 2 });
    expect(inbound.peek()).toBe(0);
    expect(link.dispatchOutbound(inbound, ping)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(transport, { v: 1, t: 'ping', ch: 0, s: 0 }).ok).toBe(true);
    expect(outbound.peek()).toBe(3);

    // I1: a capability outlives its generation only as a refusal.
    const next = link.beginGeneration(2, link.lifecycleToken());
    expect(next.generation).toBe(2);
    expect(link.dispatchOutbound(outbound, ping)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(transport, { v: 1, t: 'ping', ch: 0, s: 1 }))
      .toMatchObject({ ok: false, code: 'stale-transport' });
    expect(outbound.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    // The stale use consumed nothing of the new generation.
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
  });

  it('installs a fresh generation exactly once and refuses repeated, decreasing or invalid transitions', () => {
    const link = openOwner();
    activate(link);
    const transport = link.transport();
    const capability = link.issueCapability({ purpose: 'catalogue-staging', direction: 'node-to-app' });
    expect(link.dispatchOutbound(capability, { v: 1, t: 'ping', ch: 0 }).ok).toBe(true);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindingForSid('s-1')).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    link.terminate('terminal-protocol', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'terminal-protocol', preAdmission: false });

    // I2 / I5: one transition replaces every connection-local component at once.
    const fresh = link.beginGeneration(2, link.lifecycleToken());
    expect(fresh).toEqual({ id: expect.any(String), generation: 2 });
    expect(link.snapshot()).toMatchObject({
      generation: 2,
      phase: 'HANDSHAKING',
      activationDeadlineAt: null,
      syncGeneration: null,
      termination: null,
      sequences: { 'node-to-app': 0, 'app-to-node': 0 },
    });
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('s-1')).toBeNull();
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(fresh, hello(0)).ok).toBe(true);
    // A stale transport is never observed against the replacement connection.
    const stale = link.dispatchInbound(transport, { ...hello(0), s: 9 });
    expect(stale).toMatchObject({ ok: false, code: 'stale-transport', observed: false, terminated: false });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);

    // I1: repeated, decreasing and malformed generations are refused outright.
    expect(() => link.beginGeneration(2, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(1, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(0, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(-4, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(1.5, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(Number.NaN, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(Number.MAX_SAFE_INTEGER + 2, link.lifecycleToken())).toThrow(RangeError);
    expect(link.generation()).toBe(2);
    // §2.2: hello authenticates the fresh transport; only ready starts the sync.
    expect(link.phase()).toBe('HANDSHAKING');
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 0, 'app-to-node': 1 });
  });

  it('cannot mutate the replacement connection from an old capability or a delayed completion', () => {
    const link = openOwner();
    activate(link);
    const held = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const delayed = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app' });
    // Activation emitted ready (0) and state.applied (1) on this direction.
    expect(link.dispatchOutbound(held, { v: 1, t: 'ping', ch: 0 })).toMatchObject({ ok: true, s: 2 });
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error('expected a binding');
    // I13: the handle the owner issued for that binding, retained across the transition.
    const retained = bound.handle;

    const staleTransport = link.transport();
    link.beginGeneration(2, link.lifecycleToken());
    const fresh = link.transport();
    link.dispatchInbound(fresh, hello(0));

    // I1: a completion that carries the previous generation revalidates and fails.
    expect(link.dispatchOutbound(delayed, { v: 1, t: 'ping', ch: 0 }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(staleTransport, { v: 1, t: 'ping', ch: 0, s: 1 }))
      .toMatchObject({ ok: false, code: 'stale-transport' });
    expect(delayed.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
    // I13: a retained binding of the old generation can never become valid again.
    // The verdict itself is asserted (review F15): the stale capability is
    // refused before the binding is read, and no `s` is consumed.
    expect(link.openTerminal(held, retained, {
      sid: retained.sid,
      nodeId: retained.nodeId,
      generation: 2,
      incarnation: 1,
      status: 'open',
      latestSeq: 0,
      gap: false,
      modePrefix: '',
      controllerEpoch: 0,
      holderKind: 'none',
      size: { cols: 80, rows: 24 },
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 0, 'app-to-node': 1 });
    expect(retained.isCurrent()).toBe(false);
    expect(retained.channel()).toBeNull();
    expect(link.binding(retained.ch)).toBeNull();
    expect(link.bindingForSid(retained.sid)).toBeNull();
  });

  it('terminates one generation and never lets it become operational again', () => {
    const link = openOwner();
    activate(link);
    const transport = link.transport();
    link.terminate('catalogue-cat-seq', { lifecycleToken: link.lifecycleToken() });
    expect(link.phase()).toBe('TERMINATED');
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });

    // I3: a closed generation stays closed even for a well-formed activation.
    const image = emptyImage(0);
    const reopened = link.dispatchInbound(transport, {
      v: 1,
      t: 'state.active',
      ch: 0,
      s: 5,
      syncGeneration: 1,
      stateRevision: 1,
      imageSha256: image.imageSha256,
    });
    expect(reopened).toMatchObject({ ok: false, code: 'link-terminated', observed: false, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    // A second termination never rewrites the first cause.
    link.terminate('later-cause', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });

    // §7.5: a reconnect installs a new generation; the terminated one is gone.
    link.beginGeneration(3, link.lifecycleToken());
    expect(link.termination()).toBeNull();
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});
