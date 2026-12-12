// §7.4/I15: a lane sends only inside the credit its ledger grants, and a
// raised ceiling is what lets a paused lane resume. The baseline window is 8
// frames / 131 072 bytes, so the record ceiling and the byte ceiling are two
// distinct walls: this spec drives the catalogue and the terminal ledger into
// each one, raises exactly that ceiling, and checks that the resumed
// transmission stops again at the new wall. Every expectation is an absolute
// ledger value the owner reports; a record's encoded width is predicted from
// the frozen JCS codec, never measured from an earlier send.
import { describe, expect, it } from 'vitest';
import { jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import {
  REMOTE_CREDIT_MAX_BYTES,
  REMOTE_CREDIT_MAX_RECORDS,
  type RemoteCreditGrant,
} from '../../src/remote/credit-baseline.js';
import { TRUNK_TERM_DEFAULT_CHANNEL } from '../../src/trunk/terminal.js';
import { TRUNK_CAT_ROW_MAX_JCS_BYTES } from '../../src/trunk/records.js';
import {
  TRUNK_TEST_ATTACHMENT,
  activateTrunkLink,
  createTrunkTestLink,
  terminalCapFor,
} from './link-testkit.js';

const CH = 1;
const TERM_CH = TRUNK_TERM_DEFAULT_CHANNEL;
const encoder = new TextEncoder();

const activeNodeLink = (): TrunkLinkOwner => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1', 'node-2'],
    role: 'node',
  });
  activateTrunkLink(link);
  return link;
};

const laneOn = (link: TrunkLinkOwner, ch: number) => createTrunkCreditLane({
  hopId: 'trunk-1', direction: 'node-to-app', ch, attachmentKey: 'test-attachment', link,
});

const creditCap = (link: TrunkLinkOwner, ch: number) =>
  link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: ch });

const ledgerOf = (link: TrunkLinkOwner, ch: number) => {
  const ledger = link.creditLedger(ch, 'node-to-app');
  if (ledger === null) throw new Error(`expected the ch ${ch} ledger`);
  return ledger;
};

/** §7.2: a catalogue delta whose rows weigh close to the 480-byte row cap. */
const catDelta = (rows: number): Record<string, unknown> => ({
  v: 1, t: 'cat.delta', ch: CH, s: 0, catSeq: 0, nodeId: 'node-1', removes: [],
  upserts: Array.from({ length: rows }, (_, index) => ({
    sid: `s-${String(index).padStart(3, '0')}`,
    name: 'n'.repeat(64),
    workspaceLabel: 'w'.repeat(64),
    cliHost: 'h'.repeat(16),
    workStatus: 'work-status-max',
    terminalHost: 'th-max-8',
    startedAt: '2026-12-11T00:00:00.000Z',
    instanceId: `i-${String(index).padStart(3, '0')}`,
    instanceStatus: 'live',
  })),
});

/** §7.4 rule 2(a): terminal output is accounted in raw payload bytes. */
const termOut = (rawBytes: number): Record<string, unknown> => ({
  v: 1, t: 'term.out', ch: TERM_CH, s: 0, sid: 'sess-1', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true,
  dataB64: Buffer.alloc(rawBytes, 0x41).toString('base64'),
});

/**
 * A grant acknowledging every record already sent — an actual sent boundary,
 * which §7.4 requires — carrying the two absolute ceilings the test names.
 * §7.4 bounds each ceiling to 8 records / 131 072 bytes beyond that boundary,
 * so the helper refuses to submit a grant the chain would reject.
 */
