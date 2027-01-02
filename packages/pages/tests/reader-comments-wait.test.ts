import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { COMMENTS_LIMIT_MS, COMMENTS_QUIET_MS, createCommentsWait } from '../shell/svelte/src/reader-comments-wait.ts';
import { openReaderComments, type CommentsContext } from '../shell/svelte/src/reader-comments.ts';

function start(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let late = 0;
  const wait = createCommentsWait(() => { late += 1; });
  return { wait, late: () => late, forward: (ms: number) => t.mock.timers.tick(ms) };
}

test('each answer starts the waiting time again', (t) => {
  const { wait, late, forward } = start(t);
  wait.begin();
  for (let n = 0; n < 5; n += 1) {
    forward(COMMENTS_QUIET_MS - 1);
    wait.answered();
  }
  assert.equal(late(), 0);
  forward(COMMENTS_QUIET_MS - 1);
  assert.equal(late(), 0);
  forward(1);
  assert.equal(late(), 1);
});

test('another reading that begins has its whole time, both the waiting time and the limit', (t) => {
  const { wait, late, forward } = start(t);
  const answerFor = (ms: number) => { for (let spent = 0; spent < ms; spent += 1000) { forward(1000); wait.answered(); } };
  wait.begin();
  forward(COMMENTS_QUIET_MS - 1);
  wait.begin();
  forward(COMMENTS_QUIET_MS - 1);
  assert.equal(late(), 0);
  wait.answered();
  answerFor(COMMENTS_LIMIT_MS - 10_000);
  wait.begin();
  answerFor(COMMENTS_LIMIT_MS - 1000);
  assert.equal(late(), 0);
  forward(1000);
  assert.equal(late(), 1);
});

test('a reading that begins once late can be late again', (t) => {
  const { wait, late, forward } = start(t);
  wait.begin();
  forward(COMMENTS_QUIET_MS);
  wait.begin();
  forward(COMMENTS_QUIET_MS - 1);
  assert.equal(late(), 1);
  forward(1);
  assert.equal(late(), 2);
});

test('answers without end are late at the limit, once', (t) => {
  const { wait, late, forward } = start(t);
  wait.begin();
  for (let spent = 0; spent < COMMENTS_LIMIT_MS - 1000; spent += 1000) {
    forward(1000);
    wait.answered();
  }
  assert.equal(late(), 0);
  forward(1000);
  assert.equal(late(), 1);
  wait.answered();
  forward(COMMENTS_LIMIT_MS);
  assert.equal(late(), 1);
  assert.equal(wait.running(), true, 'late, but still expected');
});

test('nothing is late after the end, and an answer after the end starts nothing', (t) => {
  const { wait, late, forward } = start(t);
  wait.begin();
  wait.end();
  wait.answered();
  assert.equal(wait.running(), false);
  forward(COMMENTS_LIMIT_MS);
  assert.equal(late(), 0);
  wait.begin();
  forward(COMMENTS_QUIET_MS);
  assert.equal(late(), 1);
});

const resource = { scope: { tenantId: 't1', workspaceId: 'w1' }, namespace: 'artifacts', kind: 'artifact', id: 'page' };
const context = { scope: resource.scope, resource, releaseId: 'edition', principal: 'reader' } as unknown as CommentsContext;
const listed = { nextCursor: null, records: ['1', '2'].flatMap((n) => [
  { kind: 'annotation-revision', annotationId: 'a' + n, secondary: [], hash: 'ah' + n,
    visualAnchors: [{ anchor: { kind: 'ui', resource, surfaceKey: 'page', renderVersion: 'edition' } }] },
  { kind: 'thread-structure-revision', threadId: 't' + n, annotationId: 'a' + n, hash: 'th' + n }]) };
const comment = (n: string) => ({ nextCursor: null, records: [{ kind: 'comment-revision', commentId: 'c' + n, threadId: 't' + n,
  parentCommentId: null, body: { text: 'Note' }, hash: 'ch' + n, provenance: { registration: { principal: 'reader', registeredAt: 1 } } }] });

test('a listing reports each successful answer', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = String(input);
    if (path.includes('/by-resource')) return Response.json(listed);
    if (path.includes('/labels')) return Response.json({ code: 'unavailable' }, { status: 503 });
    if (path.includes('/lifecycle')) return Response.json({ records: [], nextCursor: null });
    return Response.json(comment(path.includes('/t1/') ? '1' : '2'));
  });
  let answers = 0;
  const rows = await openReaderComments('page', 'edition', context).list(() => true, () => { answers += 1; });
  assert.equal(rows.length, 2);
  assert.equal(calls.mock.callCount(), 6);
  assert.equal(answers, 5, 'the refused labels are not an answer');
});

test('a failed thread does not discard the answer of a slower thread', async (t) => {
  let listings = 0;
  let leftover!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const path = String(input);
    if (path.includes('/by-resource')) {
      listings += 1;
      return Promise.resolve(Response.json(listed));
    }
    if (path.includes('/t1/')) return Promise.resolve(Response.json({ code: 'unavailable' }, { status: 503 }));
    if (path.includes('/lifecycle') || path.includes('/labels')) return Promise.resolve(Response.json({ records: [], nextCursor: null }));
    return new Promise<Response>((resolve) => { leftover = resolve; });
  });
  let answers = 0;
  let incomplete = false;
  const listing = openReaderComments('page', 'edition', context).list(() => true, () => { answers += 1; }, () => { incomplete = true; });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(answers, 1);
  leftover(Response.json(comment('2')));
  assert.deepEqual((await listing).map(row => row.id), ['c2']);
  assert.equal(listings, 1);
  assert.equal(answers, 4);
  assert.equal(incomplete, true);
});
