import { describe, expect, it, vi } from 'vitest';
import { trunkOutboundVerdict } from '../../src/trunk/lifecycle.js';
import { validateTrunkEnvelope } from '../../src/trunk/records.js';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import { buildTrunkCatalogueSnapshot, createTrunkCatalogueStaging } from '../../src/trunk/catalogue.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  activateTrunkApp, activateTrunkLink, createTrunkTestLink, finishTrunkHandshake, outboundCapFor,
  TRUNK_TEST_ATTACHMENT, trunkTestActive, trunkTestAuth, trunkTestEmptyImage, trunkTestHello,
  trunkTestReady, withoutS,
} from './link-testkit.js';

const owner = (role: 'app' | 'node', options: {
  now?: () => number;
  currentAuthorityRevision?: () => number;
} = {}) => createTrunkTestLink({
  attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role, ...options,
});
const ping = { v: 1, t: 'ping', ch: 0 };
const delta = {
  v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['s-1'],
};

describe('round 2 link admission and lifecycle', () => {
  it('keeps observation private and scopes outbound capability use', () => {
    const link = owner('node');
    activateTrunkLink(link);
    expect(link.operations()).not.toHaveProperty('issueCapability');
    expect(link.operations()).not.toHaveProperty('lifecycleToken');
    const staging = link.issueCapability({ purpose: 'catalogue-staging', direction: 'node-to-app' });
    const before = link.snapshot();
    expect(link.dispatchOutbound(staging, ping)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot()).toEqual(before);
    expect(link).not.toHaveProperty('observeInboundRecord');
  });

  it('requires validated domain commands for state.applied and term.open', () => {
    const node = owner('node');
    const transport = node.transport();
    expect(node.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);

    finishTrunkHandshake(node);
    const image = trunkTestEmptyImage(2);
    const { s: _s, ...active } = trunkTestActive(image);
    const before = node.snapshot();
    expect(node.dispatchOutbound(outboundCapFor(node), { ...active, t: 'state.applied' }).ok).toBe(false);
    expect(node.snapshot()).toEqual(before);

    const app = owner('app');
    activateTrunkApp(app);
    const appBefore = app.snapshot();
    expect(app.dispatchOutbound(outboundCapFor(app), {
      v: 1, t: 'term.open', ch: 2, sid: 's-1', mode: 'observe',
      afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
    }).ok).toBe(false);
    expect(app.snapshot()).toEqual(appBefore);
  });

  it('rechecks the current app authority after the node acknowledges the staged revision', () => {
    let revision = 1;
    const app = owner('app', { currentAuthorityRevision: () => revision });
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(app);
    const image = trunkTestEmptyImage(2);
    for (const record of image.records) expect(app.dispatchOutbound(cap, withoutS(record)).ok).toBe(true);
    const activation = trunkTestActive(image, 1);
    expect(app.dispatchInbound(app.transport(), { ...activation, t: 'state.applied' }).ok).toBe(true);
    const before = app.snapshot();
    revision = 2;
    expect(app.dispatchOutbound(cap, withoutS(activation))).toEqual({ ok: false, code: 'authority-revision-changed' });
    expect(app.snapshot()).toEqual(before);
    const replacement = buildTrunkAuthorityImage({
      syncGeneration: 2, stateRevision: revision, firstS: cap.peek(), revocations: [], grants: [],
    });
    if (!replacement.ok) throw new Error(replacement.code);
    for (const record of replacement.records) expect(app.dispatchOutbound(cap, withoutS(record)).ok).toBe(true);
    expect(app.deadlineAt()).toBe(before.activationDeadlineAt);
    const fresh = trunkTestActive(replacement, 2);
    expect(app.dispatchInbound(app.transport(), { ...fresh, t: 'state.applied' }).ok).toBe(true);
    expect(app.dispatchOutbound(cap, withoutS(fresh)).ok).toBe(true);
    expect(app.phase()).toBe('ACTIVE');
  });

  it('uses the frozen ready direction and locally terminates on an outbound closure', () => {
    const app = owner('app');
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, { v: 1, t: 'bye', ch: 0 })).toMatchObject({ ok: true, s: 0 });
    expect(app.termination()).toEqual({ code: 'bye', preAdmission: false });
    expect(app.admittedOutbound()[0]).toMatchObject({ t: 'bye', s: 0 });
    expect(trunkOutboundVerdict('ready', 'app', 'HANDSHAKING')).toEqual({ ok: true });
  });

  it('keeps an admitted image after a refused outbound end', () => {
    const app = owner('app');
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(app);
    const [begin, end] = trunkTestEmptyImage(2).records;
    expect(app.dispatchOutbound(cap, withoutS(begin!)).ok).toBe(true);
    const before = app.snapshot();
    expect(app.dispatchOutbound(cap, { ...withoutS(end!), imageSha256: '0'.repeat(64) }).ok).toBe(false);
    expect(app.snapshot()).toEqual(before);
    expect(app.dispatchOutbound(cap, withoutS(end!)).ok).toBe(true);
  });

  it('requires the app verifier to admit auth before ready', () => {
    const app = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role: 'app',
      verifyAuth: () => ({ ok: false, code: 'auth-bad-signature' }),
    });
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(app.dispatchInbound(app.transport(), trunkTestAuth())).toMatchObject({
      ok: false, code: 'auth-bad-signature', observed: true, terminated: true,
    });
    expect(app.dispatchOutbound(cap, withoutS(trunkTestReady(1))).ok).toBe(false);
    expect(app.snapshot().sequences).toEqual({ 'app-to-node': 1, 'node-to-app': 1 });
  });

  it('observes the pre-ready enrolment refusal before it closes the generation', () => {
    const node = owner('node');
    const result = node.dispatchInbound(node.transport(), {
      v: 1, t: 'err', ch: 0, s: 0, code: 'enrolment-refresh-expired', retryable: false,
    });
    expect(result).toEqual({
      ok: false, code: 'enrolment-refresh-expired', observed: true, terminated: true, preAdmission: false,
    });
    expect(node.snapshot().sequences['app-to-node']).toBe(1);
  });

});
