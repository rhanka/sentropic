// RM-C A/B review closure (REVIEW-ab.md) — RED pins for the fix lots,
// appended lot by lot. Each describe names the finding it closes; the
// scoped tests/remote run is the evidence record (see FIX-AB-1.md).
import { describe, expect, it } from 'vitest';
import { createTrunkLinkOwner, type TrunkLinkOwner } from '../../src/trunk/link.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  TRUNK_TEST_ATTACHMENT,
  activateTrunkLink,
  trunkTestHello,
  trunkTestReady,
  withoutS,
} from './link-testkit.js';

const clock = (start = 0) => {
  const state = { t: start };
  return {
    now: () => state.t,
    at: (t: number) => { state.t = t; },
  };
};

const openNode = (now?: () => number): TrunkLinkOwner =>
  createTrunkLinkOwner({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1'],
    role: 'node',
    ...(now === undefined ? {} : { now }),
  });

const image = (firstS: number, syncGeneration = 1) => {
  const built = buildTrunkAuthorityImage({
    syncGeneration,
    stateRevision: syncGeneration,
    revocations: [],
    grants: [],
    firstS,
  });
  if (!built.ok) throw new Error(`expected image to build: ${built.code}`);
  return built;
};

describe('review F13 — termination discards incomplete authority staging', () => {
  it('clears the applied authority when the generation terminates', () => {
    const link = openNode();
    activateTrunkLink(link);
    expect(link.snapshot().authorityActive).toBe(true);
    link.terminate('catalogue-cat-seq');
    expect(link.snapshot().authorityActive).toBe(false);
  });

  it('discards a partially staged image on termination', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    expect(link.dispatchInbound(transport, image(1).records[0] as Record<string, unknown>).ok).toBe(true);
    link.terminate('link-sequence');
    expect(link.snapshot().authorityActive).toBe(false);
    expect(link.phase()).toBe('TERMINATED');
  });
});

describe('review F5 (predicates) — the refresh-open predicate honors the deadline', () => {
  it('closes assertOpen and bindTerminal at the refresh deadline', () => {
    const clocked = clock();
    const link = openNode(clocked.now);
    const transport = link.transport();
    activateTrunkLink(link);
    clocked.at(1_000);
    expect(link.dispatchInbound(transport, image(4, 2).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.phase()).toBe('REFRESHING');
    const capability = link.issueCapability({ purpose: 'test', direction: 'node-to-app' });
    expect(capability.assertOpen()).toEqual({ ok: true });
    clocked.at(1_000 + 15_000);
    // I4: at the deadline the refresh-open predicate is closed even though
    // no timer callback has run.
    expect(capability.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindTerminal({ attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});
