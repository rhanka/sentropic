import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ArtifactCommentRow, ArtifactCommentsRead } from '../server/comments/comments.ts';
import { createPageWrites } from '../server/comments/page-writes.ts';
import { createFollowService } from '../server/v1/follow-service.ts';
import type { FollowRows } from '../server/v1/follow-rows.ts';
import { PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';

const pageId = randomUUID();
const keyA = 'a'.repeat(43);
let now = 1_800_000_000_000;
const waitingRow = (body = 'question'): ArtifactCommentRow => ({ commentId: randomUUID(), threadId: randomUUID(),
  anchor: 'D1', threadReleaseId: 'r1', principal: 'owner', isOwner: true, attribution: PAGE_ATTRIBUTION,
  revision: 'r', archived: false, createdAt: now - 60_000, editedAt: null, body });
const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

function setup(readWaiting: (principal: string, page: string) => Promise<ArtifactCommentsRead | null>,
  flags: { stopped?: boolean; keys?: Set<string> } = {}) {
  const writes = createPageWrites();
  const rows: FollowRows = {
    accept: async () => { throw new Error('unused'); },
    find: async (_page, key) => flags.keys?.has(key) === false ? null : { principal: 'owner', expiresAt: new Date(now) },
    isStopped: async () => flags.stopped === true,
    setStopped: async (_page, _principal, stopped) => { flags.stopped = stopped; },
  };
  const service = createFollowService({ rows, pageWrites: writes, readWaiting, clock: { now: () => now } });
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

