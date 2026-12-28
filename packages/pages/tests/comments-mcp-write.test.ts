import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const html = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');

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
    assert.equal((await inPage.remove({ commentId })).status, 200);
    assert.deepEqual(code(await mine('reply', reply)), [true, 'conflict'], 'a deleted answer is not posted again');

    // More comments than one call returns.
    for (let n = 0; n < 5; n += 1) await guest.reply(question, `more ${n}`);
    const seen = new Set<string>();
    let since: string | undefined;
    for (let calls = 1; ; calls += 1) {
      const { items: page, nextCursor, hasMore } = (await mine('list', { limit: 3, ...(since && { since }) })).structuredContent;
      for (const item of page) seen.add(item.commentId);
      if (!hasMore) { assert.equal(calls, 3); break; }
      since = nextCursor;
    }
    assert.equal(seen.size, 7);
  });
