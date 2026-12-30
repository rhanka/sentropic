import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ArtifactCommentRow, ArtifactCommentsRead } from '../server/comments/comments.ts';
import { createPageWrites } from '../server/comments/page-writes.ts';
import { createFollowService } from '../server/v1/follow-service.ts';
import type { FollowRows } from '../server/v1/follow-rows.ts';
import { AI_ATTRIBUTION, PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';

const pageId = randomUUID();
const keyA = 'a'.repeat(43);
let now = 1_800_000_000_000;
const waitingRow = (body = 'question'): ArtifactCommentRow => ({ commentId: randomUUID(), threadId: randomUUID(),
  anchor: 'D1', threadReleaseId: 'r1', principal: 'owner', isOwner: true, attribution: PAGE_ATTRIBUTION,
  revision: 'r', archived: false, createdAt: now, editedAt: null, body });
const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

const FIRST = 1_800_000_000_000;
function setup(readWaiting: (principal: string, page: string) => Promise<ArtifactCommentsRead | null>,
  flags: { stopped?: boolean; accepted?: boolean; keys?: Set<string> } = {}, opts: { settings?: { readWaitMs?: number; readLimitMs?: number; sending?: boolean };
    open?: () => Promise<object | null>;
    find?: (page: string, key: string) => Promise<{ principal: string; expiresAt: Date } | null> } = {}) {
  const writes = createPageWrites();
  const rows: FollowRows = {
    accept: async () => { throw new Error('unused'); },
    find: opts.find ?? (async (_page, key) =>
      flags.keys?.has(key) === false ? null : { principal: 'owner', expiresAt: new Date(now) }),
    pageState: async () => ({ stopped: flags.stopped === true, accepted: flags.accepted === true }),
    setStopped: async (_page, _principal, stopped) => { flags.stopped = stopped; },
  };
  const service = createFollowService({ rows, pageWrites: writes, readWaiting, clock: { now: () => now },
    settings: opts.settings,
    openAsPrincipal: async () => opts.open ? opts.open() : ({}) });
  return { service, writes, ask: (stored = 0, key = keyA) => service.answer({ artifactId: pageId, instance: 'claude:demo:0123456789ab', key, stored }) };
}

test('100 questions make one reading', async () => {
  now = 1_800_000_000_000;
  let calls = 0;
  const row = waitingRow();
  const { ask } = setup(async () => { calls += 1; return { rows: [row], truncated: false }; });
  for (let index = 0; index < 100; index += 1) {
    assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } });
  }
  assert.equal(calls, 1);
});

test('a write during a reading makes another reading', async () => {
  now = 1_800_000_000_000;
  let calls = 0;
  let release: ((read: ArtifactCommentsRead) => void) | undefined;
  const { ask, writes } = setup(async () => {
    calls += 1;
    if (calls === 1) return new Promise<ArtifactCommentsRead>((resolve) => { release = resolve; });
    return { rows: [waitingRow()], truncated: false };
  });
  const first = ask();
  await tick();
  assert.equal(calls, 1);
  writes.note(pageId);
  release!({ rows: [], truncated: false });
  assert.deepEqual(await first, { ok: true, body: { state: 'on', waiting: 0, latest: 0, stored: 0 } });
  const second = await ask();
  assert.equal(calls, 2, 'the counter moved during the first reading, so the next question reads again');
  assert.equal(second.ok && second.body.waiting, 1);
});

test('busy and failed readings keep the last values; the first busy one gives 0 and 0', async () => {
  now = 1_800_000_000_000;
  const row = waitingRow();
  let mode: 'busy' | 'ok' | 'fail' = 'busy';
  const { ask, writes } = setup(async () => {
    if (mode === 'busy') throw new Error('comments busy');
    if (mode === 'fail') throw new Error('store down');
    return { rows: [row], truncated: false };
  });
  assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 0, latest: 0, stored: 0 } });
  mode = 'ok';
  assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } });
  writes.note(pageId);
  mode = 'fail';
  assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } },
    'a failed reading keeps the last values and does not keep the counter');
});

