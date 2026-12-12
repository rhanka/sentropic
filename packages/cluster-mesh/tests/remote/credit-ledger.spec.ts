// RM-C Lot D (DESIGN-state-model.md §4.2, I14, I15): the credit ledger is a
// subordinate entry of the link owner's channel table, keyed by channel and
// credited data direction. A terminal ledger cannot exist without a current
// allocation, and a ledger never accepts a record of another channel, binding,
// direction, permission or generation.
import { describe, expect, it } from 'vitest';
import type { TrunkCreditLane } from '../../src/trunk/credit.js';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import type { TrunkLinkOwner, TrunkTerminalHandle } from '../../src/trunk/link.js';
import { TRUNK_TERM_DEFAULT_CHANNEL } from '../../src/trunk/terminal.js';
import type { RemoteCreditGrant } from '../../src/remote/credit-baseline.js';
import {
  activateTrunkLink,
  createTrunkTestLink,
  TRUNK_TEST_ATTACHMENT,
} from './link-testkit.js';

const activeNodeLink = (): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1', 'node-2'],
    role: 'node',
  });
  activateTrunkLink(link);
  return link;
};

const bindChannel = (
  link: TrunkLinkOwner,
  ch: number = TRUNK_TERM_DEFAULT_CHANNEL,
  sid = 'sess-1',
  nodeId = 'node-2',
  confirm = true,
): { handle: TrunkTerminalHandle } => {
  const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
  const bound = link.bindTerminal(terminal, { attachment: link.attachment(), sid, nodeId, ch });
  if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
  if (confirm) {
    const opened = link.openTerminal(terminal, bound.handle, {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    });
    if (!opened.ok) throw new Error(`expected confirmation: ${opened.code}`);
  }
  return { handle: bound.handle };
};

const laneOn = (link: TrunkLinkOwner, ch: number): TrunkCreditLane => createTrunkCreditLane({
  hopId: 'trunk-1', direction: 'node-to-app', ch, attachmentKey: 'test-attachment', link,
});

const termOut = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==', ...over,
});

const deltaFor = (sid: string, nodeId = 'node-1'): Record<string, unknown> => ({
  v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId, upserts: [], removes: [sid],
});

const grantOn = (
  link: TrunkLinkOwner,
  ch: number,
  over: Partial<RemoteCreditGrant> = {},
): RemoteCreditGrant => ({
  hopId: `trunk:${TRUNK_TEST_ATTACHMENT.enrolmentRef}`, direction: 'node-to-app', ch, linkGeneration: link.generation(),
  creditRevision: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
  sendLimitSeq: 8, sendLimitBytes: 131072, ...over,
});

