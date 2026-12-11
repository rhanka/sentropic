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
import { createTrunkLinkOwner } from '../../src/trunk/link.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate, type TrunkActivationGate } from '../../src/trunk/state-sync.js';
import {
  createTrunkTerminalChannels as createTrunkTerminalChannelsRaw,
  type TrunkTerminalChannelsOptions,
} from '../../src/trunk/terminal.js';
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

const createTrunkTerminalChannels = (
  options: Partial<TrunkTerminalChannelsOptions> & Pick<TrunkTerminalChannelsOptions, 'attachment'>,
) => createTrunkTerminalChannelsRaw({
  activationGate: openGate(),
  authorizedNodes: ['node-1', 'node-2'],
  ...options,
});

const closedGate = (): TrunkActivationGate => createTrunkActivationGate({ now: () => 0 });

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
const openLink = (nodes: readonly string[] = ['node-1']) => createTrunkLinkOwner({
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
    const a = createTrunkTerminalChannels({ attachment: TENANT_A });
    const b = createTrunkTerminalChannels({ attachment: TENANT_B });
    const openA = a.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    const openB = b.open({ attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' });
    if (!openA.ok || !openB.ok) throw new Error('expected open');
    expect(openA.key).not.toBe(openB.key);
    expect(a.channel('s-1')?.nodeId).toBe('node-1');
    expect(a.channelsFor(TENANT_A, 's-1')).not.toBeNull();
    expect(a.channelsFor(TENANT_B, 's-1')).toBeNull();
    expect(b.channelsFor(TENANT_A, 's-1')).toBeNull();
    expect(b.channelsFor(TENANT_B, 's-1')).not.toBeNull();
  });

  it('refuses terminal open and resume for a foreign attachment scope', () => {
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A, nodeId: 'node-1' });
    expect(channels.open({ attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(channels.resume({ attachment: TENANT_B, sid: 's-1', nodeId: 'node-1', afterSeq: 4, receivedSegBytes: 0 }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(channels.channel('s-1')).toBeNull();
  });

  it('refuses terminal open and resume for a node outside the authorized attachment', () => {
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A, nodeId: 'node-1' });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-9', afterSeq: 0, receivedSegBytes: 0 }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(channels.channel('s-1')).toBeNull();
  });

  it('refuses to rebind an open sid to another node', () => {
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(channels.channel('s-1')?.nodeId).toBe('node-1');
  });

  it('keeps every terminal channel closed until the activation gate opens', () => {
    const gate = closedGate();
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A, activationGate: gate });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', afterSeq: 2, receivedSegBytes: 12 }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(channels.channel('s-1')).toBeNull();
    gate.activate();
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    gate.reset();
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', afterSeq: 2, receivedSegBytes: 12 }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(channels.channel('s-1')).toBeNull();
  });

  it('requires the authenticated attachment and clears channels on reset', () => {
    expect(() => createTrunkTerminalChannelsRaw({ activationGate: openGate() } as never)).toThrow(TypeError);
    expect(() => createTrunkTerminalChannelsRaw({ attachment: TENANT_A } as never)).toThrow(TypeError);
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A, nodeId: 'node-1' });
    const opened = channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' });
    if (!opened.ok) throw new Error('expected open');
    expect(opened.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2, mode: 'open', afterSeq: 0, receivedSegBytes: 0 });
    const resumed = channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', afterSeq: 7, receivedSegBytes: 32 });
    if (!resumed.ok) throw new Error('expected resume');
    expect(resumed.channel).toMatchObject({ mode: 'resume', afterSeq: 7, receivedSegBytes: 32 });
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', afterSeq: -1, receivedSegBytes: 0 }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', afterSeq: 0, receivedSegBytes: 20000 }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    expect(channels.open({ attachment: TENANT_A, sid: '', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-invalid' });
    channels.reset();
    expect(channels.channel('s-1')).toBeNull();
  });

  // N3: term.gap carries `ch` and no `sid` (§7.2) and credit is accounted
  // per allocated ch (§7.4 rule 2), so one channel names exactly one
  // terminal on the link.
  it('never lets two terminals acquire the same channel', () => {
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(channels.open({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(channels.channel('s-2')).toBeNull();
    const free = channels.open({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1', ch: 3 });
    if (!free.ok) throw new Error('expected open');
    expect(free.channel.ch).toBe(3);
    expect(channels.resume({ attachment: TENANT_A, sid: 's-3', nodeId: 'node-1', ch: 2, afterSeq: 0, receivedSegBytes: 0 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    // Closing the registry frees every channel for the next generation.
    channels.reset();
    expect(channels.open({ attachment: TENANT_A, sid: 's-3', nodeId: 'node-1' }).ok).toBe(true);
  });

  // N2: a binding belongs to one link generation, never to a gate boundary.
  it('binds terminal channels to one link generation and drops them on transition', () => {
    const gate = openGate();
    let generation = 1;
    const channels = createTrunkTerminalChannels({
      attachment: TENANT_A,
      activationGate: gate,
      linkGeneration: () => generation,
    });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(channels.channel('s-1')?.ch).toBe(2);
    // §7.5: the generation transition closes the gate and moves the link on;
    // the gate reopens without any refused bind in between.
    generation = 2;
    gate.reset();
    gate.activate();
    expect(channels.channel('s-1')).toBeNull();
    expect(channels.channelsFor(TENANT_A, 's-1')).toBeNull();
    const reopened = channels.open({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' });
    if (!reopened.ok) throw new Error('expected open');
    expect(reopened.channel.ch).toBe(2);
    expect(channels.resume({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1', ch: 2, afterSeq: 0, receivedSegBytes: 0 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
  });

  it('refuses terminal channel lookups while the link is not active', () => {
    const gate = openGate();
    const channels = createTrunkTerminalChannels({ attachment: TENANT_A, activationGate: gate });
    expect(channels.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    gate.reset();
    expect(channels.channel('s-1')).toBeNull();
    expect(channels.channelsFor(TENANT_A, 's-1')).toBeNull();
  });

  // N1: node authorization comes from the attachment's authenticated node
  // set, never from the requested node.
  it('requires the authenticated node set of the attachment', () => {
    expect(() => createTrunkTerminalChannelsRaw({
      attachment: TENANT_A,
      activationGate: openGate(),
    } as never)).toThrow(TypeError);
    expect(() => createTrunkTerminalChannelsRaw({
      attachment: TENANT_A,
      activationGate: openGate(),
      authorizedNodes: [] as string[],
    } as never)).toThrow(TypeError);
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
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const sibling = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    expect(toApp.direction).toBe('node-to-app');
    expect(toNode.direction).toBe('app-to-node');
    expect(toApp.generation()).toBe(1);
    expect(sibling.peek()).toBe(toApp.peek());
    // §7.2: activation emitted ready and state.applied on the first two slots
    // of this direction.
    const start = toApp.peek();
    expect(toApp.next()).toBe(start);
    expect(sibling.next()).toBe(start + 1);
    // The inbound space only ever moved by observation: hello, the two image
    // records and state.active consumed slots 0–3.
    expect(toNode.peek()).toBe(4);
    expect(link.isNodeAuthorized('node-1')).toBe(true);
    expect(link.isNodeAuthorized('node-9')).toBe(false);
  });

  it('resets the activation predicate and both s spaces exactly once per generation transition', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const toNode = link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' });
    const allocated = toApp.next();
    // The activation records consumed slots 0–3; the next inbound slot is 4.
    expect(toNode.observe(4)).toBe(true);
    expect(link.snapshot().sequences).toEqual({
      'node-to-app': allocated + 1,
      'app-to-node': 5,
    });
    link.beginGeneration(2);
    // One transition, one reset: the predicate closes and both spaces restart.
    expect(link.generation()).toBe(2);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 0, 'app-to-node': 0 });
    // I1: the previous generation's capabilities are refusals, not handles.
    expect(() => toApp.next()).toThrow(RangeError);
    expect(toNode.observe(0)).toBe(false);
    expect(() => link.beginGeneration(2)).toThrow(RangeError);
    expect(() => link.beginGeneration(1)).toThrow(RangeError);
  });

  it('terminates the whole link on a protocol violation, for one generation only', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.assertActive()).toEqual({ ok: true });
    link.terminate('catalogue-cat-seq');
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    link.beginGeneration(2);
    expect(link.termination()).toBeNull();
  });

  it('requires the authenticated attachment, an authenticated node set and a forward generation', () => {
    expect(() => createTrunkLinkOwner({ authorizedNodes: ['node-1'], role: 'node' } as never)).toThrow(TypeError);
    expect(() => createTrunkLinkOwner({ attachment: TENANT_A, authorizedNodes: [], role: 'node' } as never)).toThrow(TypeError);
    expect(() => createTrunkLinkOwner({ attachment: TENANT_A, authorizedNodes: [''], role: 'node' } as never)).toThrow(TypeError);
    // §2.1: the endpoint role decides the direction of every capability.
    expect(() => createTrunkLinkOwner({ attachment: TENANT_A, authorizedNodes: ['node-1'] } as never)).toThrow(TypeError);
    const link = createTrunkLinkOwner({ attachment: TENANT_A, authorizedNodes: ['node-1'], role: 'node' });
    expect(() => link.beginGeneration(0)).toThrow(RangeError);
    expect(() => link.beginGeneration(1)).toThrow(RangeError);
  });

  it('hands out one terminal binding table per generation and drops its bindings on transition', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    link.beginGeneration(2);
    expect(link.binding('s-1')).toBeNull();
    activateTrunkLink(link, TENANT_A);
    // I13: the previous generation's binding never comes back.
    expect(link.binding('s-1')).toBeNull();
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }).ok).toBe(true);
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-3', nodeId: 'node-9' }))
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
    expect(link.openTerminal(toApp, openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    // §7.2/§7.5: the re-open travels app→node, so a node-side capability
    // never emits it, bound or not.
    expect(link.reopenTerminal(toNode, reopenInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect((link as unknown as Record<string, unknown>).resumeTerminal).toBeUndefined();
    // A foreign attachment and an unauthorized node never bind, so neither
    // can reach dispatch.
    expect(link.bindTerminal({ attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.openTerminal(toApp, openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('dispatches only the bound channel and stamps the link sequence', () => {
    const link = openLink(['node-1', 'node-2']);
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const opened = link.openTerminal(toApp, openedInput);
    if (!opened.ok) throw new Error('expected dispatch');
    // §7.1: the first slot of this direction already carried state.applied.
    expect(opened.record).toMatchObject({ v: 1, t: 'term.opened', ch: 2, s: 2, sid: 's-1' });
    expect(opened.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(link.openTerminal(toApp, { ...openedInput, ch: 3 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.openTerminal(toApp, { ...openedInput, nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.openTerminal(toApp, { ...openedInput, sid: 's-9' }))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('closes every terminal dispatch when the link is not active', () => {
    const link = openLink();
    activateTrunkLink(link, TENANT_A);
    const toApp = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    // I1/I2: a fresh generation closes the predicate and drops the binding.
    link.beginGeneration(2);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.binding('s-1')).toBeNull();
    expect(() => toApp.next()).toThrow(RangeError);
    expect(link.openTerminal(link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }), openedInput))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    // §2.2: a terminated generation dispatches nothing either.
    activateTrunkLink(link, TENANT_A);
    expect(link.bindTerminal({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    link.terminate('catalogue-cat-seq');
    expect(link.openTerminal(link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }), openedInput))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.reopenTerminal(
      link.issueCapability({ purpose: 'terminal', direction: 'app-to-node' }),
      reopenInput,
    )).toEqual({ ok: false, code: 'terminal-unauthorized' });
  });
});
