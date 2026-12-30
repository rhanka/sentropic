import assert from 'node:assert/strict';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import type { PageSummary } from '../core/src/ports/pages.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { openShare, publicAccessBrowser, publicAccessStack, visibilityPath } from './fixtures/v0/public-access.ts';
import { site } from './fixtures/v0/server-http.ts';

const titles = {
  garden: 'Plan du potager de printemps', compost: 'Choisir le nouveau composteur',
  inventory: 'Inventaire des romans policiers de la bibliothèque, salle par salle, avec les dons de l’automne',
  waiting: 'Déplacer le club de lecture au jeudi', seeds: 'Calendrier des semis',
  refused: 'Fête des voisins : liste des stands', guide: 'Guide du compost en hiver',
  shed: 'Acheter un second abri de jardin', previous: 'Horaires de la bibliothèque', closed: 'Atelier bouturage',
  paint: 'Repeindre la salle de lecture', lending: 'Règles du prêt entre voisins', swap: 'Retour sur le troc de graines',
};

test('the approved public-access views render at 390 and 1440 pixels in each theme', publicAccessBrowser, async (t) => {
  const fixture = await publicAccessStack(t, 'pages_public_access_screenshots', true);
  await fixture.sign('lea', 'Léa Roy');
  await fixture.sign('hugo', 'Hugo Petit');
  const ids = new Map<string, string>();
  for (const title of Object.values(titles)) ids.set(title, await fixture.publish(title));
  const id = (title: string) => ids.get(title)!;
  for (const title of [titles.garden, titles.waiting, titles.seeds, titles.refused, titles.guide, titles.previous, titles.closed]) {
    await fixture.setVisibility(id(title), 'neutral');
  }
  for (const title of [titles.refused, titles.previous]) {
    await fixture.replace(id(title), `<!doctype html><title>${title}</title>${'\n'.repeat(25)}<input type="password">`);
    assert.equal((await fixture.read(id(title))).publicState, 'refused');
  }
  await fixture.db.query('UPDATE pages_app.public_pages SET release_id=NULL WHERE artifact_id=$1', [id(titles.refused)]);
  const { rows: [closed] } = await fixture.db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id=$1', [id(titles.closed)]);
  const response = await fixture.post(`${visibilityPath(id(titles.closed))}?to=refuse&version=${closed.release_id}`);
  assert.equal(response.status, 200, response.body);
  for (const title of [titles.compost, titles.waiting, titles.refused, titles.previous, titles.shed]) {
    await fixture.grant(id(title), 'lea@example.test', 'commenter');
    await fixture.grant(id(title), 'hugo@example.test', 'viewer');
    await fixture.consent(id(title));
  }

  const output = process.env.PAGES_PUBLIC_ACCESS_SCREENSHOTS;
  const page = await openPagesBrowser(t, fixture.port, fixture.owner, undefined, 'fr');
  let restriction: 'suspended' | 'limit_exceeded' = 'suspended';
  // Pin the transient check and the optional account policy for repeatable captures.
  const waiting = await fixture.read(id(titles.waiting));
  const shed = await fixture.read(id(titles.shed));
  await page.route(site + visibilityPath(id(titles.waiting)), (route) => route.fulfill({ json: { ...waiting, publicState: 'waiting' } }));
  await page.route(site + visibilityPath(id(titles.shed)), (route) => route.fulfill({ json: restriction === 'suspended'
    ? { ...shed, openEligibility: restriction, reasons: [{ code: 'collects' }], suspension: { retryAfterSeconds: 900 } }
    : { ...shed, openEligibility: restriction, maxOpenPages: 10 } }));
  const list = await fixture.call('/api/pages', { headers: { Cookie: fixture.owner } });
  assert.equal(list.status, 200, list.body);
  const byId = new Map((JSON.parse(list.body) as PageSummary[]).map((entry) => [entry.id, entry]));
  const rows = Object.values(titles).map((title) => {
    const entry = byId.get(id(title))!;
    if (title === titles.waiting) return { ...entry, publicState: 'waiting' };
    if (title === titles.guide) return { ...entry, publicState: 'waiting', olderVersionVisible: true };
    return entry;
  });
  await page.route(site + '/api/pages', (route) => route.fulfill({ json: rows }));

  const choice = (from: Page | Awaited<ReturnType<typeof openShare>>) => from.getByRole('combobox', { name: 'Accès général' });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [390, 1440]) {
      const phone = width === 390;
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      const folder = output && join(output, colorScheme);
      if (folder) await mkdir(folder, { recursive: true });
      const capture = async (state: string) => {
        if (folder) await page.screenshot({ path: join(folder, `${state}-${width}.png`), animations: 'disabled' });
      };
      const share = (title: string) => openShare(page, id(title), 'fr', phone);
      await page.goto(site + '/');
      await page.locator(`html[data-color-mode="${colorScheme}"]`).waitFor();
      await page.getByRole('img', { name: 'Fermée', exact: true }).waitFor();
      await page.getByRole('img', { name: 'Vérification en cours' }).waitFor();
      await capture('liste');
      await page.getByRole('button', { name: `Actions, ${titles.compost}` }).click();
      await page.getByRole('menuitem', { name: 'Rendre publique' }).waitFor();
      await capture('menu');
      if (phone) await page.getByRole('menuitem', { name: 'Supprimer' }).click();
      else {
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: `Supprimer, ${titles.compost}` }).click();
      }
      const deleting = page.getByRole('alertdialog', { name: 'Supprimer la page ?' });
      await deleting.getByRole('button', { name: 'Annuler', exact: true }).waitFor();
      assert.deepEqual((await deleting.getByRole('button').allTextContents()).map((text) => text.trim()), ['Valider', 'Annuler']);
      await capture('supprimer-page');
      await deleting.getByRole('button', { name: 'Annuler', exact: true }).click();
      await page.getByRole('button', { name: 'Publier', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Annuler', exact: true }).waitFor();
      await capture('publier');

      const compost = await share(titles.compost);
      await compost.getByText('Hugo Petit', { exact: true }).waitFor();
      const removeButton = compost.getByRole('button', { name: 'Retirer Hugo Petit' });
      const remove = await removeButton.boundingBox();
      assert.ok(remove && remove.width >= 44 && remove.height >= 44);
      assert.equal(await removeButton.locator('svg').getAttribute('width'), '16');
      if (phone) {
        const search = await compost.getByRole('combobox', { name: 'Nom ou e-mail' }).boundingBox();
        const grant = await compost.getByRole('combobox', { name: 'Rôle à attribuer' }).boundingBox();
        const role = await compost.getByRole('combobox', { name: 'Rôle de Hugo Petit' }).boundingBox();
        const label = await compost.getByText('Accès général', { exact: true }).boundingBox();
        const select = await choice(compost).boundingBox();
        assert.ok(search && grant && remove && role && label && select);
        assert.ok(search.y + search.height <= grant.y && search.width > grant.width);
        assert.ok(remove.y < role.y);
        assert.ok(label.x < select.x && Math.abs(label.y + label.height / 2 - select.y - select.height / 2) < 4);
      }
      await capture('partager-privee');
      await choice(compost).selectOption({ label: 'Tout le monde' });
      const opening = page.getByRole('alertdialog', { name: 'Rendre publique ?' });
      await opening.getByRole('button', { name: 'Valider', exact: true }).waitFor();
      assert.deepEqual((await opening.getByRole('button').allTextContents()).map((text) => text.trim()), ['Valider', 'Annuler']);
      const address = await opening.getByText((await fixture.read(id(titles.compost))).publicUrl, { exact: true }).evaluate((node) => {
        const style = getComputedStyle(node);
        return { wrap: style.overflowWrap, align: style.textAlign, scrollable: node.scrollWidth > node.clientWidth };
      });
      assert.deepEqual(address, { wrap: 'anywhere', align: 'center', scrollable: false });
      await capture('confirmation');
      await opening.getByRole('button', { name: 'Valider', exact: true }).click();
      await compost.getByRole('img', { name: 'Publique' }).waitFor();
      await capture('partager-publique');
      await choice(compost).selectOption({ label: 'Privée' });
      const closing = page.getByRole('alertdialog', { name: 'Rendre privée ?' });
      await closing.getByRole('button', { name: 'Valider', exact: true }).waitFor();
      assert.deepEqual((await closing.getByRole('button').allTextContents()).map((text) => text.trim()), ['Valider', 'Annuler']);
      await capture('confirmation-privee');
      await closing.getByRole('button', { name: 'Valider', exact: true }).click();
      await compost.getByText('Seules les personnes listées peuvent ouvrir ce lien.').waitFor();

      await (await share(titles.waiting)).getByText('Vérification en cours', { exact: true }).waitFor();
      await capture('verification');
      const refused = await share(titles.refused);
      await refused.getByText('Refusée', { exact: true }).waitFor();
      await capture('refusee');
      await refused.getByRole('button', { name: 'Voir', exact: true }).click();
      const refusal = page.getByRole('alertdialog', { name: 'Page refusée' });
      await refusal.getByText('Champ de mot de passe').waitFor();
      assert.deepEqual((await refusal.getByRole('button').allTextContents()).map((text) => text.trim()), ['Réessayer', 'Fermer']);
      await capture('refusee-ecran');
      await (await share(titles.previous)).getByRole('img', { name: 'Publique' }).waitFor();
      await capture('refusee-version-visible');

      restriction = 'suspended';
      await choice(await share(titles.shed)).selectOption({ label: 'Tout le monde' });
      const suspended = page.getByRole('alertdialog', { name: 'Publication suspendue' });
      await suspended.getByText('Données sensibles envoyées ailleurs').waitFor();
      await suspended.getByText('Réessaie dans 15 min.', { exact: true }).waitFor();
      assert.deepEqual((await suspended.getByRole('button').allTextContents()).map((text) => text.trim()), ['Fermer']);
      await capture('compte-suspendu');
      await suspended.getByRole('button', { name: 'Fermer' }).click();
      restriction = 'limit_exceeded';
      await choice(page).selectOption({ label: 'Tout le monde' });
      await page.getByRole('alertdialog', { name: 'Limite atteinte' }).getByText('Tu as atteint la limite de 10 pages publiques.', { exact: true }).waitFor();
      await capture('limite');
    }
  }
  if (output) {
    for (const theme of ['light', 'dark']) {
      const files: string[] = await readdir(join(output, theme));
      for (const width of [390, 1440]) {
        assert.equal(files.filter((file) => file.endsWith(`-${width}.png`)).length, 14, `${theme} at ${width}px`);
      }
    }
  }
});
