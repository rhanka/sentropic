import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { userKeyFor } from '../server/adapters/s3.ts';
import { THREADS_BULK_TAIL } from '../server/comments/bulk-read.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const expectedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
const answer = ({ status, body }: { status: number; body: string }) => [status, status === 200 ? 'ok' : JSON.parse(body).code];

test('confirmed writes stay in the reader and a write elsewhere refreshes it',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 90_000 }, async (t) => {
    const { call, sign, port } = await startReaderStack(t, 'pages_comment_inplace');
    const owner = await sign('owner');
    const html = '<!doctype html><h1 data-anchor-id="heading">Published page</h1>';
    const { artifactId } = await publishAndRead(call, owner, html,
      html.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>'));
    const elsewhere = await commentsClient(call, owner, artifactId);
    const page = await openPagesBrowser(t, port, owner, { width: 1440, height: 900 }, 'fr');
    await page.clock.install();
    const isContext = (response: import('playwright-core').Response) => response.url().endsWith('/context');
    const listings: string[] = [];
    page.on('request', (request) => {
      const tail = new URL(request.url()).pathname.match(/\/threads\/(?:bulk|by-resource)$/)?.[0];
      if (tail) listings.push(tail);
    });
    await page.goto(`${site}/p/${artifactId}`);
    const firstPoll = page.waitForResponse(isContext);
    await page.getByRole('button', { name: 'Commentaires, 0 fil ouvert' }).click();
    const initial = (await (await firstPoll).json()).writes;
    assert.equal(typeof initial, 'string');
    assert.deepEqual(listings, [THREADS_BULK_TAIL]);
    await page.frameLocator('.published-page').getByRole('heading').click();
    await page.locator('.review-draft textarea').fill('First text');
    await page.getByRole('button', { name: 'Publier', exact: true }).click();
    const summary = (text: string) => page.locator('button.summary').filter({ hasText: text });
    await summary('First text').click();
    await page.locator('.reply textarea').fill('A reply');
    await page.getByRole('button', { name: 'Répondre', exact: true }).click();
    await page.getByText('A reply', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Modifier le commentaire' }).first().click();
    await page.getByRole('textbox', { name: 'Modifier le commentaire' }).fill('Edited text');
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    const item = page.locator('[data-comment-id]').filter({ hasText: 'Edited text' });
    await item.getByText('Edited text', { exact: true }).waitFor();
    await item.getByRole('button', { name: 'Supprimer le commentaire' }).click();
    await page.getByRole('dialog', { name: 'Supprimer ce message ?' }).getByRole('button', { name: 'Valider' }).click();
    await item.waitFor({ state: 'detached' });
    const closeReceipt = page.waitForResponse((response) => response.request().method() === 'POST' &&
      /\/threads\/[^/]+\/lifecycle$/.test(response.url()));
    await page.getByRole('button', { name: 'Résoudre', exact: true }).click();
    const closed = await closeReceipt;
    assert.equal(closed.status(), 200, await closed.text());
    await page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', exact: true }).waitFor();
    const poll = async () => {
      const reply = page.waitForResponse(isContext);
      await page.clock.fastForward(15_000);
      return (await (await reply).json()).writes;
    };
    assert.equal(await poll(), initial, 'the reader’s own writes leave the poll mark unchanged');
    assert.deepEqual(listings, [THREADS_BULK_TAIL]);
    await elsewhere.create('External text');
    assert.notEqual(await poll(), initial);
    await page.getByRole('button', { name: 'Commentaires, 1 fil ouvert', exact: true }).waitFor();
    assert.deepEqual(listings, [THREADS_BULK_TAIL, THREADS_BULK_TAIL]);
  });

test('a person edits and deletes their own comments: rights are checked on the server',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign, idp, db } = await startReaderStack(t, 'pages_comment_edit');
    const owner = await sign('owner');
    const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, expectedHtml);
    const share = async (sub: string, role: string) => {
      const cookie = await sign(sub);
      assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: `${sub}@example.test`, role })).status, 204);
      await readPublishedPage(call, cookie, artifactId, { grantConsent: true, expectedHtml });
      return cookie;
    };
    const authorCookie = await share('author', 'commenter');
    const author = await commentsClient(call, authorCookie, artifactId);
    const other = await commentsClient(call, await share('other', 'commenter'), artifactId);
    const viewer = await commentsClient(call, await share('viewer', 'viewer'), artifactId);
    const admin = await commentsClient(call, await share('admin', 'viewer'), artifactId);
    const pageOwner = await commentsClient(call, owner, artifactId);
    const outsiderCookie = await sign('outsider');
    assert.deepEqual([author, other, viewer, admin, pageOwner].map(({ context }) => [context.canComment, context.canModerate]),
      [[true, false], [true, false], [false, false], [false, true], [true, false]]);

    const first = await author.create('first text');
    const reply = await pageOwner.reply(first, 'an answer');
    const authorId = userKeyFor(idp.issuer, 'author');

    // Edit: a new revision; the author and the first date stay, the edit date is added.
    const edited = await author.edit(first, 'second text');
    assert.equal(edited.status, 200, edited.body);
    const [seen, seenReply] = await viewer.texts(first.threadId);
    assert.deepEqual([seen.id, seen.text, seen.author], [first.commentId, 'second text', authorId]);
    assert.ok(seen.editedAt >= seen.createdAt);
    assert.deepEqual([seenReply.id, seenReply.editedAt], [reply.commentId, null]);

    // Another tab still holds the first revision: refused, the newer text stays.
    assert.deepEqual(answer(await author.edit(first, 'from a stale tab')), [409, 'conflict']);
    const current = { ...first, hash: JSON.parse(edited.body).hash as string };

    // Nobody else edits or deletes it: not another commenter, not the page owner, not a reader.
    for (const [who, expected] of [[other, [403, 'not_author']], [pageOwner, [403, 'not_author']], [viewer, [403, 'denied']]] as const) {
      assert.deepEqual(answer(await who.edit(current, 'not mine')), expected);
      assert.deepEqual(answer(await who.remove(current)), expected);
    }
    // An administrator deletes but never edits.
    assert.deepEqual(answer(await admin.edit(current, 'not mine')), [403, 'denied']);
    // A person without access, and nobody at all.
    const paths = [`/${first.commentId}/revisions`, `/${first.commentId}/lifecycle`];
    const outsider = await commentsClient(call, outsiderCookie, artifactId);
    const anonymous = await commentsClient(call, '', artifactId);
    for (const path of paths) {
      assert.equal((await outsider.post(path, {})).status, 404);
      assert.equal((await anonymous.post(path, {})).status, 401);
    }
    // The earlier texts of an edited comment stay with its author.
    assert.equal((await author.get(`/${first.commentId}/revisions`)).status, 200);
    for (const who of [pageOwner, viewer]) assert.deepEqual(answer(await who.get(`/${first.commentId}/revisions`)), [403, 'not_author']);

    // Only these two commands, only well formed.
    const revision = { kind: 'revision', revisionHash: current.hash };
    for (const body of [
      author.wrap(author.contentOf(current, 'x')),
      author.wrap(author.contentOf({ ...current, commentId: reply.commentId }, 'x'), revision),
      author.wrap(author.contentOf({ ...current, threadId: randomUUID() }, 'x'), revision),
      author.wrap(author.contentOf(current, ''), revision),
      author.wrap(author.contentOf(current, 'é'.repeat(4097)), revision),
      author.wrap({ ...author.contentOf(current, 'x'), provenance: { attribution: { variant: 'unknown', classification: 'x' } } }, revision),
      { ...author.wrap(author.contentOf(current, 'x'), revision), extra: 1 },
    ]) assert.equal((await author.post(paths[0], body)).status, 400, JSON.stringify(body));
    for (const changes of [{ action: 'archive', archiveKind: 'shared' }, { action: 'purge-intent' }, { objectKind: 'thread' },
      { objectId: reply.commentId }, { reason: 'x' }, { expected: revision }, { decisionRef: 'x' }, { idempotencyKey: '' }]) {
      assert.equal((await author.remove(current, changes)).status, 400, JSON.stringify(changes));
    }
    assert.equal((await author.post(`/${randomUUID()}/lifecycle`, {})).status, 400);

    // The same comment through the address of another page is refused.
    const second = await publishAndRead(call, owner, testHtml, expectedHtml);
    const elsewhere = await commentsClient(call, owner, second.artifactId);
    assert.deepEqual(answer(await elsewhere.edit(reply, 'x')), [403, 'denied']);
    assert.deepEqual(answer(await elsewhere.remove(reply)), [403, 'denied']);

    // A closed thread is frozen for its authors until it is opened again.
    const closed = await pageOwner.thread(first.threadId, 'archive');
    assert.equal(closed.status, 200, closed.body);
    assert.deepEqual(answer(await author.edit(current, 'x')), [409, 'thread_closed']);
    assert.deepEqual(answer(await author.remove(current)), [409, 'thread_closed']);
    assert.equal((await pageOwner.thread(first.threadId, 'restore', JSON.parse(closed.body).hash)).status, 200);

    // A new version is published while the author still has the previous one open.
    const published = await post('/api/artifacts_publish', { artifactId, idempotencyKey: randomUUID(), expectedCurrentReleaseId: releaseId,
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Two</title>' }] });
    assert.equal(published.status, 201, published.body);
    const stalePage = await commentsClient(call, authorCookie, artifactId, releaseId);
    const late = await stalePage.edit(current, 'third text');
    assert.equal(late.status, 200, late.body);

    // Deleting the first comment of a thread keeps its replies, in place and readable.
    const removed = await author.remove(current);
    assert.equal(removed.status, 200, removed.body);
    assert.deepEqual((await viewer.texts(first.threadId)).map(({ id, text }) => [id, text]), [[reply.commentId, 'an answer']]);
    assert.deepEqual([
      await author.get(`/${first.commentId}`), await author.get(`/${first.commentId}/revisions`),
      await author.edit({ ...current, hash: JSON.parse(late.body).hash }, 'back'), await author.remove(current),
    ].map(answer), Array(4).fill([403, 'denied']));
    const more = await other.reply(first, 'the thread still takes answers');
    assert.equal((await viewer.texts(first.threadId)).length, 2);

    // An administrator deletes the comment of somebody else.
    assert.deepEqual(answer(await admin.remove(more)), [200, 'ok']);

    // A person who lost the right to comment, then the access.
    const last = await stalePage.create('to keep');
    const { rows: [{ grant_id: grantId }] } = await db.query(
      'SELECT grant_id FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2', [artifactId, authorId]);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, grantId, role: 'viewer' })).status, 204);
    assert.deepEqual(answer(await author.edit(last, 'x')), [403, 'denied']);
    assert.deepEqual(answer(await author.remove(last)), [403, 'denied']);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, revoke: grantId })).status, 204);
    assert.equal((await author.edit(last, 'x')).status, 404);
    assert.equal((await author.remove(last)).status, 404);
    assert.deepEqual((await viewer.texts(last.threadId)).map(({ text }) => text), ['to keep']);
  });

