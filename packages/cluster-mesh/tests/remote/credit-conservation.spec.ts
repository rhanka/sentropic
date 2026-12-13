// RM-C Lot D (DESIGN-state-model.md §4.2, I15): conservation — a refusal
// changes neither the cumulative accepted data nor the credit limits, while
// accepted changes stay monotonic within the ledger's lifetime. The accounting
// units are the frozen §7.4 ones: catSeq plus encoded JCS bytes on the
// catalogue channel, output-record ordinals plus raw UTF-8 bytes on a terminal
// channel.
import { describe, expect, it } from 'vitest';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import { trunkRecordJcsBytes } from '../../src/trunk/wire.js';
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

const openChannel = (link: TrunkLinkOwner): void => {
  const terminal = link.issueCapability({ purpose: 'terminal', direction: 'node-to-app' });
  const bound = link.bindTerminal(terminal, {
    attachment: link.attachment(), sid: 'sess-1', nodeId: 'node-2', ch: 2,
  });
  if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
  const opened = link.openTerminal(terminal, bound.handle, {
    generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  if (!opened.ok) throw new Error(`expected confirmation: ${opened.code}`);
};

const laneOn = (link: TrunkLinkOwner, ch: number) => createTrunkCreditLane({
  hopId: 'trunk-1', direction: 'node-to-app', ch, attachmentKey: 'test-attachment', link,
});

const termOut = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, t: 'term.out', ch: 2, s: 0, sid: 'sess-1', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==', ...over,
});

const grantOn = (
  link: TrunkLinkOwner,
  over: Partial<RemoteCreditGrant> = {},
): RemoteCreditGrant => ({
  hopId: `trunk:${TRUNK_TEST_ATTACHMENT.enrolmentRef}`, direction: 'node-to-app', ch: 2, linkGeneration: link.generation(),
  creditRevision: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
  sendLimitSeq: 8, sendLimitBytes: 131072, ...over,
});

describe('RM-C Lot D credit ownership: conservation and byte accounting', () => {
  it('counts terminal credit in raw UTF-8 bytes and record ordinals', () => {
    const link = activeNodeLink();
    openChannel(link);
    const lane = laneOn(link, 2);
    lane.push('node-2', termOut());
    expect(lane.pull()).toMatchObject({ catSeq: 1, cumulativeBytes: 1 });
    lane.push('node-2', termOut({ dataB64: 'QUJD', firstSeq: 2, lastSeq: 2 }));
    expect(lane.pull()).toMatchObject({ catSeq: 2, cumulativeBytes: 4 });
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      nextOrdinal: 3, cumulativeRecords: 2, cumulativeBytes: 4,
    });
  });

  it('counts catalogue credit in the encoded JCS bytes of the stamped record', () => {
    const link = activeNodeLink();
    const lane = laneOn(link, 1);
    lane.push('node-1', {
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'],
    });
    const pulled = lane.pull();
    if (!pulled) throw new Error('expected send');
    expect(pulled.catSeq).toBe(1);
    expect(link.creditLedger(1, 'node-to-app')).toMatchObject({
      nextOrdinal: 2,
      cumulativeRecords: 1,
      cumulativeBytes: trunkRecordJcsBytes(pulled.record).byteLength,
    });
  });

  it('keeps accepted data and limits absolute across every refusal', () => {
    const link = activeNodeLink();
    openChannel(link);
    const lane = laneOn(link, 2);
    const credit = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 2 });
    lane.push('node-2', termOut());
    lane.push('node-2', termOut({ dataB64: 'QUJD', firstSeq: 2, lastSeq: 2 }));
    expect(lane.pull()).not.toBeNull();
    expect(lane.pull()).not.toBeNull();
    expect(link.applyCredit(credit, grantOn(link, {
      receivedThroughSeq: 1, receivedThroughBytes: 1, sendLimitSeq: 9, sendLimitBytes: 131073,
    }))).toBe('allow');
    // A non-boundary acknowledgement and a regressed ceiling are both refused.
    expect(link.applyCredit(credit, grantOn(link, {
      creditRevision: 3, receivedThroughSeq: 2, receivedThroughBytes: 3,
      sendLimitSeq: 9, sendLimitBytes: 131073,
    }))).toBe('relay_frame_conflict');
    expect(link.applyCredit(credit, grantOn(link, {
      creditRevision: 3, receivedThroughSeq: 2, receivedThroughBytes: 4,
      sendLimitSeq: 8, sendLimitBytes: 131073,
    }))).toBe('relay_frame_conflict');
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({
      creditRevision: 2, receivedThroughSeq: 1, receivedThroughBytes: 1,
      sendLimitSeq: 9, sendLimitBytes: 131073, cumulativeRecords: 2, cumulativeBytes: 4,
    });
    // A schema-refused record spends no ordinal, no byte and no link sequence.
    const before = link.snapshot().sequences['node-to-app'];
    lane.push('node-2', termOut({ dataB64: Buffer.alloc(40000, 0x61).toString('base64') }));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_record' });
    expect(link.snapshot().sequences['node-to-app']).toBe(before);
    expect(link.creditLedger(2, 'node-to-app')).toMatchObject({ nextOrdinal: 3, cumulativeBytes: 4 });
  });
});
