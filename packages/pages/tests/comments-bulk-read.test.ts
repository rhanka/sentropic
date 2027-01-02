import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bulkCommentsPage, THREADS_BULK_TAIL, type BulkCommentsPage } from '../server/comments/bulk-read.ts';
import type { CommentsHead } from '../server/comments/assemble.ts';
import type { CommentsContext } from '../shell/svelte/src/reader-comments.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

test('bulk pages preserve successful threads when one thread read fails', async () => {
  const records = ['first', 'second'].map(threadId => ({ kind: 'thread-structure-revision', threadId }) as CommentsHead);
  const listing = { records: [], nextCursor: null };
  const page = await bulkCommentsPage({ records, nextCursor: 'next' }, async threadId => {
    if (threadId === 'first') throw new Error('Synthetic storage failure');
    return { threadId, comments: listing, lifecycle: { closed: true, head: 'archive', nextCursor: null } };
  });
  assert.equal(page.nextCursor, 'next');
  assert.deepEqual(page.threads, [
    { threadId: 'first', comments: null, lifecycle: null },
    { threadId: 'second', comments: listing, lifecycle: { closed: true, head: 'archive', nextCursor: null } },
  ]);
});

test('bulk reads match individual reads for 100 threads and stay on the authorized page',
  { skip: !process.env.DATABASE_URL && 'Run test-pages-db' }, async (t) => {
    const { call, sign } = await startReaderStack(t, 'pages_comments_bulk');
    const owner = await sign('owner');
    const other = await sign('other-account');
    const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
    const ownPage = await publishAndRead(call, owner, testHtml, html);
    const foreignPage = await publishAndRead(call, other, testHtml, html);
    const own = await commentsClient(call, owner, ownPage.artifactId);
    const foreign = await commentsClient(call, other, foreignPage.artifactId);
    await foreign.create('Foreign account comment');
    const first = await own.create('Synthetic comment 0');
    const second = await own.create('Synthetic comment 1');
    for (let n = 2; n < 100; n += 1) await own.create('Synthetic comment ' + n);
    const reply = await own.reply(first, 'Synthetic reply');
    assert.equal((await own.edit(reply, 'Edited synthetic reply')).status, 200);
    const removed = await own.reply(first, 'Temporary reply');
    assert.equal((await own.remove(removed)).status, 200);
    assert.equal((await own.thread(first.threadId, 'archive')).status, 200);

    assert.equal((await ownPage.post('/api/artifacts_set_access', {
      pageId: ownPage.artifactId, email: 'other-account@example.test', role: 'commenter',
    })).status, 204);
    await readPublishedPage(call, other, ownPage.artifactId, { grantConsent: true, expectedHtml: html });
    assert.equal((await own.get(THREADS_BULK_TAIL + '?id=' + foreignPage.artifactId)).status, 400);
    const refused = await commentsClient(call, owner, foreignPage.artifactId);
    assert.equal((await refused.get(THREADS_BULK_TAIL)).status, 404);

    globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined } as unknown as Storage;
    const { fetchCommentsContext, openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
    let requests: string[] = [];
    let cookie = owner;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
      if (typeof path !== 'string' || !path.startsWith('/api/comments/')) return realFetch(path, init);
      requests.push(path);
      const response = await call(path, {
        headers: { ...sameOrigin(site), Cookie: cookie, ...Object.fromEntries(new Headers(init?.headers)) },
      });
      if (response.status === 200 && path.includes(THREADS_BULK_TAIL)) {
        const page = JSON.parse(response.body) as BulkCommentsPage;
        const anchors = new Set([...page.records, ...page.threads.flatMap(thread => thread.annotation ? [thread.annotation] : [])]
          .flatMap(record => record.kind === 'annotation-revision' ? [record.annotationId] : []));
        for (const head of page.records) {
          if (head.kind === 'thread-structure-revision') assert.ok(anchors.has(head.annotationId!), head.threadId);
        }
      }
      return new Response(response.body, { status: response.status });
    });
    const { artifactId } = ownPage;
    const load = async (bulkRead: boolean) => {
      requests = [];
      const context: CommentsContext = await fetchCommentsContext(artifactId, own.context.releaseId);
      assert.equal(context.bulkRead, true);
      let partial = false;
      const started = performance.now();
      const rows = await openReaderComments(artifactId, context.releaseId, { ...context, bulkRead })
        .list(undefined, undefined, () => { partial = true; });
      assert.equal(partial, false);
      t.diagnostic(`${bulkRead ? 'Bulk' : 'Individual'}: ${requests.length} requests, ${Math.round(performance.now() - started)} ms for list()`);
      return rows;
    };
    const individual = await load(false);
    assert.equal(requests.length, 204);
    const bulk = await load(true);
    assert.equal(requests.length, 11);
    assert.equal(bulk.length, 101);
    assert.deepEqual(bulk, individual);
    assert.equal(bulk.find(row => row.id === first.commentId)?.state, 'closed');
    assert.equal(bulk.find(row => row.id === reply.commentId)?.body, 'Edited synthetic reply');
    cookie = other;
    assert.deepEqual((await load(true)).map(row => row.id), bulk.map(row => row.id));

    for (let n = 0; n < 8; n += 1) await own.reply(second, 'Paged reply ' + n);
    cookie = owner;
    const longer = await load(true);
    assert.equal(longer.filter(row => row.threadId === second.threadId).length, 9);
    const continuation = requests.filter(path => path.includes(`/threads/${second.threadId}/comments?`));
    assert.equal(continuation.length, 1);
    assert.match(continuation[0], /[?&]cursor=/);
  });
