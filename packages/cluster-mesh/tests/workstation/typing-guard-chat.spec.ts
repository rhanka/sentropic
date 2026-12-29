import { expect, it } from 'vitest';
import { isTrunkRecord as link } from '../../src/workstation/link/types.js';
import { isTrunkRecord as local } from '../../src/workstation/local/h2a/runtime/remote-agent/types.js';

it.each([['link', link], ['local', local]] as const)('admits the field in the %s record only as true', (_, admits) => {
  const record = { v: 1, t: 'term.in', ch: 2, s: 1, sid: 'sid', generation: 'g', incarnation: 'i', epoch: 1, inSeq: 1,
    ackThrough: 0, origin: 'user', dataB64: 'YQ==' };
  expect([record, { ...record, chat: true }, { ...record, chat: false }].map(item => admits(item))).toEqual([true, true, false]);
});
