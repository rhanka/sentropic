import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createReaderAgentPresence,
  READER_AGENT_HANDSHAKE_TIMEOUT_MS,
} from '../shell/svelte/src/reader-agent-presence.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('bounded handshake wait reports the default delay', () => {
  assert.equal(READER_AGENT_HANDSHAKE_TIMEOUT_MS, 4_000);
});

test('a frame that never handshakes reports the agent as missing', async () => {
  const seen: boolean[] = [];
  const presence = createReaderAgentPresence((missing) => seen.push(missing), 20);
  presence.arm();
  await sleep(60);
  assert.deepEqual(seen, [true]);
});

test('a frame that handshakes in time never reports the agent as missing', async () => {
  const seen: boolean[] = [];
  const presence = createReaderAgentPresence((missing) => seen.push(missing), 30);
  presence.arm();
  await sleep(10);
  presence.noteHandshake();
  await sleep(60);
  assert.deepEqual(seen, []);
});

test('a late handshake clears a shown message', async () => {
  const seen: boolean[] = [];
  const presence = createReaderAgentPresence((missing) => seen.push(missing), 20);
  presence.arm();
  await sleep(60);
  assert.deepEqual(seen, [true]);
  presence.noteHandshake();
  assert.deepEqual(seen, [true, false]);
});

test('reset clears a shown message and a re-armed frame waits again', async () => {
  const seen: boolean[] = [];
  const presence = createReaderAgentPresence((missing) => seen.push(missing), 20);
  presence.arm();
  await sleep(60);
  assert.deepEqual(seen, [true]);
  presence.reset();
  assert.deepEqual(seen, [true, false]);
  presence.arm();
  await sleep(60);
  assert.deepEqual(seen, [true, false, true]);
});
