import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium, type Locator } from 'playwright-core';
import { rawCsp } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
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
type Kind = 'stop' | 'resume' | 'listen';
type StateCase = readonly [slug: string, follow: Follow, fr: string, en: string, actions: readonly Kind[]];
const nobody = follow({ state: 'nobody', session: null, lastSeen: null, waiting: 3 });
// [slug, the /context follow, French fragment, English fragment, follow-line buttons]
const states: StateCase[] = [
  ['on-2-received', follow({ waiting: 2, receivedAt: now - 120_000 }), '2 commentaires sans réponse', '2 unanswered comments', ['stop']],
  ['on-1-waiting', follow({ waiting: 1 }), '1 commentaire sans réponse', '1 unanswered comment', ['stop']],
  ['quiet', follow({ state: 'quiet', lastSeen: now - 3 * 3_600_000 }), 'écoute plus depuis', 'stopped listening', ['listen', 'stop']],
  ['stopped', follow({ state: 'stopped', waiting: 0 }), 'Envoi arrêté', 'Sending stopped', ['resume']],
  ['nobody-3-waiting', nobody, 'Aucune session n’écoute cette page', 'No session is listening to this page', ['listen']],
  ['nobody-listen-open', nobody, 'Aucune session n’écoute cette page', 'No session is listening to this page', ['listen']],
];
const words = {
  fr: { stop: 'Arrêter l’envoi', resume: 'Reprendre l’envoi', listen: 'Dire à une session', panel: 'Commentaires', close: 'Fermer', stopped: 'Envoi arrêté', listening: 'écoute cette page', received: 'reçu', note: 'Dites à votre session' },
  en: { stop: 'Stop sending', resume: 'Resume sending', listen: 'Tell a session', panel: 'Comments', close: 'Close', stopped: 'Sending stopped', listening: 'is listening to this page', received: 'received', note: 'Tell your session:' },
} as const;
type Locale = keyof typeof words;
// Modelled on openCommentsProbe in artifact-frame.test.ts, reduced to what the follow line needs:
// the context answer is mutable, so one page serves every state; the follow POST flips it like the server.
async function openFollowProbe(t: TestContext) {
  const browser = await chromium.launch(await browserOptions(t));
  const context = await browser.newContext({ locale: 'fr-CA', hasTouch: true, colorScheme: 'light', viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  t.after(async () => { await context.close(); await browser.close(); });
  page.setDefaultTimeout(8_000);
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  let current: Follow = states[0][1];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/') && pathname.endsWith('/context')) return route.fulfill({ json: {
      releaseId: id, principal: 'camille', canComment: true, lifecycle: true, scope, resource: resource(), bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] },
      attribution: { variant: 'authenticated-human', assertionClass: 'human', evidence: 'reader-consent' }, follow: current, writes: '1' } });
    if (pathname.endsWith('/follow') && request.method() === 'POST') {
      const body = request.postDataJSON() as { stopped?: unknown };
      current = { ...current, state: body.stopped === true ? 'stopped' : 'on' };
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
  return { page, setFollow: (next: Follow) => { current = next; } };
}
test('the follow line sits under the panel title in every state, width, scheme and language', { timeout: 60_000 }, async (t) => {
  const { page, setFollow } = await openFollowProbe(t);
  const panel = page.locator('.st-review-panel');
  const line = panel.locator('p.follow');
  let open = false;
  const commentsButton = (locale: Locale) => locale === 'fr' ? page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', exact: true }) : page.getByRole('button', { name: /^Comments, 0 open threads$/ });
  const press = (locator: Locator, touch: boolean) => touch ? locator.tap() : locator.click();
  const box = async (locator: Locator) => { const found = await locator.boundingBox(); assert.ok(found); return found; };
  async function show(locale: Locale, width: number, height: number, scheme: 'light' | 'dark', state: StateCase) {
    const [slug, stateFollow, fr, en, actions] = state;
    const label = `${width}-${scheme}-${locale}-${slug}`;
    const touch = width === 390;
    await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: scheme });
    setFollow(stateFollow);
    if (open) { await press(commentsButton(locale), touch); await panel.waitFor({ state: 'detached' }); open = false; }
    await press(commentsButton(locale), touch); open = true; await panel.waitFor();
    await line.filter({ hasText: locale === 'fr' ? fr : en }).waitFor();
    const title = panel.locator('header h2');
    assert.equal(await title.textContent(), words[locale].panel, label);
    const [titleBox, lineBox, panelBox] = await Promise.all([box(title), box(line), box(panel)]);
    assert.ok(lineBox.y >= titleBox.y + titleBox.height - 1, `${label}: the line is under the title`);
    assert.ok(lineBox.x >= panelBox.x - 1 && lineBox.x + lineBox.width <= panelBox.x + panelBox.width + 1, label);
    assert.ok(await page.evaluate((w) => document.documentElement.scrollWidth <= w, width), `${label}: no sideways overflow`);
    assert.ok(await line.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), label);
    if (stateFollow.session) assert.equal(await line.getAttribute('title'), session, label);
    if (slug.startsWith('on-')) assert.equal((await line.textContent() ?? '').includes(words[locale].received), slug === 'on-2-received', label);
    for (const kind of actions) {
      const button = line.getByRole('button', { name: words[locale][kind], exact: true });
      await button.waitFor();
      const found = await box(button);
      assert.ok(found.x >= 0 && found.x + found.width <= width, `${label}: every button inside the width`);
      assert.ok(await button.isEnabled(), label);
      await button.focus();
      assert.ok(await button.evaluate((el) => document.activeElement === el), `${label}: ${kind} reachable by focus`);
      assert.ok(await button.evaluate((el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return hit === el || el.contains(hit); }), `${label}: ${kind} not covered`);
    }
    const close = panel.getByRole('button', { name: words[locale].close, exact: true });
    await close.waitFor(); const closeBox = await box(close);
    assert.ok(closeBox.x >= 0 && closeBox.x + closeBox.width <= width, `${label}: the close button is named and inside`);
    if (slug === 'nobody-listen-open') {
      await press(line.getByRole('button', { name: words[locale].listen, exact: true }), touch);
      const note = panel.locator('.follow-note');
      await note.waitFor();
      const text = await note.textContent() ?? '';
      assert.ok(text.includes(words[locale].note) && text.includes(`${site}/p/${id}`), label);
      const [noteBox, underBox] = await Promise.all([box(note), box(line)]);
      assert.ok(noteBox.y >= underBox.y + underBox.height - 1, `${label}: the words under the line`);
    }
    const dir = process.env.PAGES_FOLLOW_CAPTURE_DIR;
    if (dir) {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await page.screenshot({ path: join(dir, `${label}.png`), animations: 'disabled' });
    }
    const kind = actions.includes('stop') ? 'stop' : actions.includes('resume') ? 'resume' : null;
    if (kind) {
      const button = line.getByRole('button', { name: words[locale][kind], exact: true });
      const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/api/comments/${id}/follow`));
      await press(button, touch);
      assert.deepEqual((await sent).postDataJSON(), { stopped: kind === 'stop' }, `${label}: the ${kind} button sends its request`);
      await line.filter({ hasText: kind === 'stop' ? words[locale].stopped : words[locale].listening }).waitFor();
    }
  }
  for (const [width, height, scheme] of [[390, 844, 'light'], [390, 844, 'dark'], [1440, 900, 'light'], [1440, 900, 'dark']] as const)
    for (const state of states) await show('fr', width, height, scheme, state);
  setFollow(states[0][1]);
  await page.evaluate(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  open = false;
  await page.getByRole('button', { name: /^Comments, 0 open threads$/ }).waitFor();
  for (const state of states) await show('en', 390, 844, 'light', state);
});