test('stored never falls and starts again for a new key; stopped reads nothing; unknown key refused', async () => {
  now = 1_800_000_000_000;
  const keyB = 'b'.repeat(43);
  let calls = 0;
  const flags = { stopped: false, keys: new Set([keyA, keyB]) };
  const { ask } = setup(async () => { calls += 1; return { rows: [waitingRow()], truncated: false }; }, flags);
  const raised = await ask(5000);
  assert.deepEqual(raised.ok && raised.body.stored, 5000);
  const kept = await ask(100);
  assert.deepEqual(kept.ok && kept.body.stored, 5000, 'stored never falls');
  const afterReset = await ask(0, keyB);
  assert.deepEqual(afterReset.ok && afterReset.body.stored, 0, 'a new key starts stored at 0 again');
  assert.deepEqual(await ask(0, 'z'.repeat(43)), { ok: false, code: 'follow_unknown' });
  flags.stopped = true;
  const before = calls;
  assert.deepEqual(await ask(9000, keyB), { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: 9000 } });
  assert.equal(calls, before, 'stopped reads no comment');
});

test('a slow reading does not hold the question: the last values go first', async () => {
  now = 1_800_000_000_000;
  const first = waitingRow('first');
  const second = { ...waitingRow('second'), createdAt: now - 30_000 };
  let calls = 0;
  let release: ((read: ArtifactCommentsRead) => void) | undefined;
  const { ask, writes } = setup(async () => {
    calls += 1;
    if (calls === 1) return { rows: [first], truncated: false };
    return new Promise<ArtifactCommentsRead>((resolve) => { release = resolve; });
  }, {}, { settings: { readWaitMs: 20 } });
  const initial = await ask();
  writes.note(pageId);
  assert.deepEqual(await ask(), initial, 'the question answers with the last values while the reading goes on');
  release!({ rows: [second], truncated: false });
  await tick();
  assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 1, latest: FIRST + 1, stored: 0 } },
    'a comment first seen waiting gets the next number, past the last given');
  assert.equal(calls, 2);
});

test('the receipt shows in the display state; waiting is unknown after a write; the stop survives a restart', async () => {
  now = 1_800_000_000_000;
  const row = waitingRow();
  const flags = { stopped: false };
  const { ask, service, writes } = setup(async () => ({ rows: [row], truncated: false }), flags);
  await ask(0);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, null);
  now += 1000;
  await ask(row.createdAt);
  const shown = await service.stateForDisplay(pageId, 'owner');
  assert.deepEqual([shown?.state, shown?.session, shown?.lastSeen, shown?.waiting, shown?.receivedAt],
    ['on', 'claude:demo:0123456789ab', now, 1, now]);
  writes.note(pageId);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.waiting, 'unknown',
    'written since the reading: the number is unknown');
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, null,
    'written since the reading: no receipt is claimed for the new text');
  const restarted = setup(async () => ({ rows: [], truncated: false }), flags).service;
  assert.deepEqual(await restarted.stateForDisplay(pageId, 'owner'),
    { state: 'nobody', session: null, lastSeen: null, waiting: 'unknown', receivedAt: null, refreshedAt: now });
  flags.stopped = true;
  assert.deepEqual(await restarted.stateForDisplay(pageId, 'owner'),
    { state: 'stopped', session: null, lastSeen: null, waiting: 'unknown', receivedAt: null, refreshedAt: now });
});

test('a new key does not inherit the reading held for the former key', async () => {
  now = 1_800_000_000_000;
  const keyB = 'b'.repeat(43);
  const row = waitingRow();
  let calls = 0;
  let release: ((read: ArtifactCommentsRead) => void) | undefined;
  const flags = { keys: new Set([keyA, keyB]) };
  const { ask } = setup(async () => {
    calls += 1;
    if (calls === 1) return new Promise<ArtifactCommentsRead>((resolve) => { release = resolve; });
    return { rows: [row], truncated: false };
  }, flags, { settings: { readWaitMs: 20 } });
  const firstA = ask(0, keyA);
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(await ask(0, keyB),
    { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } },
    'B reads for itself instead of waiting on the held reading of A');
  release!({ rows: [row], truncated: false });
  await firstA;
  assert.deepEqual(await ask(0, keyB),
    { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } },
    'once the held reading is over, B still gets the waiting comment');
  assert.equal(calls, 2);
});

