import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import type { PageAccessChange, PageAccessEntry } from '../../core/src/ports/pages.ts';
import { shell, site } from './refused-screen.ts';

const pageId = 'b0000000-0000-4000-8000-000000000001';
const raw = shell.rawOrigin(pageId);
export const longAddress = 'camille.rose-marie.invented.for.the.pages.sharing.window@example.com';
const title = 'Carnet de voyage';

export async function openShareWindow(page: Page, locale: 'fr' | 'en' = 'fr', moderation = false) {
  const lookups: string[] = [];
  const changes: (PageAccessChange & { pageId: string })[] = [];
  let rows: (PageAccessEntry & { endedAt?: string })[] = [
    { grantId: 'camille', role: 'commenter', displayName: longAddress, emailHint: '', pending: true,
      endedAt: '2027-01-27T08:00:00.000Z' },
    { grantId: 'lea', role: 'viewer', displayName: '', emailHint: 'l••@example.com', pending: true },
  ];
  let pending = false;
  let refused = false;
  let failList = false;
  let removalFailure: 'missing-access' | 'lost-answer' | 'missing-page' | 'retained';
  await page.addInitScript((language) => localStorage.setItem('locale', language), locale);
  await page.route('**/*', async (route) => {
    const { origin, pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/auth/me') return route.fulfill({ json: {
      displayName: 'Noémie', email: 'noemie@example.com', approved: true, admin: moderation,
      ...(moderation ? { artifacts: true } : {}),
    } });
    if (moderation && pathname === '/api/pages') return route.fulfill({ json: [] });
    if (moderation && pathname === '/admin/pages') return route.fulfill({ json: [{ id: pageId, title, createdAt: '2026-12-15' }] });
    if (pathname === '/reader-gate') return route.fulfill({ json: {
      releaseId: pageId, targetOrigin: raw, consentRequired: false, canShare: true,
      owner: { emailHint: 'noemie@example.com', isYou: true },
      page: { title, author: 'Noémie', createdAt: '2026-12-15' },
    } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') return route.fulfill({
      contentType: 'text/html',
      body: `<script>parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>`,
    });
    if (origin === raw && pathname === '/index.html') return route.fulfill({
      contentType: 'text/html', body: '<h1>Carnet de voyage</h1>',
    });
    if (pathname === '/api/artifacts_lookup_people') {
      lookups.push(searchParams.get('q') ?? '');
      return route.fulfill({ json: [{ userRef: 'directory-lea', displayName: 'Léa Morel', emailHint: 'lea@example.com' }] });
    }
    if (pathname === '/api/artifacts_list_access') {
      if (removalFailure === 'missing-page') return route.fulfill({ status: 404, json: { code: 'page_not_found' } });
      return failList ? route.fulfill({ status: 503 }) : route.fulfill({ json: rows });
    }
    if (pathname === '/api/artifacts_set_access') {
      const change = route.request().postDataJSON() as typeof changes[number];
      assert.equal(change.pageId, pageId);
      changes.push(change);
      if (refused) return route.fulfill({ status: 400, json: { code: 'person_not_shareable' } });
      if ('revoke' in change) {
        if (removalFailure === 'retained') return route.fulfill({ status: 503 });
        rows = rows.filter((row) => row.grantId !== change.revoke);
        if (removalFailure === 'lost-answer') return route.abort();
        if (removalFailure) return route.fulfill({ status: 404, json: { code: 'page_not_found' } });
      }
      if ('grantId' in change) rows = rows.map((row) => row.grantId === change.grantId ? { ...row, role: change.role } : row);
      if ('email' in change) rows = [...rows.filter((row) => row.grantId !== 'new'), {
        grantId: 'new', displayName: change.email, emailHint: '', role: change.role ?? 'commenter', pending,
      }];
      return 'email' in change || 'userRef' in change ? route.fulfill({ json: { changed: true } }) : route.fulfill({ status: 204 });
    }
    const response = await shell.render(pathname, moderation ? undefined : pageId);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()),
      headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(moderation ? site : `${site}/p/${pageId}`);
  if (moderation) {
    await page.getByRole('button', { name: locale === 'fr' ? 'Toutes les pages' : 'All pages', exact: true }).click();
    await page.getByRole('button', { name: locale === 'fr' ? 'Gérer les accès' : 'Manage access', exact: true }).click();
  } else {
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    if (await menu.isVisible()) await menu.click();
    await page.getByRole('button', { name: locale === 'fr' ? 'Partager' : 'Share', exact: true }).click();
  }
  const dialog = page.getByRole('dialog', { name: new RegExp(title) });
  await dialog.getByText(longAddress, { exact: true }).waitFor();
  return { dialog, lookups, changes, setPending: (value: boolean) => { pending = value; },
    refuse: () => { refused = true; },
    failRefresh: (value: boolean) => { failList = value; },
    failRemoval: (failure: typeof removalFailure) => { removalFailure = failure; } };
}
