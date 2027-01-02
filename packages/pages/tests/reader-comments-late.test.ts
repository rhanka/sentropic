// When the reader says that the comments could not be loaded. The page clock is
// fake and stands still: only `forward` moves it. Every comments answer is held
// until the test releases it, so no test depends on the speed of the machine.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { chromium, type Page, type Route } from 'playwright-core';
import { AI_APPROVED_SAME_TEXT_ATTRIBUTION, AI_ATTRIBUTION } from '../core/src/review/origin.ts';
import { ATTRIBUTION, BODY_CODEC, pageResource } from '../server/comments/validate-d12.ts';
import { serveReader } from './fixtures/any-page/reader.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const failure = 'Les commentaires n’ont pas pu être chargés.';
const QUIET = 4500;
const limits = { timeout: 90_000 };

interface Held { path: string; answer: (json?: object, status?: number) => Promise<void> }

async function openHeld(t: TestContext, hold = true) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'fr-CA', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.clock.install();
  // The timers that the shell has started and neither cleared nor run.
  await page.addInitScript(() => {
    if (window !== top) return;
    const waits = new Map<unknown, number>();
    const { setTimeout: start, clearTimeout: clear } = window;
    Object.assign(window, { waits });
    window.setTimeout = ((run: () => void, delay = 0) => {
      const timer = start(() => { waits.delete(timer); run(); }, delay);
      waits.set(timer, delay);
      return timer;
    }) as typeof window.setTimeout;
    window.clearTimeout = (timer) => { waits.delete(timer); clear(timer); };
  });
  const store = await serveReader(page, 'fragment');
  const resource = pageResource(store.ctx);
  const entry = (n: number) => ({ annotationId: `11111111-0000-4000-8000-00000000000${n}`,
    threadId: `22222222-0000-4000-8000-00000000000${n}`, commentId: `33333333-0000-4000-8000-00000000000${n}` });
  const ids = [1, 2].map(entry);
  const provenance = { attribution: AI_ATTRIBUTION as object, registration: { principal: 'reader', registeredAt: 1 } };
  const saved = new Map<string, object>();
  const usual = (path: string): object | undefined => {
    if (path.endsWith('/by-resource')) return { nextCursor: null, records: ids.flatMap(({ annotationId, threadId }) => [
      { kind: 'annotation-revision', annotationId, secondary: [], hash: 'a' + annotationId, visualAnchors: [{
        anchor: { kind: 'ui', resource, surfaceKey: 'page', renderVersion: store.ctx.releaseId } }] },
      { kind: 'thread-structure-revision', threadId, annotationId, hash: 's' + threadId }]) };
    const thread = ids.find(({ threadId }) => path.includes(threadId));
    if (thread && path.endsWith('/comments')) return { nextCursor: null, records: [{ kind: 'comment-revision', ...thread,
      parentCommentId: null, body: { text: 'Note ' + thread.commentId.slice(-1) }, hash: 'c' + thread.commentId,
      provenance, ...saved.get(thread.commentId) }] };
    if (path.endsWith('/lifecycle')) return { records: [], nextCursor: null };
  };
  const held: Held[] = [];
  let arrived = () => {};
  const state = { hold, incompleteClose: false };
  await page.route((url) => url.pathname.startsWith('/api/comments/'), async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') {
      const revision = path.match(/([^/]+)\/revisions$/);
      if (!revision) return route.fulfill({ json: state.incompleteClose ? {} : { hash: 'written' } });
      const { content, idempotencyKey } = route.request().postDataJSON();
      const record = { hash: 'revised', body: content.body, provenance: { ...provenance,
        ...(idempotencyKey.startsWith('approve:') && { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION }) } };
      saved.set(revision[1], record);
      return route.fulfill({ json: record });
    }
    const answer = async (json = usual(path), status = 200) => {
      if (!json) return route.fallback();
      await route.fulfill({ status, json });
    };
    if (!state.hold) return answer();
    held.push({ path, answer });
    arrived();
  });
  /** The oldest held requests of this kind. Their arrival proves that the page has read the answer before them. */
  const next = async (tail: string, count = 1) => {
    for (;;) {
      const found = held.filter(({ path }) => path.endsWith(tail)).slice(0, count);
      if (found.length === count) {
        for (const one of found) held.splice(held.indexOf(one), 1);
        return found;
      }
      await new Promise<void>((resolve) => { arrived = resolve; });
    }
  };
  /** Answers and lets the page read it, for an answer that must change nothing. */
  const ignored = async ({ path, answer }: Held, json?: object, status?: number) => {
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === path);
    await answer(json, status);
    await (await read).finished();
    await page.evaluate(() => new Promise<void>((resolve) => { const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => resolve(); port2.postMessage(0); }));
  };
  const open = async (n: number) => {
    if (await page.locator('.st-review-panel').count()) {
      await page.getByRole('button', { name: /^Commentaires/ }).click();
      await page.locator('.st-review-panel').waitFor({ state: 'detached' });
    }
    await page.getByRole('button', { name: /^Commentaires/ }).click();
    await page.locator('button.summary').filter({ hasText: `Note ${n}` }).click();
  };
  return { page, store, state, next, ignored, open, usual, ids, add: (n: number) => { ids.push(entry(n)); },
    retry: page.getByRole('button', { name: 'Réessayer', exact: true }),
    resolve: async (n: number) => { await open(n); await page.getByRole('button', { name: 'Résoudre', exact: true }).click(); },
    reload: () => page.reload({ waitUntil: 'domcontentloaded' }),
    freeze: async () => page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000),
    forward: (ms: number) => page.clock.fastForward(ms),
    message: () => page.getByText(failure).count(),
    shown: () => page.getByText(failure).waitFor() };
}