test('questions asked together share the held reading', async () => {
  now = 1_800_000_000_000;
  const row = waitingRow();
  let calls = 0;
  let release: ((read: ArtifactCommentsRead) => void) | undefined;
  const { ask } = setup(async () => {
    calls += 1;
    return new Promise<ArtifactCommentsRead>((resolve) => { release = resolve; });
  });
  const pending = Array.from({ length: 10 }, () => ask());
  await tick();
  assert.equal(calls, 1, 'one reading for ten questions asked together');
  release!({ rows: [row], truncated: false });
  for (const answer of await Promise.all(pending)) {
    assert.deepEqual(answer, { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } });
  }
  assert.equal(calls, 1);
});

test('a reading that finds no right refuses; a right found again clears the refusal', async () => {
  now = 1_800_000_000_000;
  const row = waitingRow();
  let calls = 0;
  let mode: 'null' | 'ok' = 'null';
  let release: ((read: ArtifactCommentsRead | null) => void) | undefined;
  const { ask } = setup(async () => {
    calls += 1;
    if (mode === 'ok') return { rows: [row], truncated: false };
    return new Promise<ArtifactCommentsRead | null>((resolve) => { release = resolve; });
  }, {}, { settings: { readWaitMs: 20 } });
  const refused = ask();
  await tick();
  release!(null);
  assert.deepEqual(await refused, { ok: false, code: 'follow_unknown' });
  const timedOut = await ask();
  assert.deepEqual(timedOut, { ok: true, body: { state: 'on', waiting: 0, latest: 0, stored: 0 } },
    'the question answers with the last values while the reading goes on');
  release!(null);
  await tick();
  mode = 'ok';
  assert.deepEqual(await ask(),
    { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } },
    'the right is back: the refusal left by the finished reading is cleared');
  assert.equal(calls, 3);
});

test('a fresh reading starts again after ten minutes', async () => {
  now = 1_800_000_000_000;
  let calls = 0;
  const { ask } = setup(async () => { calls += 1; return { rows: [], truncated: false }; });
  await ask();
  assert.equal(calls, 1);
  now += 9 * 60_000;
  await ask();
  assert.equal(calls, 1, 'still fresh before ten minutes');
  now += 60_000;
  await ask();
  assert.equal(calls, 2, 'ten minutes after the last good reading, a new reading starts');
});


test('a reading that never ends is given up and the next question reads again', async () => {
  now = 1_800_000_000_000;
  const row = waitingRow();
  let calls = 0;
  let mode: 'hung' | 'ok' = 'hung';
  const { ask } = setup(async () => {
    calls += 1;
    if (mode === 'hung') return new Promise<ArtifactCommentsRead>(() => undefined);
    return { rows: [row], truncated: false };
  }, {}, { settings: { readLimitMs: 50 } });
  assert.deepEqual(await ask(), { ok: true, body: { state: 'on', waiting: 0, latest: 0, stored: 0 } });
  mode = 'ok';
  assert.deepEqual(await ask(),
    { ok: true, body: { state: 'on', waiting: 1, latest: row.createdAt, stored: 0 } },
    'the page was freed, so this question reads again');
  assert.equal(calls, 2);
});

test('invented keys: at most two reads at a time, then follow_busy', async () => {
  now = 1_800_000_000_000;
  let finds = 0;
  const releases: Array<() => void> = [];
  const { ask } = setup(async () => ({ rows: [], truncated: false }), {}, {
    find: () => new Promise<null>((resolve) => { finds += 1; releases.push(() => resolve(null)); }),
  });
  const pending = [ask(0, 'x'.repeat(43)), ask(0, 'y'.repeat(43))];
  await tick();
  assert.equal(finds, 2);
  assert.deepEqual(await ask(0, 'z'.repeat(43)), { ok: false, code: 'follow_busy' });
  for (const releaseFind of releases) releaseFind();
  assert.deepEqual(await Promise.all(pending), [
    { ok: false, code: 'follow_unknown' }, { ok: false, code: 'follow_unknown' }]);
  const third = ask(0, 'z'.repeat(43));
  await tick();
  assert.equal(finds, 3, 'a place is free again');
  releases.at(-1)!();
  assert.deepEqual(await third, { ok: false, code: 'follow_unknown' });
});

