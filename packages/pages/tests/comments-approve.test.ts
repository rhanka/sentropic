import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site } from './fixtures/v0/server-http.ts';

test('only the account holder approves and a conflict displays the current unapproved text',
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
    await reply('Doors open at nine.', 'doors');
    const staleId = await reply('Lunch is at noon.', 'lunch');
    const visit = async (session: string) => {
      const page = await openPagesBrowser(t, port, session);
      await page.goto(`${site}/p/${artifactId}`);
      await page.locator('button.st-review-pin').click();
      await page.getByText('Doors open at nine.', { exact: true }).waitFor();
      return page;
    };
    const other = await visit(guest);
    const approveName = /^Approve the comment of /;
    assert.equal(await other.getByRole('button', { name: approveName }).count(), 0);

    const page = await visit(owner);
    const doors = page.locator('.message').filter({ hasText: 'Doors open at nine.' });
    const approve = doors.getByRole('button', { name: approveName });
    await approve.focus();
    await page.keyboard.press('Enter');
    await doors.getByText(/Written by an AI, approved by you on/).waitFor();
    await doors.getByRole('button', { name: 'Edit comment' }).and(page.locator(':focus')).waitFor();
    assert.equal(await doors.getByText('edited', { exact: true }).count(), 0);
    assert.equal(await approve.count(), 0);
    assert.equal(await page.getByRole('status').filter({ hasText: 'Text approved.' }).count(), 1);

    // Supply the new AI head at the listing boundary. The server branch has
    // MCP replies, while the MCP edit tool is delivered in a later lot.
    const stale = page.locator(`[data-comment-id="${staleId}"]`);
    const pending = stale.getByRole('button', { name: approveName });
    let writes = 0;
    await page.route(`**/api/comments/${artifactId}/${staleId}/revisions`, async route => {
      writes++;
      assert.equal(route.request().postDataJSON().content.body.text, 'Lunch is at noon.');
      await route.fulfill({ status: 409, json: { code: 'conflict' } });
    });
    const siteClient = await commentsClient(call, owner, artifactId);
    await page.route(`**/api/comments/${artifactId}/threads/${threadId}/comments?*`, async route => {
      const response = await siteClient.get(`/threads/${threadId}/comments?limit=100`);
      assert.equal(response.status, 200, response.body);
      const listing = JSON.parse(response.body);
      const head = listing.records.find((record: { commentId: string }) => record.commentId === staleId);
      head.hash = 'replacement-head';
      head.body.text = 'Lunch is at one.';
      await route.fulfill({ json: listing });
    });
    await pending.focus();
    await page.keyboard.press('Enter');
    await stale.getByRole('alert').getByText('This text changed in the meantime. Read it again, then approve it.').waitFor();
    await stale.getByText('Lunch is at one.', { exact: true }).and(page.locator(':focus')).waitFor();
    assert.equal(await stale.getByText('Written by an AI, not approved yet').count(), 1);
    assert.equal(await pending.count(), 1);
    assert.equal(writes, 1);
  });