describe('RM-C Lot D credit ownership: allocation and binding integrity', () => {
  it('refuses a terminal ledger, lane and transmission when no channel is allocated', () => {
    const link = activeNodeLink();
    // §4.2: a terminal ledger cannot exist without a current allocation.
    expect(() => link.issueCapability({
      purpose: 'credit-lane', direction: 'node-to-app', channel: 2,
    })).toThrow(RangeError);
    expect(() => laneOn(link, 2)).toThrow(RangeError);
    // §7.4: channel 0 carries no credit at all.
    expect(() => link.issueCapability({
      purpose: 'credit-lane', direction: 'node-to-app', channel: 0,
    })).toThrow(RangeError);
    expect(link.creditLedger(2, 'node-to-app')).toBeNull();
    // The catalogue ledger was installed at activation, with the full window.
    expect(link.creditLedger(1, 'node-to-app')).toEqual({
      ch: 1, direction: 'node-to-app', generation: 1, allocationId: expect.any(Number), creditRevision: 1,
      nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
    // One ledger belongs to one credited data direction; the hop's inbound space has none.
    expect(link.creditLedger(1, 'app-to-node')).toBeNull();
    expect(link.creditLedger(2, 'app-to-node')).toBeNull();
  });

  it('creates the channel ledger with the allocation and refuses transmission before confirmation', () => {
    const link = activeNodeLink();
    const { handle } = bindChannel(link, 2, 'sess-1', 'node-2', false);
    expect(handle.state()).toBe('PENDING');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      ch: 2, generation: 1, nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0,
    });
    const lane = laneOn(link, 2);
    const before = link.snapshot().sequences['node-to-app'];
    lane.push('node-2', termOut());
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'terminal-unauthorized' });
    expect(lane.pendingCount()).toBe(0);
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ nextOrdinal: 1, cumulativeBytes: 0 });
    expect(link.snapshot().sequences['node-to-app']).toBe(before);
  });

  it('refuses a record that belongs to another binding or channel', () => {
    const link = activeNodeLink();
    bindChannel(link, 2);
    const lane = laneOn(link, 2);
    for (const record of [termOut({ sid: 'sess-other' }), termOut({ incarnation: 7 })]) {
      lane.push('node-2', record);
      expect(lane.pull()).toBeNull();
      expect(lane.pullRefusal()).toEqual({ code: 'terminal-unauthorized' });
    }
    // A catalogue record on a terminal lane names another channel.
    lane.push('node-2', { ...deltaFor('a-00'), ch: 2 });
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_record' });
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ nextOrdinal: 1, cumulativeBytes: 0 });
    // The matching record then commits the first ordinal of that very ledger.
    lane.push('node-2', termOut());
    expect(lane.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
  });

  it('refuses a grant from the wrong direction, channel, permission or generation', () => {
    const link = activeNodeLink();
    bindChannel(link, 2);
    const credit = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 2 });
    // §7.4/I15: a grant naming another hop is refused as submitted — the
    // owner never rewrites its identity to fit the ledger.
    const foreignGrant = grantOn(link, 2, { hopId: 'trunk:another-hop' });
    expect(link.applyCredit(credit, foreignGrant)).toBe('relay_frame_conflict');
    expect(foreignGrant.hopId).toBe('trunk:another-hop');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ creditRevision: 1, sendLimitSeq: 8 });
    expect(link.applyCredit(credit, grantOn(link, 2, { direction: 'app-to-browser' }))).toBe('relay_frame_conflict');
    expect(link.applyCredit(credit, grantOn(link, 2, { ch: 1 }))).toBe('relay_frame_conflict');
    expect(link.applyCredit(credit, grantOn(link, 2, { linkGeneration: 42 }))).toBe('relay_frame_conflict');
    expect(link.applyCredit(
      link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' }),
      grantOn(link, 2),
    )).toBe('relay_frame_conflict');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      creditRevision: 1, receivedThroughSeq: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
    expect(link.applyCredit(credit, grantOn(link, 2))).toBe('allow');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      creditRevision: 2, receivedThroughSeq: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
  });

  it('installs the catalogue ledger at activation only — never at construction, issuance or after termination', () => {
    const link = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT,
      authorizedNodes: ['node-1', 'node-2'],
      role: 'node',
    });
    const creditLaneCapability = (): unknown => link.issueCapability({
      purpose: 'credit-lane', direction: 'node-to-app', channel: 1,
    });
    // §4.2: construction installs nothing, and capability issuance is not a
    // ledger mutation — it can only bind to a ledger activation installed.
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    expect(creditLaneCapability).toThrow(RangeError);
    expect(() => laneOn(link, 1)).toThrow(RangeError);
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    activateTrunkLink(link);
    expect(link.creditLedger(1, 'node-to-app')).toMatchObject({
      generation: 1, nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0,
      creditRevision: 1, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
    expect(creditLaneCapability).not.toThrow();
    // A replacement handshake installs its ledger at its own activation only.
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    expect(creditLaneCapability).toThrow(RangeError);
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    activateTrunkLink(link);
    expect(link.creditLedger(1, 'node-to-app')).toMatchObject({
      generation: 2, nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0, creditRevision: 1,
    });
    // Termination destroys the ledger and issuance cannot resurrect it.
    link.terminate('credit-lifecycle-closed', { lifecycleToken: link.lifecycleToken() });
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    expect(creditLaneCapability).toThrow(RangeError);
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
  });
});
