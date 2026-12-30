import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium, type Locator } from 'playwright-core';
import { rawCsp } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { followView } from '../shell/svelte/src/comment-labels.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { waitForEmptyComments } from './fixtures/reader-comments.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';
const id = 'b0000000-0000-4000-8000-000000000001';
const raw = `https://${id}.${rawBase}`;
const scope = { tenantId: 't1', workspaceId: 'w1' };
const resource = () => ({ scope, namespace: 'artifacts', kind: 'artifact', id });
const session = 'claude:desk:0123456789ab';
const now = Date.now() - (Date.now() % 60_000);
interface Follow { state: 'on' | 'quiet' | 'stopped' | 'nobody'; session: string | null; lastSeen: number | null; waiting: number | 'partial' | 'unknown'; receivedAt: number | null; refreshedAt: number }
const follow = (extra: Partial<Follow>): Follow => ({ state: 'on', session, lastSeen: now - 60_000, waiting: 'unknown', receivedAt: null, refreshedAt: now, ...extra });
const states: readonly (readonly [string, Follow])[] = [
  ['on', follow({ waiting: 2, receivedAt: now - 120_000 })],
  ['quiet', follow({ state: 'quiet', lastSeen: now - 3 * 3_600_000, waiting: 2 })],
  ['stopped', follow({ state: 'stopped', waiting: 0 })],
  ['nobody', follow({ state: 'nobody', session: null, lastSeen: null, waiting: 3 })],
];
// Modelled on the withdrawn follow-line probe: one page serves every state
// because the /context answer is mutable; the follow POST flips it like the server.
async function openFollowProbe(t: TestContext) {
  const browser = await chromium.launch(await browserOptions(t));
  const context = await browser.newContext({ locale: 'fr-CA', hasTouch: true, colorScheme: 'light', viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  page.setDefaultTimeout(8_000);
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  let current: Follow | null = states[0][1];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/') && pathname.endsWith('/context')) return route.fulfill({ json: {
      releaseId: id, principal: 'camille', canComment: true, lifecycle: true, scope, resource: resource(), bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] },
      attribution: { variant: 'authenticated-human', assertionClass: 'human', evidence: 'reader-consent' }, follow: current, writes: '1' } });
    if (pathname.endsWith('/follow') && request.method() === 'POST') {
      const body = request.postDataJSON() as { stopped?: unknown };
      if (current) current = { ...current, state: body.stopped === true ? 'stopped' : 'on' };
      return route.fulfill({ json: { stopped: body.stopped === true } });
    }
    if (pathname.endsWith('/threads/by-resource') || pathname.endsWith('/lifecycle')) return route.fulfill({ json: { records: [], nextCursor: null } });
    if (pathname.endsWith('/labels')) return route.fulfill({ json: { camille: 'Camille' } });
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId: id, targetOrigin: raw, consentRequired: false, commentsEnabled: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') return route.fulfill({ contentType: 'text/html', body: `<script>parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: agent });
    if (origin === raw && pathname === '/index.html') return route.fulfill({ contentType: 'text/html', body: '<head></head><h1 data-anchor-id="heading">Published page</h1><script defer src="/_reader/agent.js"></script>', headers: { 'Content-Security-Policy': rawCsp(site) } });
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(`${site}/p/${id}`);
  await waitForEmptyComments(page);
  return { page, setFollow: (next: Follow | null) => { current = next; } };
}
test('the agent icon and its menu sit on the panel title line at 390 and 1440, in both themes', { timeout: 120_000 }, async (t) => {
  const { page, setFollow } = await openFollowProbe(t);
  const panel = page.locator('.st-review-panel');
  const commentsButton = page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', exact: true });
  const press = (locator: Locator, touch: boolean) => touch ? locator.tap() : locator.click();
  const box = async (locator: Locator) => { const found = await locator.boundingBox(); assert.ok(found); return found; };
  let open = false;
  async function show(slug: string, stateFollow: Follow | null, width: number, scheme: 'light' | 'dark') {
    const label = `${width}-${scheme}-${slug}`;
    const touch = width === 390;
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.emulateMedia({ colorScheme: scheme });
    setFollow(stateFollow);
    if (stateFollow === null) { await page.reload(); await waitForEmptyComments(page); open = false; }
    if (open) { await press(commentsButton, touch); await panel.waitFor({ state: 'detached' }); open = false; }
    await press(commentsButton, touch); open = true; await panel.waitFor();
    const agent = panel.getByRole('button', { name: /Agent :/ });
    if (stateFollow === null) {
      assert.equal(await agent.count(), 0, `${label}: no icon when the context carries no follow`);
      assert.equal(await panel.locator('p.follow').count(), 0, label);
      return;
    }
    const view = followView(stateFollow, 'fr');
    assert.ok(view, label);
    await panel.getByRole('button', { name: view.status }).waitFor();
    assert.ok((await agent.getAttribute('aria-label') ?? '').includes(view.status), label);
    const [titleBox, iconBox, closeBox] = await Promise.all([
      box(panel.locator('header h2')), box(agent), box(panel.locator('header').getByRole('button', { name: /^Fermer/ }))]);
    assert.ok(iconBox.y + iconBox.height > titleBox.y && iconBox.y < titleBox.y + titleBox.height,
      `${label}: the icon is on the title line`);
    assert.ok(iconBox.x + iconBox.width <= closeBox.x, `${label}: the icon stands before the close button`);
    assert.equal(await panel.locator('p.follow').count(), 0, `${label}: no line under the title`);
    await press(agent, touch);
    const menu = panel.locator('.follow-menu');
    await menu.waitFor();
    const status = menu.getByText(view.status, { exact: true });
    await status.waitFor();
    assert.equal(await panel.locator('.st-tooltip__content').evaluate((el) => getComputedStyle(el).visibility), 'hidden',
      `${label}: the tooltip closes when the menu opens`);
    assert.ok(await menu.evaluate((el) => el.scrollWidth <= el.clientWidth), `${label}: no word of the menu is cut`);
    if (view.action) {
      const gap = await status.evaluate((el) => {
        const words = document.createRange();
        words.selectNodeContents(el.nextElementSibling?.matches('.follow-hint') ? el.nextElementSibling : el);
        return el.parentElement!.querySelector('[role="menu"]')!.getBoundingClientRect().top - words.getBoundingClientRect().bottom;
      });
      assert.ok(gap >= 8, `${label}: 8 px at least above the action, got ${gap}`);
    }
    if (view.action) await menu.getByRole('menuitem', { name: view.action.label, exact: true }).waitFor();
    else assert.equal(await menu.getByRole('menuitem').count(), 0, `${label}: no action in the menu`);
    assert.ok(await page.evaluate((w) => document.documentElement.scrollWidth <= w, width), `${label}: no sideways overflow`);
    const dir = process.env.PAGES_FOLLOW_SCREENSHOTS;
    if (dir) {
      const folder = join(dir, scheme);
      await mkdir(folder, { recursive: true });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: join(folder, `${slug}-${width}.png`), animations: 'disabled' });
    }
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.ok(await agent.evaluate((el) => document.activeElement === el), `${label}: Escape gives the focus back`);
    if (slug === 'on' || slug === 'stopped') {
      await press(agent, touch);
      const item = panel.locator('.follow-menu').getByRole('menuitem', { name: view.action!.label, exact: true });
      const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/comments/${id}/follow`));
      await press(item, touch);
      assert.deepEqual((await sent).postDataJSON(), { stopped: slug === 'on' }, `${label}: the menu action sends its request`);
      await panel.getByRole('button', { name: slug === 'on' ? /Suspendu/ : /À l’écoute/ }).waitFor();
    }
  }
  for (const [width, scheme] of [[390, 'light'], [390, 'dark'], [1440, 'light'], [1440, 'dark']] as const)
    for (const [slug, stateFollow] of states) await show(slug, stateFollow, width, scheme);
  await show('switch-off', null, 390, 'light');
});