test('stopped: a right lost is seen at the ten-minute check, not before', async () => {
  now = 1_800_000_000_000;
  let calls = 0;
  let open = true;
  const flags = { stopped: true };
  const { ask } = setup(async () => { calls += 1; return { rows: [], truncated: false }; }, flags,
    { open: async () => open ? {} : null });
  const stopped = { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: 0 } } as const;
  assert.deepEqual(await ask(), stopped);
  open = false;
  assert.deepEqual(await ask(), stopped, 'checked less than ten minutes ago: still stopped');
  now += 10 * 60_000;
  assert.deepEqual(await ask(), { ok: false, code: 'follow_unknown' });
  assert.equal(calls, 0, 'stopped reads no comment');
});

test('two comments in one millisecond get two numbers; a reopening and a deleted answer renumber', async () => {
  now = FIRST;
  const threadId = randomUUID();
  const a = { ...waitingRow('a'), threadId };
  const b = { ...waitingRow('b'), threadId };
  const answer = { ...waitingRow('answer'), threadId, attribution: AI_ATTRIBUTION, createdAt: now + 30_000 };
  let current: ArtifactCommentRow[] = [a, b];
  const { ask, writes } = setup(async () => ({ rows: current, truncated: false }));
  const first = await ask();
  assert.deepEqual(first.ok && [first.body.waiting, first.body.latest], [2, FIRST + 1],
    'two waiting comments in one millisecond, two distinct numbers');
  current = [{ ...a, archived: true }, { ...b, archived: true }];
  writes.note(pageId, threadId);
  assert.equal((await ask()).ok && (await ask()).ok, true);
  const closed = await ask();
  assert.deepEqual(closed.ok && [closed.body.waiting, closed.body.latest], [0, 0], 'closed between two questions');
  current = [a, b];
  writes.note(pageId, threadId);
  const reopened = await ask();
  assert.ok(reopened.ok && reopened.body.latest > FIRST + 1, 'a reopening gives new numbers');
  const afterReopen = reopened.ok ? reopened.body.latest : 0;
  current = [a, b, answer];
  writes.note(pageId, threadId);
  assert.deepEqual((await ask()).ok && (await ask()).ok, true);
  const answered = await ask();
  assert.deepEqual(answered.ok && answered.body.waiting, 0, 'the answer covers the thread');
  current = [a, b];
  writes.note(pageId, threadId);
  const undeleted = await ask();
  assert.ok(undeleted.ok && undeleted.body.latest > afterReopen, 'a deleted answer waits again with a new number');
});

test('a reopening with no question in between still renumbers, through the named thread', async () => {
  now = FIRST;
  const threadId = randomUUID();
  const a = { ...waitingRow('a'), threadId };
  let current: ArtifactCommentRow[] = [a];
  const { ask, writes } = setup(async () => ({ rows: current, truncated: false }));
  const first = await ask();
  assert.ok(first.ok && first.body.latest === FIRST);
  current = [{ ...a, archived: true }];
  writes.note(pageId, threadId);
  current = [a];
  writes.note(pageId, threadId);
  const again = await ask();
  assert.ok(again.ok && again.body.latest > FIRST, 'no reading saw the closed thread, yet the number is new');
});