/** Opens the page; the context has just answered and the listing waits, with the clock standing still. */
async function openListing(t: TestContext, contextTime = 0) {
  const reader = await openHeld(t);
  await reader.reload();
  const [context] = await reader.next('/context');
  await reader.freeze();
  await reader.forward(contextTime);
  await context.answer();
  const [listing] = await reader.next('/by-resource');
  return { ...reader, listing };
}

test('a slow listing that goes on arriving shows no message, however long it takes', limits, async (t) => {
  const { page, next, forward, message, listing } = await openListing(t);
  let step = [listing];
  for (const [following, count] of [['/comments', 2], ['/lifecycle', 2], ['/labels', 1], ['', 0]] as const) {
    await forward(QUIET - 100);
    assert.equal(await message(), 0, `nothing is late before ${following || 'the end'}`);
    for (const { answer } of step) await answer();
    if (count) step = await next(following, count);
  }
  await page.getByRole('button', { name: 'Commentaires, 2 fils ouverts', exact: true }).waitFor();
  await forward(60_000);
  assert.equal(await message(), 0, 'the wait ended with the listing');
});

test('a listing that is stuck shows the message 4500 ms after the last answer', limits, async (t) => {
  const { page, next, forward, message, shown, listing } = await openListing(t);
  await forward(3000);
  await listing.answer();
  const [first, second] = await next('/comments', 2);
  await forward(QUIET - 1);
  assert.equal(await message(), 0);
  await forward(1);
  await shown();
  // Comments that arrive later still show, and take the message away.
  await Promise.all([first.answer(), second.answer()]);
  for (const { answer } of await next('/lifecycle', 2)) await answer();
  await (await next('/labels'))[0].answer();
  await page.getByText(failure).waitFor({ state: 'hidden' });
});

test('a second try that is stuck gives the button back 4500 ms later, and so does a third', limits, async (t) => {
  const { page, next, forward, shown, retry, listing } = await openListing(t);
  await forward(QUIET);
  await shown();
  for (let n = 0; n < 2; n += 1) {
    await retry.click();
    const [again] = await next('/by-resource');
    await forward(QUIET - 1);
    assert.equal(await retry.isDisabled(), true, 'the try is under way');
    await forward(1);
    await page.getByRole('button', { name: 'Réessayer', exact: true, disabled: false }).waitFor();
    await shown();
    if (n) await again.answer();
  }
  await listing.answer({ code: 'denied' }, 403);
  for (const { answer } of await next('/comments', 2)) await answer();
  for (const { answer } of await next('/lifecycle', 2)) await answer();
  await (await next('/labels'))[0].answer();
  await page.getByText(failure).waitFor({ state: 'hidden' });
});

