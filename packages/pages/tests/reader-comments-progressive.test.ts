import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTRIBUTION, BODY_CODEC, pageResource } from '../server/comments/validate-d12.ts';
import type { ReaderRow } from '../shell/svelte/src/reader-comments.ts';
import { groupReaderThreads, numberReaderComments, readerThreadNumber } from '../shell/svelte/src/reader-thread-numbers.ts';

const ctx = { scope: { tenantId: 'tenant', workspaceId: 'workspace' }, pageId: 'page', releaseId: 'release' };
const resource = pageResource(ctx);
const principal = 'reader';
globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined } as unknown as Storage;
const { openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
const reader = () => openReaderComments(ctx.pageId, ctx.releaseId, {
  ...ctx, resource, principal, bodyCodec: BODY_CODEC, attribution: ATTRIBUTION,
  canComment: true, lifecycle: true, bulkRead: true,
});
const comment = (threadId: string, commentId: string, registeredAt: number, text = commentId) => ({
  kind: 'comment-revision', threadId, commentId, parentCommentId: null, body: { text, codec: BODY_CODEC },
  hash: commentId + ':head', provenance: { attribution: ATTRIBUTION, registration: { principal, registeredAt } },
});
const root = comment('one', 'first', 10);
const reply = comment('one', 'reply', 30);
const other = comment('two', 'other', 20);
const newest = comment('three', 'newest', 40);

const threadNumbers = (rows: ReaderRow[], complete: boolean) => groupReaderThreads(numberReaderComments(rows, complete))
  .map(thread => [readerThreadNumber(thread), thread.comments.map(row => row.id)]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function bulk(threadId: string, records: ReturnType<typeof comment>[], nextCursor: string | null = null) {
  return {
    records: [{ kind: 'thread-structure-revision', threadId, annotationId: threadId, hash: threadId + ':thread',
      provenance: { registration: { registeredAt: ['one', 'two', 'three'].indexOf(threadId) + 1 } } }],
    nextCursor,
    threads: [{
      threadId,
      annotation: { kind: 'annotation-revision', annotationId: threadId, hash: threadId + ':annotation',
        secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource, surfaceKey: 'page', renderVersion: ctx.releaseId } }] },
      comments: { records, nextCursor: null },
      lifecycle: { closed: null, head: null, nextCursor: null },
    }],
  };
}

test('the first bulk page is visible before the continuation and survives its failure', async t => {
  const continuation = deferred<Response>();
  const requested = deferred<void>();
  let retry = false;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path.endsWith('/threads/bulk')) return Response.json(bulk('one', [root], 'next'));
    if (path.endsWith('?cursor=next')) {
      requested.resolve();
      return retry ? Response.json(bulk('two', [other])) : continuation.promise;
    }
    assert.match(path, /\/labels\?/);
    return Response.json({ reader: 'Reader' });
  });
  const client = reader();
  const snapshots: string[][] = [];
  const progress = (rows: ReaderRow[]) => {
    snapshots.push(rows.map(row => row.id));
    assert.ok(threadNumbers(rows, false).every(([number]) => number === undefined));
  };
  let partial = false;
  const listing = client.list(undefined, undefined, () => { partial = true; }, progress);
  await requested.promise;
  assert.deepEqual(snapshots, [['first']]);
  assert.ok(client.prepareReply('one', 'A reply'), 'the displayed thread already has write pins');
  continuation.resolve(Response.json({}, { status: 503 }));
  assert.deepEqual((await listing).map(row => row.id), ['first']);
  assert.equal(partial, true);
  retry = true;
  assert.deepEqual((await client.list(undefined, undefined, undefined, progress)).map(row => row.id), ['first', 'other']);
  assert.deepEqual(snapshots, [['first'], ['first'], ['first', 'other']]);
});

test('an older bulk continuation cannot overwrite pins for a confirmed write', async t => {
  const continuation = deferred<Response>();
  const requested = deferred<void>();
  let head = root;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/revisions')) {
      const { expected, content } = JSON.parse(init.body as string);
      assert.equal(expected.revisionHash, head.hash);
      head = { ...head, body: content.body, hash: head.hash + ':edit' };
      return Response.json(head);
    }
    if (path.endsWith('/threads/bulk')) {
      return Response.json(bulk('one', [head], head === root ? 'next' : null));
    }
    if (path.endsWith('?cursor=next')) {
      requested.resolve();
      return continuation.promise;
    }
    assert.match(path, /\/labels\?/);
    return Response.json({});
  });
  const client = reader();
  const snapshots: string[][] = [];
  const listing = client.list(undefined, undefined, undefined, rows => snapshots.push(rows.map(row => row.body)));
  await requested.promise;
  assert.equal((await client.edit('first', 'Edited'))?.body, 'Edited');
  continuation.resolve(Response.json(bulk('two', [other])));
  await listing;
  assert.deepEqual(snapshots, [['first']]);
  assert.equal((await client.edit('first', 'Edited again'))?.body, 'Edited again');
  assert.deepEqual((await client.list()).map(row => [row.id, row.body]), [['first', 'Edited again']]);
});

test('chronological thread numbers survive out-of-order pages, deletion and reload after a new thread', async t => {
  let deleted = false;
  let created = false;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path.endsWith('/threads/bulk')) return Response.json(created ? bulk('three', [newest], 'two') : bulk('two', [other], 'one'));
    if (path.endsWith('?cursor=two')) return Response.json(bulk('two', [other], 'one'));
    if (path.endsWith('?cursor=one')) return Response.json(bulk('one', deleted ? [reply] : [root, reply]));
    assert.match(path, /\/labels\?/);
    return Response.json({});
  });
  const client = reader();
  const list = async (instance = client) => threadNumbers(await instance.list(), true);
  assert.deepEqual(await list(), [[1, ['first', 'reply']], [2, ['other']]]);
  deleted = true;
  assert.deepEqual(await list(), [[1, ['reply']], [2, ['other']]]);
  created = true;
  assert.deepEqual(await list(reader()), [[1, ['reply']], [2, ['other']], [3, ['newest']]]);
});
