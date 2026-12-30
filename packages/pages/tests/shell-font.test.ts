import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

test('the Pages list and controls render with the same bundled Inter as the header', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const shell = createShell(site, rawBase, 'v0');
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ locale: 'fr-CA', viewport: { width, height: 844 },
      colorScheme: width === 390 ? 'dark' : 'light' });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    let signedIn = false;
    const fonts: string[] = [];
    await page.route('**/*', async route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (request.resourceType() === 'font') fonts.push(request.url());
      if (pathname === '/auth/me') return route.fulfill(signedIn
        ? { json: { displayName: 'Camille', approved: true, admin: false, artifacts: true } }
        : { status: 401 });
      if (pathname === '/api/artifacts_list_versions') return route.fulfill({
        json: { output: { currentReleaseId: 'release', versions: [], nextCursor: null } },
      });
      if (pathname === '/api/pages') return route.fulfill({ json: [
        { id: 'page', title: 'Décision de publication', createdAt: '2026-12-01', lastPublishedAt: '2026-12-02' },
      ] });
      const response = await shell.render(pathname);
      return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()),
        headers: Object.fromEntries(response.headers) }) : route.abort();
    });

    async function checkFonts(...selectors: string[]) {
      await page.locator(selectors.at(-1)!).waitFor();
      await page.evaluate(() => document.fonts.ready);
      const { root } = await cdp.send('DOM.getDocument');
      for (const selector of selectors) {
        const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
        assert.ok(nodeIds.length, selector);
        for (const nodeId of nodeIds) {
          const { fonts: used } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
          assert.ok(used.length && used.every(font =>
            font.isCustomFont && font.glyphCount > 0 && /^Inter\b/.test(font.familyName)),
            `${width}px ${selector} rendered with ${JSON.stringify(used)}`);
        }
        assert.ok(await page.locator(selector).evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth)),
          `${width}px ${selector} overflows`);
      }
      assert.deepEqual(fonts, [site + '/inter-latin-wght-normal.woff2']);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }

    await page.goto(site);
    await checkFonts('.site-brand strong', '#landing-title', '.landing-card p', '.signin-link');
    signedIn = true;
    fonts.length = 0;
    await page.reload();
    await checkFonts('#pages-heading', '.pages-publish', '.page-link .st-selectableRow__label', '.page-link time');
    await page.getByRole('button', { name: 'Publier', exact: true }).click();
    await checkFonts('.field-stack .st-field__label', '#publish-form .st-fileUploader__trigger', '.pages-modal button[type=submit]');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Versions, Décision de publication', exact: true }).click();
    await checkFonts('[role=dialog] h2', '[role=dialog] button[type=submit]');
    await page.close();
  }
});