test('an older try that ends does not give the button back during the current one', limits, async (t) => {
  const { page, reload, next, ignored, freeze, forward, shown, retry } = await openHeld(t);
  const enabled = page.getByRole('button', { name: 'Réessayer', exact: true, disabled: false });
  await reload();
  await next('/context');
  await freeze();
  await forward(QUIET);
  await shown();
  await retry.click();
  const [older] = await next('/context');
  await forward(QUIET);
  await enabled.waitFor();
  await retry.click();
  await next('/context');
  await ignored(older);
  assert.equal(await retry.isDisabled(), true);
  await forward(QUIET);
  await enabled.waitFor();
});

test('a listing that is stuck after a late context can be tried again', limits, async (t) => {
  const { page, reload, next, freeze, forward, shown, retry } = await openHeld(t);
  await reload();
  const [context] = await next('/context');
  await freeze();
  await forward(QUIET);
  await shown();
  await context.answer();
  await next('/by-resource');
  await forward(QUIET);
  await page.getByRole('button', { name: 'Réessayer', exact: true, disabled: false }).waitFor();
  await retry.click();
  await next('/by-resource');
});

for (const kind of ['edit', 'approval'] as const) for (const late of [false, true]) {
  test(`an ${kind} during a ${late ? 'late' : 'running'} listing ends with the whole list and no message`, limits, async (t) => {
    const { page, state, add, reload, open, resolve, next, ignored, freeze, forward, message, shown } = await openHeld(t, false);
    await reload();
    await page.getByRole('button', { name: 'Commentaires, 2 fils ouverts', exact: true }).waitFor();
    await freeze();
    state.hold = true;
    state.incompleteClose = true;
    await resolve(2);
    const [older] = await next('/by-resource');
    add(3);
    if (late) { await forward(QUIET); await shown(); }
    await open(1);
    if (kind === 'edit') {
      await page.getByRole('button', { name: 'Modifier le commentaire' }).click();
      const box = page.getByRole('textbox', { name: 'Modifier le commentaire' });
      await box.fill('Note 1 edited');
      await box.press('Control+Enter');
    } else await page.getByRole('button', { name: /^Valider le commentaire/ }).click();
    const [fresh] = await next('/by-resource');
    await ignored(older, { code: 'denied' }, 403);
    assert.equal(await message(), late ? 1 : 0, 'the older listing says nothing more');
    state.hold = false;
    await fresh.answer();
    await page.getByRole('button', { name: 'Commentaires, 3 fils ouverts', exact: true }).waitFor();
    await forward(60_000);
    assert.equal(await message(), 0);
    await open(3);
    await open(1);
    if (kind === 'edit') await page.getByText('Note 1 edited').waitFor();
    else await page.locator('[title^="Écrit par une IA, validé"]').first().waitFor();
  });
}

test('a server that goes on answering for ever shows the message 30 s after the listing began', limits, async (t) => {
  const { next, forward, message, shown, listing } = await openListing(t, 2000);
  let step = listing;
  // The time of the context, more than 3 s here, is not taken from the listing.
  for (const [n, ms] of [4000, 4000, 4000, 4000, 4000, 4000, 2000].entries()) {
    await forward(ms);
    assert.equal(await message(), 0);
    await step.answer({ records: [], nextCursor: `cursor-${n}` });
    [step] = await next('/by-resource');
  }
  // Less than 4500 ms without an answer: only the limit can show it.
  await forward(3999);
  assert.equal(await message(), 0);
  await forward(1);
  await shown();
});

test('a real failure shows at once', limits, async (t) => {
  const { shown, listing } = await openListing(t);
  await listing.answer({ code: 'denied' }, 403);
  await shown();
});

