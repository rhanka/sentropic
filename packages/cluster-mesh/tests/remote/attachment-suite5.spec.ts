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
import { type TrunkTerminalHandle } from '../../src/trunk/link.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate } from '../../src/trunk/state-sync.js';
import { createTrunkTerminalTable } from '../../src/trunk/terminal.js';
import { createTrunkTestLink } from './link-testkit.js';
import { activateTrunkLink } from './link-testkit.js';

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

// §1.2: a handle the owner never issued. It answers every query as if it were
// live, so only the owner's own record of what it issued can refuse it.
const forgedHandle = (ch = 2): TrunkTerminalHandle => Object.freeze({
  ch,
  sid: 's-1',
  nodeId: 'node-1',
  generation: 1,
  isCurrent: () => true,
  state: () => 'OPEN' as const,
  channel: () => null,
});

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

// One owner per link under test, in the node role (§2.1).
const openLink = (nodes: readonly string[] = ['node-1']) => createTrunkTestLink({
  attachment: TENANT_A,
  authorizedNodes: [...nodes],
  role: 'node',
});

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
    // §7.3 rule 4: a received record refusal closes the connection, and it is
    // never pre-admission — the record arrived after activation and was judged.
    expect(staging.stage(foreign.records[0]!)).toEqual({
      ok: false, code: 'catalogue-node-mismatch', closesLink: true, preAdmission: false,
    });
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

// M7: terminal open/resume carry the same authenticated attachment scope as
// the catalogue and credit lanes — an unauthorized attachment or node never
// acquires a channel, and a same-sid collision across tenants stays isolated.
describe('RM-C Suite 5 terminal attachment isolation', () => {
  it('keys terminal channels by the full attachment tuple, not sid alone', () => {
    const a = openLink();
    const b = createTrunkTestLink({ attachment: TENANT_B, authorizedNodes: ['node-1'], role: 'node' });
    activateTrunkLink(a, TENANT_A);
    activateTrunkLink(b, TENANT_B);
    const openA = a.bindTerminal(a.issueCapability({ purpose: 'terminal', direction: a.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    const openB = b.bindTerminal(b.issueCapability({ purpose: 'terminal', direction: b.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' });
    if (!openA.ok || !openB.ok) throw new Error('expected bind');
    expect(a.attachment().tenantId).not.toBe(b.attachment().tenantId);
    expect(openA.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(openB.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(a.binding(2)?.sid).toBe('s-1');
    expect(b.binding(2)?.sid).toBe('s-1');
    // §7.2: the attachment tuple keys the table, so the same sid in another
    // tenant is a separate binding with a handle of its own.
    expect(openA.handle).not.toBe(openB.handle);
    b.beginGeneration(2, b.lifecycleToken());
    expect(b.bindingForSid('s-1')).toBeNull();
    expect(openB.handle.isCurrent()).toBe(false);
    expect(a.bindingForSid('s-1')).not.toBeNull();
    expect(openA.handle.isCurrent()).toBe(true);
  });

  it('refuses terminal open and resume for a foreign attachment scope', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_B, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: 4, receivedSegBytes: 0,
    })).toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.bindingForSid('s-1')).toBeNull();
  });

  it('refuses terminal open and resume for a node outside the authorized attachment', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-9', mode: 'resume', afterSeq: 0, receivedSegBytes: 0,
    })).toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.bindingForSid('s-1')).toBeNull();
  });

  it('refuses to rebind an open sid to another node', () => {
    const link = openLink(['node-1', 'node-2']);
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.bindingForSid('s-1')?.nodeId).toBe('node-1');
  });

  it('keeps every terminal channel closed until the activation gate opens', () => {
    const link = openLink();
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: 2, receivedSegBytes: 12,
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindingForSid('s-1')).toBeNull();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    // §7.5: the generation transition closes the gate and moves the link on.
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: 2, receivedSegBytes: 12,
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindingForSid('s-1')).toBeNull();
  });

  // §4.1: the table is a bounded structure with no gate and no generation
  // source of its own — the owner supplies the generation, so a raw table
  // without one never comes into existence.
  it('requires an owner-supplied generation and carries the recovery pair', () => {
    expect(() => createTrunkTerminalTable(0)).toThrow(RangeError);
    expect(() => createTrunkTerminalTable(Number.NaN)).toThrow(RangeError);
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const opened = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    if (!opened.ok) throw new Error('expected bind');
    expect(opened.channel).toMatchObject({
      sid: 's-1', nodeId: 'node-1', ch: 2, mode: 'open', afterSeq: 0, receivedSegBytes: 0,
    });
    const resumed = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: 7, receivedSegBytes: 32,
    });
    if (!resumed.ok) throw new Error('expected resume');
    expect(resumed.channel).toMatchObject({ mode: 'resume', afterSeq: 7, receivedSegBytes: 32 });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: -1, receivedSegBytes: 0,
    })).toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', mode: 'resume', afterSeq: 0, receivedSegBytes: 20000,
    })).toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: '', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.bindingForSid('s-1')).toBeNull();
  });

  // N3: term.gap carries `ch` and no `sid` (§7.2) and credit is accounted
  // per allocated ch (§7.4 rule 2), so one channel names exactly one
  // terminal on the link.
  it('never lets two terminals acquire the same channel', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.bindingForSid('s-2')).toBeNull();
    const free = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-2', nodeId: 'node-1', ch: 3 });
    if (!free.ok) throw new Error('expected bind');
    expect(free.channel.ch).toBe(3);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-3', nodeId: 'node-1', ch: 2, mode: 'resume', afterSeq: 0, receivedSegBytes: 0,
    })).toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    // The generation transition frees every channel for the next generation.
    link.beginGeneration(2, link.lifecycleToken());
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-3', nodeId: 'node-1' }).ok).toBe(true);
  });

  // N2: a binding belongs to one link generation, never to a gate boundary.
  it('binds terminal channels to one link generation and drops them on transition', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindingForSid('s-1')?.ch).toBe(2);
    // §7.5: the generation transition closes the gate and moves the link on;
    // the gate reopens without any refused bind in between.
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    activateTrunkLink(link, TENANT_A);
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('s-1')).toBeNull();
    const rebound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' });
    if (!rebound.ok) throw new Error('expected bind');
    expect(rebound.channel.ch).toBe(2);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', ch: 2, mode: 'resume', afterSeq: 0, receivedSegBytes: 0,
    })).toEqual({ ok: false, code: 'terminal-channel-mismatch' });
  });

  it('refuses terminal channel lookups while the link is not active', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('s-1')).toBeNull();
  });

  // N1: node authorization comes from the attachment's authenticated node
  // set, never from the requested node.
  it('requires the authenticated node set of the attachment', () => {
    expect(() => createTrunkTestLink({
      attachment: TENANT_A,
      authorizedNodes: [] as string[],
      role: 'node',
    } as never)).toThrow(TypeError);
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1' })).toMatchObject({ ok: true, channel: { nodeId: 'node-1' } });
  });
});

