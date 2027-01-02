import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPagesComments } from '../server/comments/comments.ts';
import { createPageWrites, monotonicClock } from '../server/comments/page-writes.ts';
import type { SiteActor } from '../server/ports.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const expectedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

test('counts are per page and start at zero', () => {
  const writes = createPageWrites();
  assert.equal(writes.count('page-a'), 0);
  writes.note('page-a');
  writes.note('page-a');
  writes.note('page-b');
  assert.deepEqual([writes.count('page-a'), writes.count('page-b'), writes.count('page-c')], [2, 1, 0]);
});

test('a write names its thread until the follow takes the names', () => {
  const writes = createPageWrites();
  writes.note('page-a', 'thread-1');
  writes.note('page-a');
  writes.note('page-a', 'thread-2');
  writes.note('page-a', 'thread-1');
  assert.deepEqual(writes.takeThreads('page-a'), ['thread-1', 'thread-2']);
  assert.deepEqual(writes.takeThreads('page-a'), [], 'taken once');
  assert.deepEqual(writes.takeThreads('page-b'), []);
});

test('the mark moves with each write and with a restart, and is stable between writes', () => {
  const writes = createPageWrites();
  const before = writes.mark('page-a');
  assert.equal(writes.mark('page-a'), before);
  writes.note('page-a');
  assert.notEqual(writes.mark('page-a'), before);
  assert.notEqual(createPageWrites().mark('page-a'), writes.mark('page-a'),
    'a restarted process marks differently even at the same count');
});

test('the monotonic clock rises past a repeated or set-back millisecond', () => {
  const values = [100, 100, 50, 101, 101];
  const next = monotonicClock(() => values.shift()!);
  assert.deepEqual([next(), next(), next(), next(), next()], [100, 101, 102, 103, 104]);
});

test('a reader sees a write by another tab even between its own writes', () => {
  const writes = createPageWrites();
  const mark = () => writes.mark('page', 'reader');
  const before = mark();
  writes.note('page', undefined, 'reader');
  assert.equal(mark(), before);
  assert.notEqual(writes.mark('page', 'other-tab'), before);
  writes.note('page', undefined, 'other-tab');
  const external = mark();
  assert.notEqual(external, before);
  writes.note('page', undefined, 'reader');
  writes.note('page', undefined, 'reader');
  assert.equal(mark(), external);
  writes.note('page');
  assert.notEqual(mark(), external);
  assert.equal(writes.count('page'), 5);
});

test('a reading is not counted; a settled write is, also when it fails', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign, env } = await startReaderStack(t, 'pages_page_writes');
  const owner = await sign('owner', 'Ada Owner');
  const { artifactId, post } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const guestCookie = await sign('guest', 'Bob Guest');
  assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
  await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml });
  const question = await (await commentsClient(call, guestCookie, artifactId)).create('a question');
  const ownerClient = await commentsClient(call, owner, artifactId);
  const ctx = ownerClient.context;
  assert.ok(ctx?.scope && ctx?.principal, 'the owner context carries scope and principal');
  const page = { scope: ctx.scope, pageId: artifactId, releaseId: ctx.releaseId, resource: ctx.resource,
    principal: ctx.principal, consented: true, canComment: true, canModerate: false,
    withContext: async <T>(run: () => Promise<T>) => run(), oneRead: async <T>(run: () => Promise<T>) => run() };
  const authority = { openTrusted: async () => page, openAsPrincipal: async () => page,
    labels: async () => ({}), describe: async () => null };
  const writes = createPageWrites();
  const comments = openPagesComments(
    { PAGES_COMMENTS: 'on', DATABASE_URL: env.DATABASE_URL, COMMENTS_CURSOR_KEY: env.COMMENTS_CURSOR_KEY },
    { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' },
      decisions: { resolve: async () => null } } as never,
    { authority: authority as never, pageWrites: writes });
  t.after(() => comments.close());
  const actor = {} as SiteActor;
  const read = await comments.listArtifactCommentsAsPrincipal(ctx.principal, artifactId);
  assert.ok(read && read.rows.some((row) => row.body === 'a question'));
  assert.equal(writes.count(artifactId), 0, 'a reading is not counted');
  const replied = await comments.writeArtifactThread(actor, artifactId,
    { threadId: question.threadId, reply: 'an answer', idempotencyKey: 'count-me-1' });
  assert.equal(replied?.ok, true, JSON.stringify(replied));
  assert.equal(writes.count(artifactId), 1, 'counted once the write has ended');
  // A reply the store refuses (600,000 characters against its 8192-byte bound):
  // a counter of successes alone would stay at 1 here.
  let refused = false;
  await comments.writeArtifactThread(actor, artifactId,
    { threadId: question.threadId, reply: 'x'.repeat(600_000), idempotencyKey: 'count-me-2' })
    .then((r) => { refused = r?.ok === false; }, () => { refused = true; });
  assert.equal(refused, true, 'the store refused the oversized reply');
  assert.equal(writes.count(artifactId), 2, 'counted also when the write fails');
  await comments.listArtifactComments(actor, artifactId).catch(() => null);
  assert.equal(writes.count(artifactId), 2, 'a publisher reading is not counted either');
  // seen: without the exact revision of what waits, an answer or a closing is refused.
  const ownerQuestion = await (await commentsClient(call, owner, artifactId)).create('owner request');
  const waitingRead = await comments.listArtifactCommentsAsPrincipal(ctx.principal, artifactId);
  const waitingRow = waitingRead?.rows.find((r) => r.threadId === ownerQuestion.threadId);
  assert.ok(waitingRow?.seen, 'the reading stamps the seen of a waiting thread');
  const seen = waitingRow!.seen!;
  const changed = { ok: false, code: 'comment_changed' } as const;
  assert.deepEqual(await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'on it', idempotencyKey: 'seen-1' }), changed, 'no seen while a thread waits');
  assert.deepEqual(await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'on it', idempotencyKey: 'seen-2', seen: 'stale' }), changed, 'an old seen');
  assert.deepEqual(await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, state: 'closed' }), changed, 'a closing without seen');
  assert.equal((await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'on it', idempotencyKey: 'seen-3', seen }))?.ok, true, 'the present seen');
  assert.deepEqual(await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'again', idempotencyKey: 'seen-4', seen }), changed,
    'nothing waits any more, so the old seen is refused');
  assert.equal((await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'again', idempotencyKey: 'seen-5' }))?.ok, true, 'a free message without seen');
  const replay = await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, reply: 'on it', idempotencyKey: 'seen-3', seen });
  assert.deepEqual([replay?.ok, replay?.ok && replay.changed], [true, false], 'a known key replays before the seen check');
  assert.equal((await comments.writeArtifactThread(actor, artifactId,
    { threadId: ownerQuestion.threadId, state: 'closed', seen: 'stale' }))?.ok, false,
    'a closing with a seen while nothing waits is refused');
});
