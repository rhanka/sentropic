import assert from 'node:assert/strict';
import { test } from 'node:test';
import { THREADS_BULK_TAIL } from '../server/comments/bulk-read.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site } from './fixtures/v0/server-http.ts';

function holdResponse() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

test('approval preserves drafts and reports success, failure and changed text for an open thread',
  { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 }, async t => {
    const { call, sign, idp, port } = await startReaderStack(t, 'pages_comments_approve');
    const owner = await sign('owner', 'Maya Wilson');
    const guest = await sign('guest', 'Jon Bell');
    const html = '<!doctype html><title>Workshop</title><h1 data-anchor-id="heading">Workshop</h1>';
    const served = html.replace('<!doctype html>',
      '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
    const { artifactId, post } = await publishAndRead(call, owner, html, served);
    assert.equal((await post('/api/artifacts_set_access', {
      pageId: artifactId, email: 'guest@example.test', role: 'commenter',
    })).status, 204);
    await readPublishedPage(call, guest, artifactId, { grantConsent: true, expectedHtml: served });
    const guestClient = await commentsClient(call, guest, artifactId);
    const { threadId } = await guestClient.create('When does the workshop begin?');
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages',
      scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
    const reply = async (body: string, key: string) => {
      const result = await call('/api/v1/mcp/apps/pages', { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'artifacts_comments_reply', arguments: { artifactId, threadId, body, idempotencyKey: key },
        } }),
      });
      const { isError, structuredContent } = JSON.parse(result.body).result;
      assert.equal(isError, false, result.body);
      return structuredContent.commentId as string;
    };
    const doorsId = await reply('Doors open at nine.', 'doors');
    const staleId = await reply('Lunch is at noon.', 'lunch');
    const visit = async (session: string) => {
      const page = await openPagesBrowser(t, port, session);
      await page.goto(`${site}/p/${artifactId}`);
      await page.getByRole('button', { name: /Comments/ }).click();
      await page.locator('button.summary').filter({ hasText: 'When does the workshop begin?' }).click();
      await page.getByText('Doors open at nine.', { exact: true }).waitFor();
      return page;
    };
    const other = await visit(guest);
    const approveName = /^Confirm the comment of /;
    assert.equal(await other.getByRole('button', { name: approveName }).count(), 0);

    await guestClient.create('Where is the workshop?');
    const page = await visit(owner);
    const draft = page.getByLabel('Reply to thread');
    await page.getByRole('button', { name: 'All threads' }).click();
    await page.locator('button.summary').filter({ hasText: 'Where is the workshop?' }).click();
    await draft.fill('Keep the other reply too.');
    await page.getByRole('button', { name: 'All threads' }).click();
    await page.locator('button.summary').filter({ hasText: 'When does the workshop begin?' }).click();
    await draft.fill('Keep my reply\nand its line break.');
    const doors = page.locator(`[data-comment-id="${doorsId}"]`);
    const doorsByline = async () => doors.locator('.byline strong').innerText();
    assert.match(await doorsByline(), /agent/, 'the agent signs its own message, not the person');
    assert.notEqual(await doorsByline(), 'You');
    const approve = doors.getByRole('button', { name: approveName });
    assert.equal((await approve.boundingBox())?.height, 36);
    const doorsRevision = `**/api/comments/${artifactId}/${doorsId}/revisions`;
    const failure = holdResponse();
    let attempts = 0;
    await page.route(doorsRevision, async route => {
      attempts++;
      await failure.held;
      await route.fulfill({ status: 500, json: { code: 'internal_error' } });
    });
    try {
      await approve.dblclick();
      await approve.and(page.locator('[aria-busy=true]')).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Close comments panel', exact: true }).isDisabled(), true);
      await page.keyboard.press('Escape');
      assert.equal(await approve.count(), 1);
    } finally {
      failure.release();
    }
    await doors.getByRole('alert').getByText('This text could not be approved. Try again.').waitFor();
    assert.equal(await approve.and(page.locator(':focus')).count(), 1);
    assert.equal(attempts, 1, 'a double click sends one approval');
    await page.unroute(doorsRevision);

    const listingUrl = `**/api/comments/${artifactId}${THREADS_BULK_TAIL}`;
    let failedListings = 0;
    await page.route(listingUrl, route => {
      failedListings++;
      return route.fulfill({ status: 500, json: { code: 'internal_error' } });
    });
    await approve.focus();
    await page.keyboard.press('Enter');
    await doors.getByTitle(/Written by an AI, approved by you on/).waitFor();
    assert.match(await doorsByline(), /agent/, 'an approved agent message still signs the agent');
    assert.notEqual(await doorsByline(), 'You');
    await doors.getByRole('button', { name: 'Edit comment' }).and(page.locator(':focus')).waitFor();
    assert.equal(await doors.getByText('edited', { exact: true }).count(), 0);
    assert.equal(await approve.count(), 0);
    assert.equal(await page.getByRole('status').filter({ hasText: 'Text approved.' }).count(), 1);
    assert.ok(failedListings > 0, 'approval succeeds even when the bulk refresh fails');
    await page.unroute(listingUrl);
    const kept = page.getByRole('status').getByText('Your draft is kept', { exact: true });
    await kept.waitFor();
    const returnToDraft = page.getByRole('button', { name: 'Return to draft' });
    assert.equal((await returnToDraft.boundingBox())?.height, 30);
    await returnToDraft.click();
    await draft.and(page.locator(':focus')).waitFor();
    assert.equal(await draft.inputValue(), 'Keep my reply\nand its line break.');
    await returnToDraft.click();
    await draft.and(page.locator(':focus')).waitFor();
    assert.equal(await draft.inputValue(), 'Keep the other reply too.');
    await kept.waitFor({ state: 'hidden' });
    await draft.fill('');
    await page.getByRole('button', { name: 'All threads' }).click();
    await page.locator('button.summary').filter({ hasText: 'When does the workshop begin?' }).click();
    await draft.fill('Reply to the new message');
    const arrived = await reply('Bring a notebook.', 'notebook');
    // A regular list refresh, independent of the approval action, sees the arrival.
    await doors.getByRole('button', { name: 'Edit comment' }).click();
    await doors.getByRole('textbox', { name: 'Edit comment' }).fill('Doors open at half past nine.');
    await doors.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByTitle(/Written by an AI, edited and approved by you on/).waitFor();
    await page.locator(`[data-comment-id="${arrived}"]`).getByTitle('Written by an AI, not approved yet').waitFor();
    await kept.waitFor();
    await returnToDraft.click();
    await draft.and(page.locator(':focus')).waitFor();
    assert.equal(await draft.inputValue(), 'Reply to the new message');
    await kept.waitFor({ state: 'hidden' });
    await draft.fill('Reply to the new text');

    // Supply the new AI head at the listing boundary. The server branch has
    // MCP replies, while the MCP edit tool is delivered in a later lot.
    const stale = page.locator(`[data-comment-id="${staleId}"]`);
    const pending = stale.getByRole('button', { name: approveName });
    let writes = 0;
    const unknown = await reply('An unattributed message.', 'unknown');
    await page.route(`**/api/comments/${artifactId}/${staleId}/revisions`, async route => {
      writes++;
      assert.equal(route.request().postDataJSON().content.body.text, 'Lunch is at noon.');
      await route.fulfill({ status: 409, json: { code: 'conflict' } });
    });
    const siteClient = await commentsClient(call, owner, artifactId);
    const pendingListing = holdResponse();
    await page.route(listingUrl, async route => {
      await pendingListing.held;
      const response = await siteClient.get(THREADS_BULK_TAIL);
      assert.equal(response.status, 200, response.body);
      const listing = JSON.parse(response.body);
      const thread = listing.threads.find((candidate: { threadId: string }) => candidate.threadId === threadId);
      assert.ok(thread?.comments, 'the bulk page contains the open thread');
      const head = thread.comments.records.find((record: { commentId: string }) => record.commentId === staleId);
      assert.ok(head);
      head.hash = 'replacement-head';
      head.body.text = 'Lunch is at one.';
      const unattributed = thread.comments.records.find((record: { commentId: string }) => record.commentId === unknown);
      assert.ok(unattributed);
      delete unattributed.provenance.attribution;
      await route.fulfill({ json: listing });
    });
    try {
      await pending.focus();
      await Promise.all([page.waitForRequest(listingUrl), page.keyboard.press('Enter')]);
      assert.equal(await stale.getByText('Lunch is at noon.', { exact: true }).count(), 1);
      assert.equal(await draft.inputValue(), 'Reply to the new text');
    } finally {
      pendingListing.release();
    }
    await stale.getByRole('alert').getByText('This text changed in the meantime. Read it again, then approve it.').waitFor();
    await stale.getByText('Lunch is at one.', { exact: true }).and(page.locator(':focus')).waitFor();
    assert.equal(await stale.getByTitle('Written by an AI, not approved yet').count(), 1);
    assert.equal(await pending.count(), 1);
    assert.equal(writes, 1);
    const unattributed = page.locator(`[data-comment-id="${unknown}"]`);
    await unattributed.getByText('Unknown origin', { exact: true }).waitFor();
    assert.equal(await unattributed.getByRole('button', { name: approveName }).count(), 0);
    await kept.waitFor();
    await returnToDraft.click();
    await draft.and(page.locator(':focus')).waitFor();
    assert.equal(await draft.inputValue(), 'Reply to the new text');

    await page.unroute(listingUrl);
    await page.unroute(`**/api/comments/${artifactId}/${staleId}/revisions`);
    assert.equal((await guestClient.thread(threadId, 'archive')).status, 200);
    let listings = 0;
    await page.route(listingUrl, async route => { listings++; await route.continue(); });
    await pending.click();
    await page.getByRole('button', { name: 'Reopen', exact: true }).waitFor();
    await page.getByText('Resolved thread', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: approveName }).count(), 0);
    assert.equal(listings, 1);
    assert.equal(writes, 1);
  });
