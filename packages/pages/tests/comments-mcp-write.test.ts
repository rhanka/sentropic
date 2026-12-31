import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

test('an agent signed in as the page owner reads all comments, answers, closes and reopens threads',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign, idp } = await startReaderStack(t, 'pages_comment_mcp');
    const owner = await sign('owner', 'Ada Owner');
    const { artifactId, post } = await publishAndRead(call, owner, testHtml, html);
    const other = await publishAndRead(call, owner, testHtml, html);
    const guestCookie = await sign('guest', 'Bob Guest');
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml: html });
    const guest = await commentsClient(call, guestCookie, artifactId);
    const question = await guest.create('a question');

    const agent = async (sub: string, scope = 'pages:artifacts:read pages:artifacts:write') => {
      const token = await idp.accessToken({ sub, aud: site + '/api/v1/mcp/apps/pages', scope, client_id: 'pages-mcp' });
      return async (tool: string, args: object = {}) => {
        const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
            method: 'tools/call', params: { name: `artifacts_comments_${tool}`, arguments: { artifactId, ...args } } }) });
        return response.status === 200 ? JSON.parse(response.body).result : { status: response.status };
      };
    };
    const mine = await agent('owner');
    const code = ({ isError, structuredContent: body }: any) => [isError, body?.code ?? body?.error?.code];
    const { threadId } = question;

    // Answer, under the name of the account, recorded as written by an agent.
    const reply = { threadId, body: 'an answer', idempotencyKey: 'answer-1' };
    const answered = await mine('reply', reply);
    assert.equal(answered.isError, false, JSON.stringify(answered));
    const { commentId } = answered.structuredContent;
    assert.deepEqual(answered.structuredContent, { threadId, threadState: 'open', changed: true, commentId });
    assert.deepEqual((await mine('reply', reply)).structuredContent, { threadId, threadState: 'open', changed: false, commentId }, 'a retry posts once');
    assert.deepEqual(code(await mine('reply', { ...reply, body: 'other words' })), [true, 'conflict']);
    assert.deepEqual((await guest.texts(threadId)).map(({ text }) => text), ['a question', 'an answer']);
    const { items } = (await mine('list')).structuredContent;
    assert.deepEqual(items.map((item: any) => [item.body, item.author, item.isOwner, item.via, item.threadState]),
      [['a question', 'Bob Guest', false, 'pages-browser-session', 'open'], ['an answer', 'Ada Owner', true, 'pages-mcp', 'open']]);

    // Close, then a retry, then an answer refused; reopen lets the reader answer again.
    assert.deepEqual((await mine('close', { threadId })).structuredContent, { threadId, threadState: 'closed', changed: true });
    assert.deepEqual((await mine('close', { threadId })).structuredContent, { threadId, threadState: 'closed', changed: false });
    assert.deepEqual(code(await mine('reply', { ...reply, idempotencyKey: 'answer-2' })), [true, 'thread_closed']);
    assert.equal((await mine('reply', reply)).structuredContent.changed, false);
    assert.ok((await mine('list')).structuredContent.items.every(({ threadState }: any) => threadState === 'closed'));
    assert.deepEqual((await mine('reopen', { threadId })).structuredContent, { threadId, threadState: 'open', changed: true });
    assert.deepEqual((await mine('reopen', { threadId })).structuredContent, { threadId, threadState: 'open', changed: false });
    await guest.reply(question, 'thank you');
    assert.equal((await mine('close', { threadId })).structuredContent.changed, true, 'a second round works');
    assert.equal((await mine('reopen', { threadId })).structuredContent.changed, true);

    // seen end to end: the list gives it, and an edit by the owner refuses the old one.
    const ownerThread = await (await commentsClient(call, owner, artifactId)).create('owner request');
    const waitingNow = async () => (await mine('list', { waiting: true })).structuredContent.items
      .filter((item: any) => item.threadId === ownerThread.threadId);
    const seen0 = (await waitingNow()).at(-1)?.seen;
    assert.equal(typeof seen0, 'string', 'the waiting list gives seen on its last item');
    assert.deepEqual(code(await mine('reply', { threadId: ownerThread.threadId, body: 'on it', idempotencyKey: 'seen-1' })),
      [true, 'comment_changed'], 'no seen while the thread waits');
    assert.equal((await (await commentsClient(call, owner, artifactId)).edit(ownerThread, 'owner request, edited')).status, 200);
    assert.deepEqual(code(await mine('reply', { threadId: ownerThread.threadId, body: 'on it', idempotencyKey: 'seen-2', seen: seen0 })),
      [true, 'comment_changed'], 'an answer after the owner edit is refused, never lost');
    const seen1 = (await waitingNow()).at(-1)?.seen;
    assert.notEqual(seen1, seen0);
    assert.equal((await mine('reply', { threadId: ownerThread.threadId, body: 'on it', idempotencyKey: 'seen-3', seen: seen1 })).isError, false);
    assert.deepEqual(code(await mine('close', { threadId: ownerThread.threadId, seen: seen1 })),
      [true, 'comment_changed'], 'nothing waits any more, so the seen is refused');
    assert.equal((await mine('reply', { threadId: ownerThread.threadId, body: 'a free message', idempotencyKey: 'seen-5' })).isError, false,
      'a free message without seen is written');

    // The owner approves the agent answer on the page: same words, then new words.
    // The approval binds the revision on screen; a retry replays it, a stale one is 409.
    const inPage0 = await commentsClient(call, owner, artifactId);
    const listed = async () => (await mine('list')).structuredContent.items.find((item: any) => item.commentId === commentId);
    const head0 = JSON.parse((await inPage0.get(`/${commentId}`)).body);
    const approved = await inPage0.edit({ ...question, commentId }, 'an answer', head0.hash, 'approve-1');
    assert.equal(approved.status, 200, approved.body);
    const approvedItem = await listed();
    assert.deepEqual([approvedItem.origin, approvedItem.approval, approvedItem.via, approvedItem.revision],
      ['ai_approved', { by: 'Ada Owner', at: approvedItem.editedAt, sameText: true }, 'pages-mcp', JSON.parse(approved.body).hash]);
    const retry = await inPage0.edit({ ...question, commentId }, 'an answer', head0.hash, 'approve-1');
    assert.equal(retry.status, 200, retry.body);
    assert.equal(JSON.parse(retry.body).hash, JSON.parse(approved.body).hash, 'a retry adds no revision');
    assert.deepEqual([(await listed()).revision, (await listed()).editedAt], [approvedItem.revision, approvedItem.editedAt]);
    const stale = await inPage0.edit({ ...question, commentId }, 'an answer', head0.hash, 'approve-stale');
    assert.deepEqual([stale.status, JSON.parse(stale.body).code], [409, 'conflict'], 'an old revision approves nothing');
    const missing = await inPage0.edit({ ...question, commentId }, 'an answer', randomUUID(), 'approve-missing');
    assert.deepEqual([missing.status, JSON.parse(missing.body).code], [409, 'conflict'], 'an unknown revision approves nothing');
    const hidden = await inPage0.edit({ ...question, commentId }, 'bad\u202Etext', approvedItem.revision, 'approve-hidden');
    assert.equal(hidden.status, 400);
    assert.equal(JSON.parse(hidden.body).code, 'hidden_characters');
    const better = await inPage0.edit({ ...question, commentId }, 'a better answer', approvedItem.revision, 'approve-2');
    assert.equal(better.status, 200, better.body);
    const betterItem = await listed();
    assert.deepEqual([betterItem.origin, betterItem.approval, betterItem.revision],
      ['ai_approved', { by: 'Ada Owner', at: betterItem.editedAt, sameText: false }, JSON.parse(better.body).hash]);
    const retry2 = await inPage0.edit({ ...question, commentId }, 'a better answer', approvedItem.revision, 'approve-2');
    assert.equal(retry2.status, 200, retry2.body);
    assert.equal(JSON.parse(retry2.body).hash, JSON.parse(better.body).hash, 'a retry of the new words replays the approval');
    const forged = await inPage0.post(`/${commentId}/revisions`, inPage0.wrap(
      { ...inPage0.contentOf({ ...question, commentId }, 'a better answer'),
        provenance: { attribution: { variant: 'ai', assertionClass: 'human-approved', evidence: 'site-session-same-text' } } },
      { kind: 'revision', revisionHash: betterItem.revision }, 'approve-forge'));
    assert.equal(forged.status, 400, forged.body);
    // A bearer token alone never approves: the site route reads only the session cookie.
    const bearerToken = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:write', client_id: 'pages-mcp' });
    const bearer = await call(`/api/comments/${artifactId}/${commentId}/revisions`, { method: 'POST',
      headers: { ...sameOrigin(site), Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(inPage0.wrap(inPage0.contentOf({ ...question, commentId }, 'an answer'), { kind: 'revision', revisionHash: head0.hash }, 'approve-bearer')) });
    assert.equal(bearer.status, 401, bearer.body);

    // Nobody but the owner, and only on the page of the thread.
    const commenter = await agent('guest');
    const calls = [['reply', { ...reply, idempotencyKey: 'x' }], ['close', { threadId }], ['reopen', { threadId }]] as const;
    for (const [tool, args] of calls) {
      assert.deepEqual(code(await commenter(tool, args)), [true, 'not_found']);
      assert.deepEqual(code(await mine(tool, { ...args, artifactId: other.artifactId })), [true, 'not_found']);
      assert.deepEqual(code(await mine(tool, { ...args, threadId: randomUUID() })), [true, 'not_found']);
      assert.deepEqual(await (await agent('owner', 'pages:artifacts:read'))(tool, args), { status: 403 });
    }
    assert.equal((await guest.texts(threadId)).length, 3);

    // In the page, the owner still owns the answer the agent wrote: edit, then delete.
    const inPage = await commentsClient(call, owner, artifactId);
    const [, stored] = await inPage.texts(threadId);
    assert.equal(stored.id, commentId);
    const head = JSON.parse((await inPage.get(`/${commentId}`)).body);
    assert.equal((await inPage.edit({ ...question, commentId }, 'a better answer', head.hash)).status, 200);
    assert.deepEqual([(await listed()).origin, (await listed()).approval?.sameText], ['ai_approved', false]);
    assert.equal((await inPage.remove({ commentId })).status, 200);
    assert.deepEqual(code(await mine('reply', reply)), [true, 'conflict'], 'a deleted answer is not posted again');

    // More comments than one call returns.
    for (let n = 0; n < 5; n += 1) await guest.reply(question, `more ${n}`);
    const seen = new Set<string>();
    let since: string | undefined;
    for (let calls = 1; ; calls += 1) {
      const { items: page, nextCursor, hasMore } = (await mine('list', { limit: 3, ...(since && { since }) })).structuredContent;
      for (const item of page) seen.add(item.commentId);
      if (!hasMore) { assert.equal(calls, 4); break; }
      since = nextCursor;
    }
    assert.equal(seen.size, 10, 'seven here, three in the thread of the owner');
    // Both CRLF and lone CR become LF without changing the approved words.
    assert.deepEqual(code(await mine('reply', { threadId, body: 'bad\u202Etext', idempotencyKey: 'hidden-1' })), [true, 'hidden_characters']);
    const crlf = await mine('reply', { threadId, body: 'line 1\r\nline 2\rline 3', idempotencyKey: 'crlf-1' });
    assert.equal(crlf.isError, false, JSON.stringify(crlf));
    const crlfId = crlf.structuredContent.commentId;
    const crlfHead = JSON.parse((await inPage0.get(`/${crlfId}`)).body);
    assert.equal((await inPage0.edit({ ...question, commentId: crlfId }, 'line 1\nline 2\nline 3', crlfHead.hash, 'approve-crlf')).status, 200);
    const crlfItem = (await mine('list')).structuredContent.items.find((item: any) => item.commentId === crlfId);
    assert.deepEqual([crlfItem.origin, crlfItem.approval?.sameText], ['ai_approved', true]);
  });