test('the page offers edit and delete on one\'s own comments only, in French',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, sign, port } = await startReaderStack(t, 'pages_comment_edit_ui');
    const owner = await sign('owner');
    const html = '<!doctype html><title>Edit</title><h1 data-anchor-id="heading">Published page</h1>';
    const { artifactId, post } = await publishAndRead(call, owner, html, html.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>'));
    const guestCookie = await sign('guest');
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'guest@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true,
      expectedHtml: html.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>') });
    const mine = await commentsClient(call, owner, artifactId);
    const guest = await commentsClient(call, guestCookie, artifactId);
    const first = await mine.create('Texte de départ');
    await guest.reply(first, 'Réponse de la personne invitée');

    const page = await openPagesBrowser(t, port, owner, { width: 1440, height: 900 }, 'fr');
    await page.goto(`${site}/p/${artifactId}`);
    await page.locator('button.st-review-pin').first().click({ timeout: 30_000 });
    const item = (text: string) => page.locator('[data-comment-id]').filter({ hasText: text });
    await item('Texte de départ').waitFor({ timeout: 15_000 });
    // Own comment: both controls. Somebody else's: none, even for the owner of the page.
    const edit = page.getByRole('button', { name: 'Modifier le commentaire' });
    const remove = page.getByRole('button', { name: 'Supprimer le commentaire' });
    assert.deepEqual([await edit.count(), await remove.count()], [1, 1]);
    assert.equal(await item('Réponse de la personne invitée').getByRole('button').count(), 0);

    // The comment changed in another tab: the save is refused, the draft stays, the second save passes.
    await edit.click();
    const box = page.getByRole('textbox', { name: 'Modifier le commentaire' });
    assert.equal(await box.inputValue(), 'Texte de départ');
    assert.equal((await mine.edit(first, 'Texte d’un autre onglet')).status, 200);
    await box.fill('Texte corrigé');
    const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
    await save.click();
    await page.getByText('Ce commentaire a changé entre-temps.', { exact: false }).waitFor({ timeout: 15_000 });
    assert.equal(await page.getByText('Ce commentaire a changé entre-temps.', { exact: false }).count(), 1);
    assert.equal(await box.inputValue(), 'Texte corrigé');
    await save.click();
    await item('Texte corrigé').getByText('modifié', { exact: true }).waitFor({ timeout: 15_000 });
    assert.match(await item('Texte corrigé').getByText('modifié', { exact: true }).getAttribute('title') ?? '', /^Modifié le \S/);
    assert.equal(await item('Réponse de la personne invitée').getByText('modifié').count(), 0);
    // Cancel leaves the text alone.
    await edit.click();
    await box.fill('abandonné');
    await page.getByRole('button', { name: 'Annuler', exact: true }).click();
    await item('Texte corrigé').waitFor();

    // A closed thread shows neither control; reopened, they are back.
    const closed = await guest.thread(first.threadId, 'archive');
    await page.reload();
    await page.locator('button.st-review-pin').first().click({ timeout: 30_000 });
    await item('Texte corrigé').waitFor({ timeout: 15_000 });
    assert.deepEqual([await edit.count(), await remove.count()], [0, 0]);
    assert.equal((await guest.thread(first.threadId, 'restore', JSON.parse(closed.body).hash)).status, 200);
    await page.reload();
    await page.locator('button.st-review-pin').first().click({ timeout: 30_000 });

    // Delete asks first; refusing keeps the comment, accepting keeps the reply.
    const question = page.getByText('Supprimer ce message ?', {exact:false});
    await remove.click();
    await question.waitFor();
    assert.deepEqual((await page.getByRole('dialog', { name: 'Supprimer ce message ?' }).getByRole('button').allTextContents())
      .map((text) => text.trim()), ['Valider', 'Annuler']);
    const folder = process.env.PAGES_PUBLIC_ACCESS_SCREENSHOTS && join(process.env.PAGES_PUBLIC_ACCESS_SCREENSHOTS, 'message');
    if (folder) {
      await mkdir(folder, { recursive: true });
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.screenshot({ path: join(folder, `supprimer-message-${width}.png`), animations: 'disabled' });
      }
    }
    await page.getByRole('button',{name:'Annuler',exact:true}).click();
    await question.waitFor({state:'detached'});
    await item('Texte corrigé').waitFor();
    const deleted = page.waitForResponse((response) => response.url().endsWith(`/${first.commentId}/lifecycle`));
    await remove.click();
    await question.waitFor();
    await page.getByRole('button',{name:'Valider',exact:true}).click();
    assert.equal((await deleted).status(), 200);
    await item('Texte corrigé').waitFor({ state: 'detached', timeout: 15_000 });
    await page.reload();
    await page.locator('button.st-review-pin').first().click({ timeout: 30_000 });
    await item('Réponse de la personne invitée').waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('[data-comment-id]').count(), 1);
  });