// N4/N5 root: one owner for link-wide state. The link owns the single
// activation predicate, the two per-direction `s` spaces and the connection
// generation, so a generation transition resets shared state exactly once —
// for every surface at once — and every operational entry consults the same
// predicate (§7.1, §7.5).
describe('RM-C trunk link owner', () => {
  it('derives one activation predicate and one s space per direction', () => {
    const link = openLink();
    expect(link.generation()).toBe(1);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    activateTrunkLink(link, TENANT_A);
    expect(link.assertActive()).toEqual({ ok: true });
    // §1.2: capabilities, never a mutable gate; one `s` space per direction,
    // shared by every capability of that direction.
    const toApp = link.issueCapability({ purpose: 'lifecycle', direction: 'node-to-app' });
    const sibling = link.issueCapability({ purpose: 'lifecycle', direction: 'node-to-app' });
    const toNode = link.issueCapability({ purpose: 'lifecycle', direction: 'app-to-node' });
    expect(toApp.direction).toBe('node-to-app');
    expect(toNode.direction).toBe('app-to-node');
    expect(toApp.generation()).toBe(1);
    expect(sibling.peek()).toBe(toApp.peek());
    // §7.2: activation emitted auth and state.applied on the first two slots
    // of this direction.
    const start = toApp.peek();
    const ping = { v: 1, t: 'ping', ch: 0 };
    expect(link.dispatchOutbound(toApp, ping)).toMatchObject({ ok: true, s: start });
    expect(link.dispatchOutbound(sibling, ping)).toMatchObject({ ok: true, s: start + 1 });
    // Hello, ready, both image records and state.active consumed slots 0–4.
    expect(toNode.peek()).toBe(5);
    expect(link.isNodeAuthorized('node-1')).toBe(true);
    expect(link.isNodeAuthorized('node-9')).toBe(false);
  });

  it('resets the activation predicate and both s spaces exactly once per generation transition', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const toApp = link.issueCapability({ purpose: 'lifecycle', direction: 'node-to-app' });
    const allocatedResult = link.dispatchOutbound(toApp, { v: 1, t: 'ping', ch: 0 });
    if (!allocatedResult.ok) throw new Error('expected allocation');
    const allocated = allocatedResult.s;
    // The activation records consumed slots 0–4; the next inbound slot is 5.
    expect(link.dispatchInbound(link.transport(), { v: 1, t: 'ping', ch: 0, s: 5 }).ok).toBe(true);
    expect(link.snapshot().sequences).toEqual({
      'node-to-app': allocated + 1,
      'app-to-node': 6,
    });
    const staleTransport = link.transport();
    link.beginGeneration(2, link.lifecycleToken());
    // One transition, one reset: the predicate closes and both spaces restart.
    expect(link.generation()).toBe(2);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 0, 'app-to-node': 0 });
    // I1: the previous generation's capabilities are refusals, not handles.
    expect(link.dispatchOutbound(toApp, { v: 1, t: 'ping', ch: 0 }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(staleTransport, { v: 1, t: 'ping', ch: 0, s: 0 }))
      .toMatchObject({ ok: false, code: 'stale-transport' });
    expect(() => link.beginGeneration(2, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(1, link.lifecycleToken())).toThrow(RangeError);
  });

  it('terminates the whole link on a protocol violation, for one generation only', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.assertActive()).toEqual({ ok: true });
    link.terminate('catalogue-cat-seq', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.termination()).toBeNull();
  });

  it('requires the authenticated attachment, an authenticated node set and a forward generation', () => {
    expect(() => createTrunkTestLink({ authorizedNodes: ['node-1'], role: 'node' } as never)).toThrow(TypeError);
    expect(() => createTrunkTestLink({ attachment: TENANT_A, role: 'node' } as never)).toThrow(TypeError);
    expect(() => createTrunkTestLink({ attachment: TENANT_A, authorizedNodes: [], role: 'node' } as never)).toThrow(TypeError);
    expect(() => createTrunkTestLink({ attachment: TENANT_A, authorizedNodes: [''], role: 'node' } as never)).toThrow(TypeError);
    // §2.1: the endpoint role decides the direction of every capability.
    expect(() => createTrunkTestLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] } as never)).toThrow(TypeError);
    const link = createTrunkTestLink({ attachment: TENANT_A, authorizedNodes: ['node-1'], role: 'node' });
    expect(() => link.beginGeneration(0, link.lifecycleToken())).toThrow(RangeError);
    expect(() => link.beginGeneration(1, link.lifecycleToken())).toThrow(RangeError);
  });

  it('hands out one terminal binding table per generation and drops its bindings on transition', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.binding('s-1')).toBeNull();
    activateTrunkLink(link, TENANT_A);
    // I13: the previous generation's binding never comes back.
    expect(link.binding('s-1')).toBeNull();
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-3', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
  });
});

