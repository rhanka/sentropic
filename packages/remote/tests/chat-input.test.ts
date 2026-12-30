import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserRecord } from '../src/broker/protocol.ts';
import { b64, controlled, scenario, terminal } from './fixtures/broker/scenario.ts';

test('should tell the workstation which input comes from the chat, and send any other input as today', async (t) => {
  const { browser, node, ch } = await controlled(scenario(t));
  const input = { ...terminal, t: 'term.in', epoch: 7, ackThrough: 0, origin: 'user', dataB64: b64('hello') } as const;
  const sent = (inSeq: number, more: object = {}) => {
    browser.send({ ...input, ch: 2, inSeq, ...more } as BrowserRecord);
    return node.socket.last('term.in');
  };
  assert.deepEqual(sent(1), { ...input, ch, inSeq: 1 });
  assert.deepEqual(sent(2, { chat: true }), { ...input, ch, inSeq: 2, chat: true });
  // Any other value is dropped, as an unknown field is today.
  for (const [index, chat] of [false, 'true', 1, null].entries()) {
    assert.deepEqual(sent(3 + index, { chat }), { ...input, ch, inSeq: 3 + index });
  }
});
