// RM-C §7.7 Suite 5: the same nodeId enrolled in two tenants must never
// share catalogue or lane state. Ingestion resolves only the authorized
// attachment (meshId, tenantId, enrolmentRef, nodeId); a same-sid collision
// across tenants stays isolated; a tenant switch starts a fresh scope.
import { describe, expect, it, vi } from 'vitest';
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
import { createTrunkLink } from '../../src/trunk/link.js';
import { createTrunkLinkSequencer } from '../../src/trunk/seq.js';
import { createTrunkActivationGate, type TrunkActivationGate } from '../../src/trunk/state-sync.js';
import {
  createTrunkTerminalChannels as createTrunkTerminalChannelsRaw,
  type TrunkTerminalChannelsOptions,
} from '../../src/trunk/terminal.js';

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
// activation gate, the two per-direction `s` sequencers and the connection
// generation, so a generation transition resets shared state exactly once —
// for every surface at once — and every operational entry consults the same
// gate (§7.1, §7.5).
describe('RM-C trunk link owner', () => {
  it('owns one activation gate and one sequencer per direction', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    expect(link.generation()).toBe(1);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.activationGate().activate()).toBe(true);
    expect(link.assertActive()).toEqual({ ok: true });
    expect(link.sequencer('node-to-app')).toBe(link.sequencer('node-to-app'));
    expect(link.sequencer('node-to-app')).not.toBe(link.sequencer('app-to-node'));
    expect(link.sequencer('node-to-app').generation()).toBe(1);
    expect(link.isNodeAuthorized('node-1')).toBe(true);
    expect(link.isNodeAuthorized('node-9')).toBe(false);
  });

  it('resets the gate and both sequencers exactly once per generation transition', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    const gate = link.activationGate();
    const resetSpy = vi.spyOn(gate, 'reset');
    gate.activate();
    const toApp = link.sequencer('node-to-app');
    const toNode = link.sequencer('app-to-node');
    expect(toApp.next()).toBe(0);
    expect(toNode.next()).toBe(0);
    const seen: number[] = [];
    link.onTransition((generation: number) => seen.push(generation));
    link.transition(2);
    // One transition, one gate reset, whatever the number of bound surfaces.
    expect(seen).toEqual([2]);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(link.generation()).toBe(2);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(toApp.peek()).toBe(0);
    expect(toApp.generation()).toBe(2);
    expect(toNode.peek()).toBe(0);
    expect(toNode.generation()).toBe(2);
    expect(() => link.transition(2)).toThrow(RangeError);
    expect(() => link.transition(1)).toThrow(RangeError);
  });

  it('terminates the whole link on a protocol violation, for one generation only', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    link.activationGate().activate();
    expect(link.assertActive()).toEqual({ ok: true });
    link.terminate('catalogue-cat-seq');
    expect(link.termination()).toEqual({ code: 'catalogue-cat-seq', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    link.transition(2);
    expect(link.termination()).toBeNull();
  });

  it('requires the authenticated attachment, an authenticated node set and a forward generation', () => {
    expect(() => createTrunkLink({ authorizedNodes: ['node-1'] } as never)).toThrow(TypeError);
    expect(() => createTrunkLink({ attachment: TENANT_A, authorizedNodes: [] } as never)).toThrow(TypeError);
    expect(() => createTrunkLink({ attachment: TENANT_A, authorizedNodes: [''] } as never)).toThrow(TypeError);
    expect(() => createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'], generation: 0 } as never))
      .toThrow(RangeError);
  });

  it('hands out one terminal registry per generation and drops its bindings on transition', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    link.activationGate().activate();
    const registry = link.terminals();
    expect(registry.open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    expect(registry.open({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    link.transition(2);
    expect(registry.channel('s-1')).toBeNull();
    const next = link.terminals();
    expect(next).not.toBe(registry);
    expect(link.activationGate().activate()).toBe(true);
    expect(next.open({ attachment: TENANT_A, sid: 's-2', nodeId: 'node-1' }).ok).toBe(true);
    expect(next.open({ attachment: TENANT_A, sid: 's-3', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
  });
});

// N1: terminal authorization is enforced at the operational dispatch
// boundary, not only inside the registry — an unauthorized open or resume
// never reaches the wire, and the bound channel decides the channel number.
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
  const resumeInput = {
    sid: 's-1',
    nodeId: 'node-1',
    generation: 2,
    incarnation: 3,
    afterSeq: 0,
    receivedSegBytes: 0,
    epoch: null,
    lastAckedInSeq: 0,
  };

  it('refuses to dispatch term.opened and resume without an authorized channel binding', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    link.activationGate().activate();
    expect(link.openTerminal(openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.resumeTerminal(resumeInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    // A foreign attachment and an unauthorized node never bind, so neither
    // can reach dispatch.
    expect(link.terminals().open({ attachment: TENANT_B, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'terminal-cross-attachment' });
    expect(link.terminals().open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-9' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    expect(link.openTerminal(openedInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.resumeTerminal(resumeInput)).toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('dispatches only the bound channel and stamps the link sequence', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1', 'node-2'] });
    link.activationGate().activate();
    expect(link.terminals().open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    const opened = link.openTerminal(openedInput);
    if (!opened.ok) throw new Error('expected dispatch');
    expect(opened.record).toMatchObject({ v: 1, t: 'term.opened', ch: 2, s: 0, sid: 's-1' });
    expect(opened.channel).toMatchObject({ sid: 's-1', nodeId: 'node-1', ch: 2 });
    expect(link.openTerminal({ ...openedInput, ch: 3 }))
      .toEqual({ ok: false, code: 'terminal-channel-mismatch' });
    expect(link.openTerminal({ ...openedInput, nodeId: 'node-2' }))
      .toEqual({ ok: false, code: 'terminal-node-mismatch' });
    const resumed = link.resumeTerminal({ ...resumeInput, ch: 2 });
    if (!resumed.ok) throw new Error('expected dispatch');
    // §7.1: resume travels app→node, so it takes that direction's own `s`.
    expect(resumed.record).toMatchObject({ v: 1, t: 'resume', ch: 2, s: 0, sid: 's-1' });
    expect(link.openTerminal({ ...openedInput, sid: 's-9' }))
      .toEqual({ ok: false, code: 'terminal-unauthorized' });
  });

  it('closes every terminal dispatch when the link is not active', () => {
    const link = createTrunkLink({ attachment: TENANT_A, authorizedNodes: ['node-1'] });
    link.activationGate().activate();
    expect(link.terminals().open({ attachment: TENANT_A, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    link.activationGate().reset();
    expect(link.openTerminal(openedInput)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.resumeTerminal(resumeInput)).toEqual({ ok: false, code: 'sync-state-invalid' });
    link.activationGate().activate();
    link.terminate('catalogue-cat-seq');
    expect(link.openTerminal(openedInput)).toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});