// N1: terminal authorization is enforced at the operational dispatch
// boundary, not only inside the binding table — an unauthorized open or a
// trunk re-open never reaches the wire, and the bound channel decides the
// channel number.
describe('RM-C terminal dispatch authorization', () => {
  const openedInput = {
    sid: 's-1',
    nodeId: 'node-1',
    generation: 2,
    incarnation: 3,
    status: 'open',
    latestSeq: 12,
    gap: false,
    modePrefix: '',
    controllerEpoch: 0,
    holderKind: 'none' as const,
    size: { cols: 80, rows: 24 },
  };
  // §7.5: a reconnect re-opens with `term.open`. §7.2 reserves `resume` for
  // the browser→app hop, so no trunk owner exposes or emits one.
  const reopenInput = {
    sid: 's-1',
    nodeId: 'node-1',
    mode: 'observe' as const,
    afterSeq: 0,
    receivedSegBytes: 0,
    cols: 80,
    rows: 24,
  };

  it('refuses to dispatch term.opened and a trunk re-open without an authorized channel binding', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    // §1.2: a handle the owner never issued is refused before any record is built.
    expect(link.openTerminal(toApp, forgedHandle(), openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    // §7.2/§7.5: the re-open travels app→node, so a node-side capability
    // never emits it, bound or not.
    expect(link.reopenTerminal(toNode, forgedHandle(), reopenInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect((link as unknown as Record<string, unknown>).resumeTerminal).toBeUndefined();
    // A foreign attachment and an unauthorized node never bind, so neither
    // can reach dispatch.
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.openTerminal(toApp, forgedHandle(), openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('dispatches only the bound channel and stamps the link sequence', () => {
    const link = openLink(['node-1', 'node-2']);
    activateTrunkLink(link, TENANT_A);
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error('expected bind');
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const opened = link.openTerminal(toApp, bound.handle, openedInput);
    if (!opened.ok) throw new Error('expected dispatch');
    // §7.1: the first slot of this direction already carried state.applied.
    expect(opened.record).toMatchObject({ v: 1, t: 'term.opened', ch: 2, s: 2, sid: 's-1' });
    expect(opened.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(link.openTerminal(toApp, bound.handle, { ...openedInput, ch: 3 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.openTerminal(toApp, bound.handle, { ...openedInput, nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.openTerminal(toApp, bound.handle, { ...openedInput, sid: 's-9' }))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('closes every terminal dispatch when the link is not active', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const bound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error('expected bind');
    // I1/I2: a fresh generation closes the predicate and drops the binding.
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.binding(2)).toBeNull();
    expect(link.bindingForSid('s-1')).toBeNull();
    expect(link.dispatchOutbound(toApp, { v: 1, t: 'ping', ch: 0 }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(bound.handle.isCurrent()).toBe(false);
    expect(link.openTerminal(link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }), bound.handle, openedInput))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    // §2.2: a terminated generation dispatches nothing either.
    activateTrunkLink(link, TENANT_A);
    const rebound = link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    if (!rebound.ok) throw new Error('expected bind');
    link.terminate('catalogue-cat-seq', { lifecycleToken: link.lifecycleToken() });
    expect(link.openTerminal(link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }), rebound.handle, openedInput))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.reopenTerminal(
      link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' }),
      rebound.handle,
      reopenInput,
    )).toEqual({ ok: false, code: 'terminal-unauthorized' });
  });
});