test('a clock set back still rises; a value never given receipts nothing; a new listener clears receipts', async () => {
  now = FIRST;
  const keyB = 'b'.repeat(43);
  const row = waitingRow();
  let current: ArtifactCommentRow[] = [row];
  const flags = { keys: new Set([keyA, keyB]) };
  const { ask, service, writes } = setup(async () => ({ rows: current, truncated: false }), flags);
  const first = await ask();
  assert.ok(first.ok && first.body.latest === FIRST);
  now = FIRST - 100_000;
  current = [{ ...row, revision: 'r2', editedAt: FIRST - 50_000 }];
  writes.note(pageId);
  const edited = await ask();
  assert.ok(edited.ok && edited.body.latest === FIRST + 1, 'the number rises past the last given, clock set back or not');
  const latest = edited.ok ? edited.body.latest : 0;
  await ask(9_999_999_999_999);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, null, 'a value Pages never gave counts as 0');
  await ask(latest);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, now, 'the given value receipts the comment');
  current = [{ ...row, revision: 'r3', editedAt: FIRST - 40_000 }];
  writes.note(pageId);
  await ask(latest);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, null,
    'an edit renumbers: the old receipt does not count for the new number');
  await ask(0, keyB);
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.receivedAt, null, 'a new listener starts with no receipts');
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.waiting, 1);
});

test('restart: nobody without an accepted session, quiet with one; quiet after 45 seconds; the switch stops all', async () => {
  now = FIRST;
  const flags = { accepted: false, stopped: false };
  const row = waitingRow();
  const restarted = setup(async () => ({ rows: [row], truncated: false }), flags).service;
  assert.equal((await restarted.stateForDisplay(pageId, 'owner'))?.state, 'nobody');
  flags.accepted = true;
  const quiet = await restarted.stateForDisplay(pageId, 'owner');
  assert.deepEqual([quiet?.state, quiet?.session, quiet?.lastSeen, quiet?.waiting], ['quiet', null, null, 'unknown']);
  const { ask, service } = setup(async () => ({ rows: [row], truncated: false }), flags);
  await ask();
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.state, 'on');
  now += 45_001;
  assert.equal((await service.stateForDisplay(pageId, 'owner'))?.state, 'quiet', 'no question for 45 seconds');
  let calls = 0;
  const off = setup(async () => { calls += 1; return { rows: [row], truncated: false }; }, flags,
    { settings: { sending: false } });
  assert.deepEqual(await off.ask(), { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: 0 } });
  assert.equal(await off.service.stateForDisplay(pageId, 'owner'), null,
    'the switch off shows nothing on the page: no icon can appear');
  assert.equal(calls, 0, 'the switch off reads no comment and announces nothing');
});

test('one invented key asked many times costs one read', async () => {
  now = 1_800_000_000_000;
  let finds = 0;
  let release = () => {};
  const { ask } = setup(async () => ({ rows: [], truncated: false }), {}, {
    find: () => new Promise<null>((resolve) => { finds += 1; release = () => resolve(null); }),
  });
  const pending = Array.from({ length: 20 }, () => ask(0, 'x'.repeat(43)));
  await tick();
  assert.equal(finds, 1);
  release();
  for (const answer of await Promise.all(pending)) assert.deepEqual(answer, { ok: false, code: 'follow_unknown' });
});

test('a question of another person counts only their own waiting comments', async () => {
  now = 1_800_000_000_000;
  const keyB = 'b'.repeat(43);
  const ownerRow = waitingRow('owner question');
  const ownerSecond = { ...waitingRow('owner second'), createdAt: now - 2_000 };
  const guestRow = { ...waitingRow('guest question'), principal: 'guest', isOwner: false, createdAt: now - 1_000 };
  const { ask, writes } = setup(async () => ({ rows: [ownerRow, ownerSecond, guestRow], truncated: false }),
    { keys: new Set([keyA, keyB]) },
    { find: async (_page, key) => ({ principal: key === keyB ? 'guest' : 'owner', expiresAt: new Date(now) }) });
  const asOwner = await ask(0, keyA);
  assert.equal(asOwner.ok && asOwner.body.waiting, 2, 'two owner comments wait for the owner session');
  writes.note(pageId);
  const asGuest = await ask(0, keyB);
  assert.equal(asGuest.ok && asGuest.body.waiting, 1,
    'one guest comment waits for the guest session, the owner ones do not');
});
