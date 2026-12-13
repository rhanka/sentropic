// RM-C Lot D (DESIGN-state-model.md §4.2, I13, I14, I15): closing a binding
// destroys its ledger, and a generation replacement destroys every ledger
// exactly once — as the link owner's own transition, never as a lane's
// bookkeeping. A lane neither rewinds the shared `s` space nor touches the
// activation gate, and the new generation starts with fresh ledgers.
import { describe, expect, it } from 'vitest';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import type { TrunkLinkOwner, TrunkTerminalHandle } from '../../src/trunk/link.js';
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

const openChannel = (link: TrunkLinkOwner, ch = 2): { handle: TrunkTerminalHandle } => {
  const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
  const bound = link.bindTerminal(terminal, {
    attachment: link.attachment(), sid: 'sess-1', nodeId: 'node-2', ch,
  });
  if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
  const opened = link.openTerminal(terminal, bound.handle, {
    generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  if (!opened.ok) throw new Error(`expected confirmation: ${opened.code}`);
  return { handle: bound.handle };
};

const laneOn = (link: TrunkLinkOwner, ch: number) => createTrunkCreditLane({
  hopId: 'trunk-1', direction: 'node-to-app', ch, attachmentKey: 'test-attachment', link,
});

const termOut = (): Record<string, unknown> => ({
  v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==',
});

describe('RM-C Lot D credit ownership: closure and reconnect', () => {
  it('destroys the channel ledger when its binding closes', () => {
    const link = activeNodeLink();
    const { handle } = openChannel(link, 2);
    const lane = laneOn(link, 2);
    lane.push('node-2', termOut());
    expect(lane.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ nextOrdinal: 2, cumulativeBytes: 1 });
    const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    // §4.2/I13: closure consumes no `s` — the outbound sequence is conserved.
    const sequenceBeforeClose = link.snapshot().sequences['node-to-app'];
    expect(link.closeTerminal(terminal, handle)).toEqual({ ok: true, ch: 2, sid: 'sess-1' });
    expect(link.snapshot().sequences['node-to-app']).toBe(sequenceBeforeClose);
    expect(link.creditLedger(2, 'node-to-app')).toBeNull();
    expect(link.binding(2)).toBeNull();
    expect(handle.isCurrent()).toBe(false);
    expect(handle.state()).toBe('CLOSED');
    // The closed channel is unallocated again: no lane, no ledger, no transmission.
    expect(() => laneOn(link, 2)).toThrow(RangeError);
    lane.push('node-2', termOut());
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'credit-unallocated' });
    expect(lane.pendingCount()).toBe(0);
    // A fresh allocation opens a fresh ledger, not the destroyed one.
    openChannel(link, 2);
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      generation: 1, nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0,
      creditRevision: 1, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
  });

  it('resets credit on the owner generation transition without a lane touching gate or s', () => {
    const link = activeNodeLink();
    openChannel(link, 2);
    const lane = laneOn(link, 2);
    const credit = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 2 });
    lane.push('node-2', termOut());
    expect(lane.pull()).not.toBeNull();
    expect(link.applyCredit(credit, {
      hopId: 'trunk:er-1', direction: 'node-to-app', ch: 2, linkGeneration: 1,
      creditRevision: 2, receivedThroughSeq: 1, receivedThroughBytes: 1,
      sendLimitSeq: 9, sendLimitBytes: 131073,
    })).toBe('allow');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ creditRevision: 2, sendLimitSeq: 9 });
    lane.push('node-2', termOut());
    link.beginGeneration(2, link.lifecycleToken());
    // §7.5: one owner transition destroys every ledger of the generation.
    expect(link.creditLedger(2, 'node-to-app')).toBeNull();
    expect(link.creditLedger(1, 'node-to-app')).toBeNull();
    // §7.1: the owner resets the shared `s` space; the lane never does.
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(lane.linkGeneration()).toBe(1);
    expect(lane.pendingCount()).toBe(1);
    // While the replacement handshakes the stale lane fails closed, then loudly.
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
    expect(link.assertActive().ok).toBe(false);
    activateTrunkLink(link);
    expect(() => lane.pull()).toThrow(RangeError);
    // The new generation pre-allocates its own catalogue ledger with a full window.
    expect(link.creditLedger(1, 'node-to-app')).toEqual({
      ch: 1, direction: 'node-to-app', generation: 2, allocationId: expect.any(Number), creditRevision: 1,
      nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
    });
    // And a fresh terminal allocation starts its ledger from the first ordinal.
    expect(() => laneOn(link, 2)).toThrow(RangeError);
    openChannel(link, 2);
    const next = laneOn(link, 2);
    next.push('node-2', termOut());
    expect(next.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      generation: 2, nextOrdinal: 2, cumulativeRecords: 1, cumulativeBytes: 1, creditRevision: 1,
    });
  });

  it('keeps capabilities and handles of a closed allocation dead after channel reallocation', () => {
    const link = activeNodeLink();
    const { handle } = openChannel(link, 2);
    const lane = laneOn(link, 2);
    const credit = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 2 });
    lane.push('node-2', termOut());
    expect(lane.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
    const grant = {
      hopId: 'trunk:er-1', direction: 'node-to-app' as const, ch: 2, linkGeneration: 1,
      creditRevision: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131072,
    };
    expect(link.applyCredit(credit, grant)).toBe('allow');
    const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    const sequenceBeforeClose = link.snapshot().sequences['node-to-app'];
    expect(link.closeTerminal(terminal, handle)).toEqual({ ok: true, ch: 2, sid: 'sess-1' });
    expect(link.snapshot().sequences['node-to-app']).toBe(sequenceBeforeClose);
    // The channel id is reallocated inside the same generation, with a fresh ledger.
    const reopened = openChannel(link, 2);
    expect(reopened.handle).not.toBe(handle);
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      generation: 1, nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0, creditRevision: 1,
    });
    // I13/I14: the retained lane, capability and handle of the closed allocation
    // stay refused against the replacement ledger — permanently, not only while
    // the channel happens to be unallocated.
    expect(handle.isCurrent()).toBe(false);
    expect(handle.state()).toBe('CLOSED');
    expect(handle.channel()).toBeNull();
    expect(link.openTerminal(terminal, handle, {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    })).toEqual({ ok: false, code: 'terminal-unauthorized' });
    expect(link.applyCredit(credit, grant)).toBe('relay_frame_conflict');
    const sequenceBeforePull = link.snapshot().sequences['node-to-app'];
    lane.push('node-2', termOut());
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'credit-unallocated' });
    expect(lane.pendingCount()).toBe(0);
    expect(link.snapshot().sequences['node-to-app']).toBe(sequenceBeforePull);
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      nextOrdinal: 1, cumulativeRecords: 0, cumulativeBytes: 0, creditRevision: 1,
    });
    // A lane of the replacement allocation sends normally on the fresh ledger.
    const next = laneOn(link, 2);
    next.push('node-2', termOut());
    expect(next.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
  });

  it('refuses a stale lane credit revision across allocations and generations', () => {
    const link = activeNodeLink();
    const { handle } = openChannel(link, 2);
    const lane = laneOn(link, 2);
    expect(lane.creditRevision()).toBe(1);
    expect(lane.applyCredit({
      hopId: 'trunk:er-1', direction: 'node-to-app', ch: 2, linkGeneration: 1,
      creditRevision: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131072,
    })).toBe('allow');
    expect(lane.creditRevision()).toBe(2);
    // §4.2/I14: observation is fenced like mutation — the lane of the closed
    // allocation never reads the replacement ledger of the same channel id.
    const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
    expect(link.closeTerminal(terminal, handle)).toEqual({ ok: true, ch: 2, sid: 'sess-1' });
    openChannel(link, 2);
    expect(() => lane.creditRevision()).toThrow(RangeError);
    const replacement = laneOn(link, 2);
    expect(replacement.creditRevision()).toBe(1);
    // Nor does a previous-generation lane observe the new generation's ledger.
    link.beginGeneration(2, link.lifecycleToken());
    expect(() => replacement.creditRevision()).toThrow(RangeError);
    activateTrunkLink(link);
    expect(() => replacement.creditRevision()).toThrow(RangeError);
    openChannel(link, 2);
    expect(laneOn(link, 2).creditRevision()).toBe(1);
  });
});