test('bulk pages show threads before the next response, preserve them on failure, and keep their numbers', limits, async (t) => {
  const { page, store, reload, next, usual, ids, retry, open } = await openHeld(t);
  await reload();
  await (await next('/context'))[0].answer({
    ...store.ctx, resource: pageResource(store.ctx), bodyCodec: BODY_CODEC, attribution: ATTRIBUTION,
    canComment: true, lifecycle: true, bulkRead: true,
  });
  const batch = (index: number) => {
    const { threadId, annotationId } = ids[index];
    const resource = usual('/by-resource') as { records: { threadId?: string; annotationId?: string }[] };
    const [annotation, thread] = resource.records.filter(row => row.annotationId === annotationId);
    const comments = usual(`/${threadId}/comments`) as { records: Record<string, unknown>[]; nextCursor: null };
    const first = comments.records[0];
    if (index === 0) comments.records.push({ ...first, commentId: 'reply', body: { text: 'Later reply' },
      provenance: { attribution: ATTRIBUTION, registration: { principal: 'guest', registeredAt: 3 } } });
    const head = { ...thread, provenance: { registration: { registeredAt: index + 1 } } };
    return { records: [head], nextCursor: index === 1 ? 'page-two' : null,
      threads: [{ threadId, annotation, comments, lifecycle: { closed: null, head: null, nextCursor: null } }] };
  };
  await (await next('/bulk'))[0].answer(batch(1));
  const [continuation] = await next('/bulk');
  await open(2);
  const unnumbered = page.getByRole('heading', { name: 'Fil', exact: true });
  const title = page.getByRole('heading', { name: 'Fil nº 1', exact: true });
  const loading = page.getByText('Chargement des commentaires en cours…');
  await unnumbered.waitFor();
  await loading.waitFor();
  await continuation.answer({}, 503);
  await (await next('/labels'))[0].answer({ reader: 'Reader' });
  const alert = page.getByText('Certains commentaires n’ont pas pu être chargés.');
  await alert.waitFor();
  await unnumbered.waitFor();
  await retry.click();
  await (await next('/bulk'))[0].answer(batch(1));
  await (await next('/bulk'))[0].answer(batch(0));
  await (await next('/labels'))[0].answer({ reader: 'Reader' });
  await alert.waitFor({ state: 'hidden' });
  await loading.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'Fil nº 2', exact: true }).waitFor();
  await open(1);
  await page.getByRole('button', { name: 'Supprimer le commentaire', exact: true }).click();
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.getByText('Note 1', { exact: true }).waitFor({ state: 'detached' });
  await page.getByText('Later reply', { exact: true }).waitFor();
  await title.waitFor();
  await open(2);
  await page.getByRole('heading', { name: 'Fil nº 2', exact: true }).waitFor();
});

test('a new listing has its whole time, and the answers of an older one do not give it more', limits, async (t) => {
  const { page, state, reload, resolve, next, freeze, forward, message, shown } = await openHeld(t, false);
  await reload();
  await page.getByRole('button', { name: 'Commentaires, 2 fils ouverts', exact: true }).waitFor();
  await freeze();
  state.hold = true;
  state.incompleteClose = true;
  await resolve(1);
  const [older] = await next('/by-resource');
  await forward(4000);
  await resolve(2);
  await next('/by-resource');
  await forward(3000);
  await older.answer();
  await next('/comments', 2);
  await forward(QUIET - 3001);
  assert.equal(await message(), 0);
  await forward(1);
  await shown();
});

test('the answer of an older context does not give the new version more time', limits, async (t) => {
  const { page, store, reload, next, freeze, forward, message, shown } = await openHeld(t);
  await reload();
  const [older] = await next('/context');
  store.replace();
  await forward(40_000);
  await next('/context');
  await freeze();
  assert.equal(await message(), 0);
  // At most 1 s and the time of a few calls have passed for the new version.
  await forward(1000);
  const read = page.waitForResponse((response) => response.url().endsWith('/context'));
  await older.answer();
  await (await read).finished();
  await page.evaluate(() => new Promise<void>((resolve) => { queueMicrotask(resolve); }));
  await forward(QUIET - 1000);
  await shown();
});

test('closing the reader clears its timers', limits, async (t) => {
  const { page, reload, next } = await openHeld(t);
  const shell = await readFile(new URL('../dist/shell.js', import.meta.url), 'utf8');
  const cleanup = /return \(\) => \{\s*disposed = true;/g;
  assert.equal(shell.match(cleanup)?.length, 1, 'the cleanup of the reader');
  // Nothing in the site unmounts the reader: hand its real cleanup to the test.
  await page.route('**/shell.js', (route) => route.fulfill({ contentType: 'text/javascript',
    body: shell.replace(cleanup, (found) => found.replace('return', 'return window.closeReader =')) }));
  await reload();
  await next('/context');
  const waits = () => page.evaluate((times) => [...(window as unknown as { waits: Map<unknown, number> }).waits.values()]
    .filter((delay) => times.includes(delay)), [QUIET, 30_000]);
  assert.ok((await waits()).includes(QUIET));
  await page.evaluate(() => (window as unknown as { closeReader: () => void }).closeReader());
  assert.deepEqual(await waits(), []);
});
