// Shared fixture for the rebuilt trunk link owner (DESIGN-state-model.md
// §2.1–§2.2): one clean §7.2 handshake and authority activation driven
// through the single inbound dispatcher, so specs exercise the lifecycle
// instead of hand-rolling records. Not a spec file: vitest collects
// `*.spec.ts` only.
import { generateKeyPairSync } from 'node:crypto';
import { expect } from 'vitest';
import type { TrunkAttachmentScope } from '../../src/trunk/catalogue.js';
import { createTrunkLinkOwner, type TrunkLinkOwner, type TrunkLinkOwnerOptions } from '../../src/trunk/link.js';
import { buildTrunkReady, signTrunkAuth, verifyTrunkAuthSignature, type TrunkAuthCore } from '../../src/trunk/handshake.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';

export const TRUNK_TEST_NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
export const TRUNK_TEST_SERVER_TIME = '2026-12-11T00:00:00.000Z';
export const TRUNK_TEST_ATTACHMENT: TrunkAttachmentScope = Object.freeze({
  meshId: 'remote-prod',
  tenantId: 'sentropic',
  enrolmentRef: 'er-1',
});

const keys = generateKeyPairSync('ed25519');

export const createTrunkTestLink = (options: TrunkLinkOwnerOptions): TrunkLinkOwner => createTrunkLinkOwner({
  verifyAuth(record) {
    const { v, t, ch, s, sig, ...core } = record;
    return typeof sig === 'string' && verifyTrunkAuthSignature(keys.publicKey, core as unknown as TrunkAuthCore, sig)
      ? { ok: true, protocolVersion: 'trunk/1', bindNonce: TRUNK_TEST_NONCE }
      : { ok: false, code: 'auth-bad-signature' };
  },
  currentAuthorityRevision: () => 1,
  ...options,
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

export const trunkTestAuth = (attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT): Record<string, unknown> => {
  const core: TrunkAuthCore = {
    ...attachment, nonce: TRUNK_TEST_NONCE, endpoint: 'wss://remote.example/trunk/v1',
    serverTime: TRUNK_TEST_SERVER_TIME, clientTime: TRUNK_TEST_SERVER_TIME,
    nodeId: 'node-1', protocolVersions: ['trunk/1'],
    clientMeta: { clientVersion: '1.0.0', platform: 'linux', arch: 'x64' },
  };
  return { v: 1, t: 'auth', ch: 0, s: 0, ...core, sig: signTrunkAuth(keys.privateKey, core) };
};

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
  purpose: 'lifecycle',
  direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node',
});

export const terminalCapFor = (link: TrunkLinkOwner) => link.issueCapability({
  purpose: 'terminal',
  direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node',
});

/** A locally originated candidate: the owner allocates `s` itself (§3.3). */
export const withoutS = (record: Record<string, unknown>): Record<string, unknown> => {
  const { s: _ignored, ...rest } = record;
  return rest;
};

/** Complete auth and ready after the test has admitted hello. */
export const finishTrunkHandshake = (link: TrunkLinkOwner): void => {
  const cap = outboundCapFor(link);
  const transport = link.transport();
  const auth = trunkTestAuth(link.attachment());
  const ready = trunkTestReady(1, link.generation());
  if (link.role() === 'app') {
    expect(link.dispatchInbound(transport, auth).ok).toBe(true);
    expect(link.dispatchOutbound(cap, withoutS(ready)).ok).toBe(true);
  } else {
    expect(link.dispatchOutbound(cap, withoutS(auth)).ok).toBe(true);
    expect(link.dispatchInbound(transport, ready).ok).toBe(true);
  }
};

export const startTrunkSync = (link: TrunkLinkOwner, attachment = link.attachment()) => {
  const transport = link.transport();
  const hello = trunkTestHello(0, attachment);
  if (link.role() === 'app') {
    expect(link.dispatchOutbound(outboundCapFor(link), withoutS(hello)).ok).toBe(true);
  } else {
    expect(link.dispatchInbound(transport, hello).ok).toBe(true);
  }
  finishTrunkHandshake(link);
  return transport;
};

/**
 * §7.5 app-side activation: hello, auth and ready, then
 * the app's own authority image outbound and the node's
 * state.applied acknowledgement inbound, then state.active outbound (§7.2:
 * the app confirms only after checking current authority post-ack).
 */
export const activateTrunkApp = (
  link: TrunkLinkOwner,
  attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT,
): void => {
  expect(link.role()).toBe('app');
  const transport = startTrunkSync(link, attachment);
  const cap = outboundCapFor(link);
  expect(link.phase()).toBe('INITIAL_SYNC');
  const image = trunkTestEmptyImage(2);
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
 * §7.2 node-side activation: hello, auth and ready, then the authority
 * image app→node and state.active app→node. The node acknowledges the applied
 * image on its own outbound space.
 */
export const activateTrunkLink = (
  link: TrunkLinkOwner,
  attachment: TrunkAttachmentScope = TRUNK_TEST_ATTACHMENT,
): void => {
  expect(link.role()).toBe('node');
  const transport = startTrunkSync(link, attachment);
  expect(link.phase()).toBe('INITIAL_SYNC');
  const image = trunkTestEmptyImage(2);
  for (const record of image.records) {
    expect(link.dispatchInbound(transport, record).ok).toBe(true);
  }
  expect(link.dispatchInbound(transport, trunkTestActive(image, 4)).ok).toBe(true);
  expect(link.phase()).toBe('ACTIVE');
};
