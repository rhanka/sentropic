// Shared fixture for the rebuilt trunk link owner (DESIGN-state-model.md
// §2.1–§2.2): one clean §7.2 handshake and authority activation driven
// through the single inbound dispatcher, so specs exercise the lifecycle
// instead of hand-rolling records. Not a spec file: vitest collects
// `*.spec.ts` only.
import { expect } from 'vitest';
import type { TrunkAttachmentScope } from '../../src/trunk/catalogue.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { buildTrunkReady } from '../../src/trunk/handshake.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';

export const TRUNK_TEST_NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
export const TRUNK_TEST_SERVER_TIME = '2026-12-11T00:00:00.000Z';
export const TRUNK_TEST_ATTACHMENT: TrunkAttachmentScope = Object.freeze({
  meshId: 'remote-prod',
  tenantId: 'sentropic',
  enrolmentRef: 'er-1',
});

export const trunkTestHello = (
  s: number,
  attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT,
): Record<string, unknown> => ({
  v: 1,
  t: 'hello',
  ch: 0,
  s,
  nonce: TRUNK_TEST_NONCE,
  meshId: attachment.meshId,
  endpoint: 'wss://remote.example/trunk/v1',
  tenantId: attachment.tenantId,
  serverTime: TRUNK_TEST_SERVER_TIME,
  protocolVersions: ['trunk/1'],
});

export const trunkTestReady = (s: number, linkGeneration = 1): Record<string, unknown> => {
  const built = buildTrunkReady({
    linkGeneration,
    serverTime: TRUNK_TEST_SERVER_TIME,
    bindNonce: TRUNK_TEST_NONCE,
    syncGeneration: 1,
    linkAuthExpiresAt: '2026-12-11T01:00:00.000Z',
    refreshExpiresAt: '2026-12-12T00:00:00.000Z',
    hardExpiresAt: '2027-03-11T00:00:00.000Z',
    stepUpRequired: false,
  }, s);
  if (!built.ok) throw new Error(`expected ready to build: ${built.code}`);
  return built.record;
};

export const trunkTestEmptyImage = (firstS: number) => {
  const image = buildTrunkAuthorityImage({
    syncGeneration: 1,
    stateRevision: 1,
    revocations: [],
    grants: [],
    firstS,
  });
  if (!image.ok) throw new Error(`expected image to build: ${image.code}`);
  return image;
};

/** The state.active that closes the initial sync over `built` (§7.2). */
export const trunkTestActive = (
  built: ReturnType<typeof trunkTestEmptyImage>,
  s = 0,
): Record<string, unknown> => {
  const head = built.records[0];
  return {
    v: 1,
    t: 'state.active',
    ch: 0,
    s,
    syncGeneration: head?.syncGeneration,
    stateRevision: head?.stateRevision,
    imageSha256: built.imageSha256,
  };
};

/** A current outbound capability of this hop, for dispatcher submission. */
export const outboundCapFor = (link: TrunkLinkOwner) => link.issueCapability({
  purpose: 'test',
  direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node',
});

/** A locally originated candidate: the owner allocates `s` itself (§3.3). */
export const withoutS = (record: Record<string, unknown>): Record<string, unknown> => {
  const { s: _ignored, ...rest } = record;
  return rest;
};

/**
 * §7.5 app-side activation: hello app→node (outbound), ready node→app
 * (inbound), the app's own authority image outbound, the node's
 * state.applied acknowledgement inbound, then state.active outbound (§7.2:
 * the app confirms only after checking current authority post-ack).
 */
export const activateTrunkApp = (
  link: TrunkLinkOwner,
  attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT,
): void => {
  expect(link.role()).toBe('app');
  const transport = link.transport();
  const cap = outboundCapFor(link);
  expect(link.dispatchOutbound(cap, withoutS(trunkTestHello(0, attachment))).ok).toBe(true);
  expect(link.dispatchInbound(transport, trunkTestReady(0, link.generation())).ok).toBe(true);
  expect(link.phase()).toBe('INITIAL_SYNC');
  const image = trunkTestEmptyImage(1);
  for (const record of image.records) {
    expect(link.dispatchOutbound(cap, withoutS(record)).ok).toBe(true);
  }
  const head = image.records[0] as Record<string, unknown>;
  expect(link.dispatchInbound(transport, {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s: 1,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: image.imageSha256,
  }).ok).toBe(true);
  expect(link.phase()).toBe('INITIAL_SYNC');
  expect(link.dispatchOutbound(cap, withoutS(trunkTestActive(image))).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};

/**
 * §7.2 node-side activation: hello app→node, ready node→app, the authority
 * image app→node and state.active app→node. The node acknowledges the applied
 * image on its own outbound space.
 */
export const activateTrunkLink = (
  link: TrunkLinkOwner,
  attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT,
): void => {
  expect(link.role()).toBe('node');
  const transport = link.transport();
  expect(link.dispatchInbound(transport, trunkTestHello(0, attachment)).ok).toBe(true);
  const ready = link.dispatchOutbound(outboundCapFor(link), withoutS(trunkTestReady(0, link.generation())));
  expect(ready.ok).toBe(true);
  expect(link.phase()).toBe('INITIAL_SYNC');
  const image = trunkTestEmptyImage(1);
  for (const record of image.records) {
    expect(link.dispatchInbound(transport, record).ok).toBe(true);
  }
  expect(link.dispatchInbound(transport, trunkTestActive(image, 3)).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};
