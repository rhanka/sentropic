import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { Page } from 'playwright-core';

export async function checkReaderDownloads(page: Page, artifactId: string) {
  for (const [label, extension] of [['Markdown', 'md'], ['JSON', 'json']]) {
    const phone = extension === 'json';
    await page.setViewportSize({ width: phone ? 390 : 1440, height: 900 });
    await page.getByRole('button', { name: phone ? 'Menu' : 'Actions de la page', exact: true }).click();
    const menu = page.getByRole(phone ? 'dialog' : 'menu');
    const choice = menu.getByRole(phone ? 'button' : 'menuitem', { name: `Télécharger les commentaires (${label})` });
    await choice.waitFor();
    const cut = await menu.locator('button:visible,[role=menuitem]:visible').evaluateAll(items => items.filter(item => {
      const bounds = item.getBoundingClientRect();
      return item.scrollWidth > item.clientWidth || bounds.left < 0 || bounds.right > innerWidth;
    }).map(item => item.textContent));
    assert.deepEqual(cut, []);
    const download = page.waitForEvent('download', { timeout: 15_000 });
    await choice.click();
    const saved = await download;
    try {
      assert.equal(saved.suggestedFilename(), `commentaires-${artifactId}.${extension}`);
      assert.match(await readFile(await saved.path(), 'utf8'), /after the edit/);
    } finally {
      await saved.delete();
    }
  }
  let saved = 0;
  page.on('download', () => { saved += 1; });
  await page.route('**/export?*', route => route.fulfill({ status: 503, json: { code: 'export_timeout' } }));
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('button', { name: 'Télécharger les commentaires (JSON)' }).click();
  await page.getByText('Le téléchargement a pris trop de temps et a été arrêté. Réessayez plus tard.').waitFor({ timeout: 15_000 });
  assert.equal(saved, 0);
}
