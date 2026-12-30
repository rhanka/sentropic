import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  FOLLOW_INTERVAL_MS, createReaderFollow, normalizeFollow, normalizeWrites,
  type ReaderFollowContext, type ReaderFollowState,
} from '../shell/svelte/src/reader-follow.ts';

const settle = async () => { for (let n = 0; n < 5; n += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

function start(t: TestContext, answers: (ReaderFollowContext | Error)[],
  seed?: Partial<ReaderFollowContext>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asks = 0;
  const follows: (ReaderFollowState | null)[] = [];
  let loads = 0;
  const follow = createReaderFollow({
    ask: async () => {
      const answer = answers[Math.min(asks, answers.length - 1)];
      asks += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onFollow: (next) => { follows.push(next); },
    onWrites: () => { loads += 1; },
  }, seed);
  return {
    follow, follows, loads: () => loads, asks: () => asks,
    forward: async (ms: number) => { t.mock.timers.tick(ms); await settle(); },
  };
}

const on: ReaderFollowState = { state: 'on', session: 'claude:desk:0123456789ab',
  lastSeen: 1_700_000_000_000, waiting: 2, receivedAt: 1_700_000_060_000, refreshedAt: null };

test('it asks at once when the panel opens, then every interval', async (t) => {
  const { follow, asks, forward } = start(t, [{ follow: on, writes: '1' }], { writes: '1' });
  assert.equal(asks(), 0, 'nothing before the panel opens');
  follow.setOpen(true);
  await settle();
  assert.equal(asks(), 1);
  await forward(FOLLOW_INTERVAL_MS - 1);
  assert.equal(asks(), 1);
  await forward(1);
  assert.equal(asks(), 2);
  follow.stop();
});

test('it stops when the panel closes or the tab is hidden, and asks again on return', async (t) => {
  const { follow, asks, forward } = start(t, [{ follow: on, writes: '1' }], { writes: '1' });
  follow.setOpen(true);
  await settle();
  follow.setOpen(false);
  await forward(FOLLOW_INTERVAL_MS * 4);
  assert.equal(asks(), 1, 'closed panel asks nothing');
  follow.setOpen(true);
  await settle();
  assert.equal(asks(), 2, 'reopening asks at once');
  follow.setVisible(false);
  await forward(FOLLOW_INTERVAL_MS * 4);
  assert.equal(asks(), 2, 'hidden tab asks nothing');
  follow.setVisible(true);
  await settle();
  assert.equal(asks(), 3, 'a visible tab asks at once');
  follow.stop();
  await forward(FOLLOW_INTERVAL_MS * 2);
  assert.equal(asks(), 3, 'stopped asks nothing');
});

test('a moved writes mark loads the comments once', async (t) => {
  const moved: ReaderFollowState = { ...on, waiting: 3 };
  const { follow, follows, loads } = start(t, [
    { follow: on, writes: '1' },
    { follow: moved, writes: '2' },
    { follow: moved, writes: '2' },
  ], { follow: on, writes: '1' });
  follow.setOpen(true);
  await settle();
  t.mock.timers.tick(FOLLOW_INTERVAL_MS);
  await settle();
  assert.equal(loads(), 1, 'the change loads once');
  assert.deepEqual(follows, [moved], 'the new follow state is kept');
  t.mock.timers.tick(FOLLOW_INTERVAL_MS);
  await settle();
  assert.equal(loads(), 1, 'the same mark loads nothing more');
  follow.stop();
});

test('a failed question changes nothing and the rhythm carries on', async (t) => {
  const { follow, follows, loads, asks, forward } = start(t, [
    new Error('down'),
    { follow: on, writes: '2' },
  ], { follow: null, writes: '1' });
  follow.setOpen(true);
  await settle();
  assert.deepEqual(follows, [], 'failure keeps the last state');
  assert.equal(loads(), 0, 'failure keeps the last mark');
  await forward(FOLLOW_INTERVAL_MS);
  assert.equal(asks(), 2);
  assert.deepEqual(follows, [on]);
  assert.equal(loads(), 1, 'the mark moved while the question failed');
  follow.stop();
});

test('a null follow with no writes mark clears the state: the sending is off', async (t) => {
  const { follow, follows, loads, forward } = start(t, [
    { follow: on, writes: '1' },
    { follow: null, writes: null },
  ], { follow: on, writes: '1' });
  follow.setOpen(true);
  await settle();
  assert.deepEqual(follows, [], 'the same state is not repeated');
  await forward(FOLLOW_INTERVAL_MS);
  assert.deepEqual(follows, [null], 'the icon state is cleared, not kept');
  assert.equal(loads(), 0);
  follow.stop();
});

test('the context shapes are read without keeping a wrong form', () => {
  assert.deepEqual(normalizeFollow({ state: 'quiet', session: 'claude:desk:0123456789ab',
    lastSeen: 42, waiting: 'partial', receivedAt: null, refreshedAt: 50 }),
    { state: 'quiet', session: 'claude:desk:0123456789ab', lastSeen: 42,
      waiting: 'partial', receivedAt: null, refreshedAt: 50 });
  assert.equal(normalizeFollow(null), null);
  assert.equal(normalizeFollow({ state: 'gone' }), null);
  assert.equal(normalizeFollow('on'), null);
  assert.equal(normalizeWrites(7), 7);
  assert.equal(normalizeWrites('mark'), 'mark');
  assert.equal(normalizeWrites(undefined), null);
  assert.equal(normalizeWrites({}), null);
});
