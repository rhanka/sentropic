import { expect, it } from 'vitest';
import {
  acceptsSxWatch, isSxWatch, trunkInboundVerdict, trunkOutboundVerdict, validateTrunkRecord,
  type SxWatch,
} from '../../src/trunk/index.js';

const mapping = { ch: 2, sid: 'session', producer: 'source' };
const watch: SxWatch = {
  ...mapping, v: 1, s: 1, t: 'x-sx-watch-v2', producer: null, afterCliSeq: 0,
  receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
};

it('checks the exact extension before generic extension handling', () => {
  expect(isSxWatch(watch)).toBe(true);
  for (const change of [{ ch: 0 }, { ch: 1 }, { sid: '' }, { producer: '' }, { producer: 'x'.repeat(17) },
    { afterCliSeq: 1 }, { receivedThroughSeq: 9 }, { sendLimitBytes: -1 }, { extra: 1 }]) {
    expect(validateTrunkRecord({ ...watch, ...change }).ok).toBe(false);
  }
  const other = { v: 1, s: 1, ch: 2, t: 'x-sx-watch-next', extra: 1 };
  expect(validateTrunkRecord(other).ok).toBe(true);
  expect(isSxWatch(other)).toBe(false);
  expect(validateTrunkRecord({ ...other, t: watch.t }).ok).toBe(false);
  // The v1 name is now an unknown extension and confers no structured profile.
  expect(isSxWatch({ ...watch, t: 'x-sx-watch' })).toBe(false);
});

it('admits only the assigned direction after activation', () => {
  for (const t of ['x-sx-watch-v2', 'sx.permission', 'sx.answer', 'sx.input', 'sx.event']) {
    const toNode = t !== 'sx.event';
    expect(trunkInboundVerdict(t, 'node', 'ACTIVE').ok).toBe(toNode);
    expect(trunkOutboundVerdict(t, 'node', 'ACTIVE').ok).toBe(!toNode);
    expect(trunkInboundVerdict(t, 'app', 'ACTIVE').ok).toBe(!toNode);
    expect(trunkOutboundVerdict(t, 'app', 'ACTIVE').ok).toBe(toNode);
    expect(trunkInboundVerdict(t, 'node', 'INITIAL_SYNC').ok).toBe(false);
  }
});

it('pins continuation to one producer and start pair with cumulative hop-local grants', () => {
  const start = { ...watch, producer: 'source', afterCliSeq: 42 };
  expect(acceptsSxWatch(watch, mapping)).toBe(true);
  expect(acceptsSxWatch(start, mapping)).toBe(true);
  expect(acceptsSxWatch(start, { ...mapping, producer: 'other' })).toBe(false);
  expect(acceptsSxWatch(start, { ...mapping, sid: 'other' })).toBe(false);
  expect(acceptsSxWatch(start, { ...mapping, ch: 3 })).toBe(false);
  const grant = { ...start, s: 2, receivedThroughSeq: 2, receivedThroughBytes: 400,
    sendLimitSeq: 10, sendLimitBytes: 131472 };
  expect(acceptsSxWatch(grant, mapping)).toBe(false);
  expect(acceptsSxWatch(grant, mapping, start)).toBe(true);
  expect(acceptsSxWatch({ ...grant, s: 3 }, mapping, grant)).toBe(true);
  for (const key of ['receivedThroughSeq', 'receivedThroughBytes', 'sendLimitSeq', 'sendLimitBytes'] as const) {
    expect(acceptsSxWatch({ ...grant, [key]: grant[key] - 1 }, mapping, grant)).toBe(false);
  }
  expect(acceptsSxWatch(grant, mapping, watch)).toBe(false);
  expect(acceptsSxWatch({ ...grant, afterCliSeq: 43 }, mapping, start)).toBe(false);
  expect(acceptsSxWatch({ ...grant, receivedThroughSeq: 9 }, mapping, start)).toBe(false);
});