test('an owner write racing an AI closing or answer is seen or comes after, never lost in between',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign, idp } = await startReaderStack(t, 'pages_comment_race');
    const owner = await sign('owner', 'Ada Owner');
    const { artifactId } = await publishAndRead(call, owner, testHtml, html);
    const ownerClient = await commentsClient(call, owner, artifactId);
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages',
      scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
    const agent = async (tool: string, args: object = {}) => {
      const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: `artifacts_comments_${tool}`, arguments: { artifactId, ...args } } }) });
      return response.status === 200 ? JSON.parse(response.body).result : { status: response.status };
    };
    const waitingSeen = async (threadId: string) =>
      (await agent('list', { waiting: true })).structuredContent.items
        .filter((item: any) => item.threadId === threadId).at(-1)?.seen as string | undefined;

    // A new owner comment racing the AI closing of its thread: exactly one lands.
    // Both landing would leave the new comment unannounced in the closed thread.
    const first = await ownerClient.create('owner request one');
    const seen1 = await waitingSeen(first.threadId);
    assert.equal(typeof seen1, 'string', 'the waiting list gives the seen');
    const extra = { threadId: first.threadId, commentId: randomUUID(), pins: first.pins };
    const [closed, extraResponse] = await Promise.all([
      agent('close', { threadId: first.threadId, seen: seen1 }),
      ownerClient.post('/', ownerClient.wrap(ownerClient.contentOf(extra, 'also change the title'))),
    ]);
    assert.equal(closed.isError === false, extraResponse.status !== 200,
      'the closing or the new comment lands, never both');
    if (extraResponse.status === 200)
      assert.equal(typeof await waitingSeen(first.threadId), 'string', 'the thread stays open and waits');
    else
      assert.ok(!(await ownerClient.texts(first.threadId)).some((r) => r.text === 'also change the title'),
        'the refused comment is not in the closed thread');

    // An owner edit racing the AI answer: the answer sees the edit or lands before it.
    const second = await ownerClient.create('owner request two');
    const seen2 = await waitingSeen(second.threadId);
    assert.equal(typeof seen2, 'string');
    const [answered, edited] = await Promise.all([
      agent('reply', { threadId: second.threadId, body: 'on it', idempotencyKey: 'race-answer', seen: seen2 }),
      ownerClient.edit(second, 'owner request two, edited'),
    ]);
    if (edited.status === 200 && answered.isError === false) {
      const seenNow = await waitingSeen(second.threadId);
      assert.ok(seenNow && seenNow !== seen2, 'the edit after the answer waits again under a new seen');
    } else if (edited.status === 200) {
      assert.equal(answered.structuredContent.code, 'comment_changed', 'the answer after the edit is refused');
    }
  });