const grantLimits = (
  link: TrunkLinkOwner,
  ch: number,
  limits: { readonly seq: number; readonly bytes: number },
): string => {
  const ledger = ledgerOf(link, ch);
  expect(limits.seq).toBeGreaterThanOrEqual(ledger.sendLimitSeq);
  expect(limits.bytes).toBeGreaterThanOrEqual(ledger.sendLimitBytes);
  expect(limits.seq - ledger.cumulativeRecords).toBeLessThanOrEqual(REMOTE_CREDIT_MAX_RECORDS);
  expect(limits.bytes - ledger.cumulativeBytes).toBeLessThanOrEqual(REMOTE_CREDIT_MAX_BYTES);
  const grant: RemoteCreditGrant = {
    hopId: `trunk:${TRUNK_TEST_ATTACHMENT.enrolmentRef}`,
    direction: 'node-to-app', ch, linkGeneration: link.generation(),
    creditRevision: ledger.creditRevision + 1,
    receivedThroughSeq: ledger.cumulativeRecords,
    receivedThroughBytes: ledger.cumulativeBytes,
    sendLimitSeq: limits.seq, sendLimitBytes: limits.bytes,
  };
  return link.applyCredit(creditCap(link, ch), grant);
};

describe('RM-C Lot D credit ceilings: catalogue record and byte walls', () => {
  it('stops the catalogue lane at its record ceiling and resumes on a record raise', () => {
    const link = activeNodeLink();
    const lane = laneOn(link, CH);
    for (let index = 0; index < REMOTE_CREDIT_MAX_RECORDS; index += 1) {
      lane.push('node-1', catDelta(1));
      expect(lane.pull()).not.toBeNull();
    }
    expect(ledgerOf(link, CH)).toEqual({
      ch: CH, direction: 'node-to-app', generation: 1, allocationId: expect.any(Number),
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS,
      sendLimitBytes: REMOTE_CREDIT_MAX_BYTES,
      creditRevision: 1,
      nextOrdinal: REMOTE_CREDIT_MAX_RECORDS + 1,
      receivedThroughSeq: 0, receivedThroughBytes: 0,
      cumulativeBytes: expect.any(Number),
    });
    // The next record is neither refused nor dropped: the lane pauses with the
    // record queued and spends nothing, which is the exhaustion contract.
    const acceptedBytes = ledgerOf(link, CH).cumulativeBytes;
    lane.push('node-1', catDelta(1));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
    expect(ledgerOf(link, CH)).toMatchObject({
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS,
      cumulativeBytes: acceptedBytes,
      nextOrdinal: REMOTE_CREDIT_MAX_RECORDS + 1,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS,
    });
    // Two more records of credit, no more bytes: exactly two cross, and the
    // queued record is the first of them.
    expect(grantLimits(link, CH, {
      seq: REMOTE_CREDIT_MAX_RECORDS + 2, bytes: REMOTE_CREDIT_MAX_BYTES,
    })).toBe('allow');
    expect(lane.pull()).not.toBeNull();
    lane.push('node-1', catDelta(1));
    expect(lane.pull()).not.toBeNull();
    expect(ledgerOf(link, CH)).toMatchObject({
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS + 2,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS + 2,
      sendLimitBytes: REMOTE_CREDIT_MAX_BYTES,
      creditRevision: 2,
    });
    lane.push('node-1', catDelta(1));
    expect(lane.pull()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
    expect(ledgerOf(link, CH)).toMatchObject({ cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS + 2 });
  });

  it('stops the catalogue lane at its byte ceiling with records to spare and resumes on a byte raise', () => {
    const link = activeNodeLink();
    const lane = laneOn(link, CH);
    lane.push('node-1', catDelta(16));
    expect(lane.pull()).not.toBeNull();
    // The record window keeps being refreshed; the byte ceiling stays the
    // absolute 131 072 of the ledger, so encoded bytes are what runs out.
    let rounds = 0;
    let predicted = 0;
    for (;;) {
      lane.push('node-1', catDelta(16));
      if (lane.pull() !== null) continue;
      const ledger = ledgerOf(link, CH);
      // §7.2: the queued record is predicted from the frozen codec, stamped
      // with the ordinal and the `s` the owner will give it.
      predicted = encoder.encode(jcsCanonicalize({
        ...catDelta(16), catSeq: ledger.nextOrdinal, s: link.snapshot().sequences['node-to-app'],
      })).length;
      if (ledger.sendLimitSeq - ledger.cumulativeRecords > 0) {
        // The record ceiling is not what stopped it: the encoded width alone
        // crosses the byte ceiling, and the lane reports no refusal.
        expect(ledger.cumulativeBytes).toBeLessThanOrEqual(ledger.sendLimitBytes);
        expect(ledger.cumulativeBytes + predicted).toBeGreaterThan(ledger.sendLimitBytes);
        expect(lane.pullRefusal()).toBeNull();
        expect(lane.pendingCount()).toBe(1);
        break;
      }
      // A record raise only: the byte ceiling is unchanged, so the next draw
      // must exhaust it again.
      expect(grantLimits(link, CH, {
        seq: ledger.cumulativeRecords + REMOTE_CREDIT_MAX_RECORDS, bytes: ledger.sendLimitBytes,
      })).toBe('allow');
      rounds += 1;
      expect(rounds).toBeLessThan(8);
    }
    const paused = ledgerOf(link, CH);
    expect(rounds).toBeGreaterThan(0);
    expect(paused.sendLimitBytes).toBe(REMOTE_CREDIT_MAX_BYTES);
    const overage = paused.cumulativeBytes + predicted - paused.sendLimitBytes;
    expect(overage).toBeGreaterThan(0);
    expect(overage).toBeLessThan(TRUNK_CAT_ROW_MAX_JCS_BYTES * 17);
    // Exactly the overage: the queued record crosses and lands on the new
    // ceiling to the byte, then the next one stops again.
    expect(grantLimits(link, CH, {
      seq: paused.sendLimitSeq, bytes: paused.sendLimitBytes + overage,
    })).toBe('allow');
    expect(lane.pull()).not.toBeNull();
    const resumed = ledgerOf(link, CH);
    expect(resumed.cumulativeBytes).toBe(paused.cumulativeBytes + predicted);
    expect(resumed.cumulativeBytes).toBe(resumed.sendLimitBytes);
    expect(resumed.sendLimitSeq).toBe(paused.sendLimitSeq);
    lane.push('node-1', catDelta(16));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toBeNull();
    expect(ledgerOf(link, CH)).toMatchObject({ cumulativeBytes: resumed.cumulativeBytes });
  });
});

describe('RM-C Lot D credit ceilings: terminal record and byte walls', () => {
  const openTerminal = (link: TrunkLinkOwner): void => {
    const bound = link.bindTerminal(terminalCapFor(link), {
      attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-1', nodeId: 'node-1', ch: TERM_CH,
    });
    if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
    const opened = link.openTerminal(terminalCapFor(link), bound.handle, {
      generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
      modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    });
    if (!opened.ok) throw new Error(`expected confirmation: ${opened.code}`);
  };

  it('stops the terminal lane at its record ceiling and resumes on a record raise', () => {
    const link = activeNodeLink();
    openTerminal(link);
    const lane = laneOn(link, TERM_CH);
    for (let index = 0; index < REMOTE_CREDIT_MAX_RECORDS; index += 1) {
      lane.push('node-1', termOut(1));
      expect(lane.pull()).not.toBeNull();
    }
    // Raw payload bytes are nowhere near the byte wall: only records are spent.
    expect(ledgerOf(link, TERM_CH)).toMatchObject({
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS,
      cumulativeBytes: REMOTE_CREDIT_MAX_RECORDS,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS,
      sendLimitBytes: REMOTE_CREDIT_MAX_BYTES,
      nextOrdinal: REMOTE_CREDIT_MAX_RECORDS + 1,
      creditRevision: 1,
    });
    expect(ledgerOf(link, TERM_CH).sendLimitBytes - ledgerOf(link, TERM_CH).cumulativeBytes)
      .toBe(REMOTE_CREDIT_MAX_BYTES - REMOTE_CREDIT_MAX_RECORDS);
    lane.push('node-1', termOut(1));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
    // Exactly one more record of credit: the queued record crosses, the next
    // draw stops at the new ceiling, and no byte was granted by accident.
    expect(grantLimits(link, TERM_CH, {
      seq: REMOTE_CREDIT_MAX_RECORDS + 1, bytes: REMOTE_CREDIT_MAX_BYTES,
    })).toBe('allow');
    expect(lane.pull()).not.toBeNull();
    expect(ledgerOf(link, TERM_CH)).toMatchObject({
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS + 1,
      cumulativeBytes: REMOTE_CREDIT_MAX_RECORDS + 1,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS + 1,
      sendLimitBytes: REMOTE_CREDIT_MAX_BYTES,
      creditRevision: 2,
    });
    lane.push('node-1', termOut(1));
    expect(lane.pull()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
  });

  it('stops the terminal lane at its byte ceiling with records to spare and resumes on a byte raise', () => {
    const link = activeNodeLink();
    openTerminal(link);
    const lane = laneOn(link, TERM_CH);
    const chunk = 16_384;
    lane.push('node-1', termOut(1));
    expect(lane.pull()).not.toBeNull();
    // Refresh the record window to 9 and hold the byte ceiling: the raw
    // payload of the next records, not their count, is what runs out.
    expect(grantLimits(link, TERM_CH, {
      seq: REMOTE_CREDIT_MAX_RECORDS + 1, bytes: REMOTE_CREDIT_MAX_BYTES,
    })).toBe('allow');
    for (let index = 0; index < 7; index += 1) {
      lane.push('node-1', termOut(chunk));
      expect(lane.pull()).not.toBeNull();
    }
    lane.push('node-1', termOut(chunk));
    expect(lane.pull()).toBeNull();
    const paused = ledgerOf(link, TERM_CH);
    expect(paused).toMatchObject({
      cumulativeRecords: REMOTE_CREDIT_MAX_RECORDS,
      cumulativeBytes: 1 + 7 * chunk,
      sendLimitSeq: REMOTE_CREDIT_MAX_RECORDS + 1,
      sendLimitBytes: REMOTE_CREDIT_MAX_BYTES,
      creditRevision: 2,
    });
    // The record ceiling still owes one record, so only bytes can be the wall:
    // the queued chunk crosses it by the single byte the tiny record spent.
    const overage = paused.cumulativeBytes + chunk - paused.sendLimitBytes;
    expect(paused.sendLimitSeq - paused.cumulativeRecords).toBe(1);
    expect(overage).toBe(1);
    expect(paused.cumulativeBytes + chunk).toBe(1 + 8 * chunk);
    expect(lane.pullRefusal()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
    // The byte raise carries record headroom of its own: the resumed chunk
    // leaves three records of credit behind, so the next refusal can only come
    // from the byte ceiling and never from a spent record window.
    const recordHeadroom = 3;
    expect(grantLimits(link, TERM_CH, {
      seq: paused.sendLimitSeq + recordHeadroom, bytes: paused.sendLimitBytes + overage,
    })).toBe('allow');
    const beforeResume = link.snapshot().sequences['node-to-app'];
    expect(lane.pull()).not.toBeNull();
    const resumed = ledgerOf(link, TERM_CH);
    expect(resumed.cumulativeRecords).toBe(REMOTE_CREDIT_MAX_RECORDS + 1);
    expect(resumed.cumulativeBytes).toBe(REMOTE_CREDIT_MAX_BYTES + overage);
    expect(resumed.cumulativeBytes).toBe(resumed.sendLimitBytes);
    expect(resumed.sendLimitSeq - resumed.cumulativeRecords).toBe(recordHeadroom);
    const sentAfterResume = link.snapshot().sequences['node-to-app'];
    expect(sentAfterResume).toBe(beforeResume + 1);
    lane.push('node-1', termOut(chunk));
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toBeNull();
    expect(lane.pendingCount()).toBe(1);
    // Exhaustion is a pause, not a send: the ledger keeps every absolute value
    // and the transport sequence stays exactly where the last send left it.
    expect(ledgerOf(link, TERM_CH)).toMatchObject({
      cumulativeRecords: resumed.cumulativeRecords,
      cumulativeBytes: resumed.cumulativeBytes,
      sendLimitSeq: resumed.sendLimitSeq,
      sendLimitBytes: resumed.sendLimitBytes,
      creditRevision: resumed.creditRevision,
      nextOrdinal: resumed.nextOrdinal,
    });
    expect(link.snapshot().sequences['node-to-app']).toBe(sentAfterResume);
  });
});
