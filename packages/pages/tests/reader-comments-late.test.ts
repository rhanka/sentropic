// When the reader says that the comments could not be loaded. The page clock is
// fake and stands still: only `forward` moves it. Every comments answer is held
// until the test releases it, so no test depends on the speed of the machine.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { chromium, type Page, type Route } from 'playwright-core';
import { pageResource } from '../server/comments/validate-d12.ts';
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
  const ids = [1, 2].map((n) => ({ annotationId: `11111111-0000-4000-8000-00000000000${n}`,
    threadId: `22222222-0000-4000-8000-00000000000${n}`, commentId: `33333333-0000-4000-8000-00000000000${n}` }));
  const usual = (path: string): object | undefined => {
    if (path.endsWith('/by-resource')) return { nextCursor: null, records: ids.flatMap(({ annotationId, threadId }) => [
      { kind: 'annotation-revision', annotationId, secondary: [], hash: 'a' + annotationId, visualAnchors: [{
        anchor: { kind: 'ui', resource, surfaceKey: 'page', renderVersion: store.ctx.releaseId } }] },
      { kind: 'thread-structure-revision', threadId, annotationId, hash: 's' + threadId }]) };
    const thread = ids.find(({ threadId }) => path.includes(threadId));
    if (thread && path.endsWith('/comments')) return { nextCursor: null, records: [{ kind: 'comment-revision', ...thread,
      parentCommentId: null, body: { text: 'Note ' + thread.commentId.slice(-1) }, hash: 'c' + thread.commentId,
      provenance: { registration: { principal: 'reader', registeredAt: 1 } } }] };
    if (path.endsWith('/lifecycle')) return { records: [], nextCursor: null };
  };
  const held: Held[] = [];
  let arrived = () => {};
  const state = { hold };
  await page.route((url) => url.pathname.startsWith('/api/comments/'), async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') return route.fulfill({ json: { hash: 'written' } });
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
  return { page, store, state, next,
    reload: () => page.reload({ waitUntil: 'domcontentloaded' }),
    freeze: async () => page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000),
    forward: (ms: number) => page.clock.fastForward(ms),
    message: () => page.getByText(failure).count(),
    shown: () => page.getByText(failure).waitFor() };
}

/** Opens the page; the context has just answered and the listing waits, with the clock standing still. */
async function openListing(t: TestContext) {
  const reader = await openHeld(t);
  await reader.reload();
  const [context] = await reader.next('/context');
  await reader.freeze();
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

test('a server that goes on answering for ever shows the message after 30 s', limits, async (t) => {
  const { next, forward, message, shown, listing } = await openListing(t);
  let step = listing;
  // The 30 s began with the context, a little more than 1 s before the clock stood still.
  for (const [n, ms] of [4000, 4000, 4000, 4000, 4000, 4000, 2000].entries()) {
    await forward(ms);
    assert.equal(await message(), 0);
    await step.answer({ records: [], nextCursor: `cursor-${n}` });
    [step] = await next('/by-resource');
  }
  // Less than 4500 ms without an answer: only the limit can show it.
  await forward(QUIET - 100);
  await shown();
});

test('a real failure shows at once', limits, async (t) => {
  const { shown, listing } = await openListing(t);
  await listing.answer({ code: 'denied' }, 403);
  await shown();
});

test('the answers of an older listing do not give the current one more time', limits, async (t) => {
  const { page, state, reload, next, freeze, forward, message, shown } = await openHeld(t, false);
  await reload();
  const resolve = async (n: number) => {
    await page.locator('button.summary').filter({ hasText: `Note ${n}` }).click();
    await page.getByRole('button', { name: 'Résoudre', exact: true }).click();
  };
  const panelButton = page.getByRole('button', { name: 'Commentaires, 2 fils ouverts', exact: true });
  await panelButton.click();
  await page.locator('button.summary').first().waitFor();
  await freeze();
  state.hold = true;
  await resolve(1);
  const [older] = await next('/by-resource');
  await panelButton.click();
  await page.locator('.st-review-panel').waitFor({ state: 'detached' });
  await panelButton.click();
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
