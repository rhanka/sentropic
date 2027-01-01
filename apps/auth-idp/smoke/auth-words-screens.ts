import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';
import { email, withAuthWordsFixture } from './auth-words-fixture.ts';

const expiredFr = 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.';
const expiredEn = 'This sign-in link has expired. Open the page you wanted to see again.';
const createdFr = "Votre clé d'accès est créée.";
const newKeyFr = "Votre nouvelle clé d'accès est créée.";
const unavailableFr = 'Connexion impossible pour le moment. Réessayez dans quelques minutes.';
const loginFr = "Se connecter avec ma clé d'accès";
const createFr = "Créer ma clé d'accès";
const deadline = { timeout: 5000 };

async function checkExpiredScreen(page: Page, french: boolean): Promise<void> {
  await page.getByText(french ? expiredFr : expiredEn, { exact: true }).waitFor(deadline);
  assert.equal(await page.locator('form, st-login-screen').count(), 0);
  const notice = page.getByRole('status').filter({ hasText: french ? expiredFr : expiredEn });
  assert.equal(await notice.locator('a, button').count(), 0);
  assert.equal(await notice.count(), 1);
  await page.waitForFunction(() => document.activeElement?.matches('.auth-notice-copy[role="status"]'), null, {
    timeout: 2000,
  });
  assert.equal(await notice.evaluate((node) => getComputedStyle(node).outlineStyle), 'none');
  await checkFrame(page.locator('.auth-notice'));
  assert.equal(await notice.getByRole('heading', { name: french ? 'Connexion' : 'Sign in' })
    .evaluate((node) => getComputedStyle(node).fontSize), '20px');
  assert.equal(await notice.locator('p').last().evaluate((node) => getComputedStyle(node).fontSize), '16px');
}

async function checkColumn(column: Locator, width: number): Promise<void> {
  const box = await column.boundingBox();
  const expected = Math.min(width - 32, 448);
  assert.equal(box?.width, expected);
  assert.equal(box?.x, (width - expected) / 2);
}

async function checkSingleLine(control: Locator): Promise<void> {
  assert.equal(await control.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getClientRects().length;
  }), 1);
}

async function checkHeight(button: Locator, expected: number): Promise<void> {
  await button.waitFor(deadline);
  assert.equal(await button.evaluate((element) => element.getBoundingClientRect().height), expected);
}

async function checkFrame(alert: Locator): Promise<void> {
  const frame = await alert.evaluate((element) => {
    const styles = getComputedStyle(element);
    return ['Top', 'Right', 'Bottom', 'Left'].map((side) => [
      styles.getPropertyValue(`border-${side.toLowerCase()}-width`),
      styles.getPropertyValue(`border-${side.toLowerCase()}-color`),
    ]);
  });
  assert.equal(frame[0]?.[0], '1px');
  for (const edge of frame) assert.deepEqual(edge, frame[0]);
}

async function verifyEmail(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByRole('button', { name: 'Obtenir un code', exact: true }).click(deadline);
  for (let index = 0; index < 6; index++) {
    await page.locator(`#auth-ui-code-${index}`).fill(String(index + 1));
  }
  await page.getByText('Adresse vérifiée.', { exact: true }).waitFor(deadline);
  await page.getByText("Dernière étape : créer votre clé d'accès.", { exact: true }).waitFor(deadline);
}

export async function runAuthWordsSmoke(baseURL: string): Promise<void> {
  await withAuthWordsFixture(baseURL, async (page, fixture) => {
    for (const width of [390, 1440]) {
      fixture.reset();
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/auth/login');
      await checkHeight(page.getByRole('button', { name: loginFr, exact: true }), 44);
      await page.getByText('Avec votre empreinte, votre visage ou le code de votre appareil.', { exact: true }).waitFor(deadline);
      await checkSingleLine(page.getByRole('link', { name: 'Première visite ? Créer mon compte', exact: true }));
      await checkSingleLine(page.getByRole('button', { name: loginFr, exact: true }));
      await checkColumn(page.locator('st-login-screen .st-login__panel'), width);
      await fixture.capture('login', width);

      await page.getByRole('link', { name: "J'ai perdu mon appareil", exact: true }).click(deadline);
      await page.getByText("Vous recevrez un code par e-mail, puis vous créerez une nouvelle clé d'accès.", { exact: true }).waitFor(deadline);
      await page.getByRole('link', { name: "Créer une nouvelle clé d'accès", exact: true }).waitFor(deadline);
      await checkFrame(page.locator('.st-alert--info'));
      await checkColumn(page.locator('.auth-ui-login'), width);
      const back = page.getByRole('button', { name: 'Retour à la connexion normale' });
      assert.equal(await back.evaluate((node) => getComputedStyle(node).borderTopWidth), '1px');
      assert.notEqual(await back.evaluate((node) => getComputedStyle(node).borderTopColor), 'rgba(0, 0, 0, 0)');
      await fixture.capture('lost-device', width);
      if (width === 390) {
        await page.getByRole('link', { name: "Créer une nouvelle clé d'accès", exact: true }).click(deadline);
        await verifyEmail(page);
        await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
        await page.getByText(newKeyFr, { exact: true }).waitFor(deadline);
        assert.equal(await page.getByText('Votre compte est créé.', { exact: true }).count(), 0);
        const continueButton = page.getByRole('button', { name: 'Continuer', exact: true });
        await continueButton.waitFor(deadline);
        await fixture.capture('lost-device-end', width);
        await page.reload();
        await page.getByText(newKeyFr, { exact: true }).waitFor(deadline);
        await continueButton.click(deadline);
        await page.waitForURL('**/auth/signed-in', deadline);
        await page.goBack();
        await continueButton.waitFor(deadline);
        assert.equal(await page.getByText(unavailableFr, { exact: true }).count(), 0);
      }

      await page.goto('/auth/login?continue=expired&returnUrl=https%3A%2F%2Fexample.com%2Funsafe');
      await checkExpiredScreen(page, true);
      await checkColumn(page.locator('.auth-notice'), width);
      assert.equal(fixture.counts()[1], 0);
      await fixture.capture('expired-login', width);

      fixture.reset();
      await page.goto('/auth/register?continue=active');
      await page.getByRole('heading', { name: 'Créer mon compte', exact: true }).waitFor(deadline);
      await page.getByText("Un code par e-mail, puis une clé d'accès.", { exact: true }).waitFor(deadline);
      await checkHeight(page.getByRole('button', { name: 'Obtenir un code', exact: true }), width === 390 ? 44 : 36);
      await checkColumn(page.locator('.auth-ui-register'), width);
      await fixture.capture('registration-start', width);
      await verifyEmail(page);
      await checkFrame(page.locator('.st-alert--info'));
      await checkColumn(page.locator('.auth-ui-register'), width);
      await fixture.capture('code-verified', width);

      fixture.expire();
      await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
      await page.getByRole('button', { name: 'Création de la clé…', exact: true }).waitFor(deadline);
      await checkColumn(page.locator('.auth-ui-register'), width);
      await fixture.capture('last-step', width);
      fixture.release();
      await checkExpiredScreen(page, true);
      assert.equal((await page.getByRole('status').filter({ hasText: expiredFr }).locator('p').first().innerText()), createdFr);
      assert.deepEqual(fixture.counts(), [2, 0]);
      await fixture.capture('expired-after-registration', width);
      await page.reload();
      await checkExpiredScreen(page, true);
      await page.getByText(createdFr, { exact: true }).waitFor(deadline);
    }

    fixture.reset();
    await page.goto('/auth/register?continue=expired');
    await checkExpiredScreen(page, true);
    assert.equal(await page.getByText(createdFr, { exact: true }).count(), 0);

    fixture.reset('late');
    await page.goto('/auth/login?continue=active');
    await checkExpiredScreen(page, true);
    assert.deepEqual(fixture.counts(), [2, 1]);

    fixture.reset('late');
    await page.goto('/auth/register?continue=active');
    await verifyEmail(page);
    await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
    await checkExpiredScreen(page, true);
    assert.equal(await page.getByText(createdFr, { exact: true }).count(), 1);
    assert.deepEqual(fixture.counts(), [2, 1]);

    fixture.reset('unsafe');
    await page.goto('/auth/login?continue=unsafe');
    await page.getByText(unavailableFr, { exact: true }).waitFor(deadline);
    assert.equal(new URL(page.url()).pathname, '/auth/login');

    fixture.reset('unsafe');
    await page.goto('/auth/register?continue=active');
    await verifyEmail(page);
    await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
    await page.getByText(unavailableFr, { exact: true }).waitFor(deadline);
    assert.equal(await page.getByText(createdFr, { exact: true }).count(), 1);
    await page.reload();
    await page.getByText(createdFr, { exact: true }).waitFor(deadline);
    await page.getByText(unavailableFr, { exact: true }).waitFor(deadline);
    assert.equal(await page.getByRole('heading', { name: 'Créer mon compte' }).count(), 0);
    fixture.reset();
    await page.getByRole('button', { name: 'Réessayer', exact: true }).click(deadline);
    await page.waitForURL('**/auth/oauth/consent?state=fixture', deadline);
    assert.deepEqual(fixture.counts(), [1, 1]);
    await page.goBack();
    await page.getByText(createdFr, { exact: true }).waitFor(deadline);
    assert.equal(await page.getByText(unavailableFr, { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Continuer', exact: true }).click(deadline);
    await page.waitForURL('**/auth/oauth/consent?state=fixture', deadline);

    await page.goto('/auth/login?continue=unknown-client');
    await page.getByText(unavailableFr, { exact: true }).waitFor(deadline);
    const unavailable = page.getByRole('status').filter({ hasText: unavailableFr });
    assert.equal(await unavailable.count(), 1);
    await page.waitForFunction(() => document.activeElement?.matches('.auth-notice-copy[role="status"]'), null, {
      timeout: 2000,
    });
    await checkFrame(page.locator('.auth-notice'));
    assert.equal(await page.getByText(expiredFr, { exact: true }).count(), 0);
    const retry = page.getByRole('button', { name: 'Réessayer', exact: true });
    await page.keyboard.press('Tab');
    assert.ok(await retry.evaluate((node) => {
      const { outlineStyle, boxShadow } = getComputedStyle(node);
      return node.matches(':focus-visible') && (outlineStyle !== 'none' || boxShadow !== 'none');
    }));

    await page.goto('/auth/login?cancelled=1');
    await page.getByRole('button', { name: loginFr, exact: true }).click(deadline);
    await page.getByText("Vous avez fermé la demande de clé d'accès. Vous pouvez réessayer.", { exact: true }).waitFor(deadline);

    fixture.reset();
    await page.goto('/auth/login?continue=fresh');
    await page.waitForURL('**/auth/oauth/consent?state=fixture', deadline);
    await page.getByRole('button', { name: 'Autoriser', exact: true }).waitFor(deadline);
    assert.deepEqual(fixture.counts(), [2, 1]);

    fixture.reset('lost-session');
    await page.goto('/auth/login?continue=lost-session&login_hint=auth-smoke%40example.com');
    await page.waitForURL('**/auth/login?continue=lost-session', deadline);
    await page.getByRole('button', { name: loginFr, exact: true }).waitFor(deadline);
    assert.equal(await page.getByText(unavailableFr, { exact: true }).count(), 0);
    assert.deepEqual(fixture.counts(), [3, 1]);

    await page.goto('/auth/register?unsupported=1');
    await page.getByText("Ce navigateur ne gère pas les clés d'accès. Ouvrez le lien dans Chrome, Edge, Firefox ou Safari, à jour.", { exact: true }).waitFor(deadline);
    await checkFrame(page.locator('.st-alert--error'));
    await page.goto('/auth/login?unsupported=1');
    const unsupported = page.getByText("Ce navigateur ne gère pas les clés d'accès. Ouvrez le lien dans Chrome, Edge, Firefox ou Safari, à jour.", { exact: true });
    await unsupported.waitFor(deadline);
    assert.equal(await unsupported.count(), 1);

    await page.setViewportSize({ width: 390, height: 900 });
    const resource = 'https://product.example.test/mcp';
    const uri = 'https://assistant.example.test/' + 'callback'.repeat(32);
    let cuts = 0;
    await page.route('**/api/v1/auth/oauth/connections', route => route.fulfill({ json: {
      accessTokenTtlSeconds: 1800,
      connections: cuts ? [] : [{ client: 'assistant', resource, name: 'Example Assistant', product: 'Pages',
        returnUris: [uri], scopes: ['pages:artifacts:read'], agreedAt: '2026-12-31T00:00:00.000Z' }],
    } }));
    await page.route('**/api/v1/auth/oauth/connections/cut', async route => {
      assert.deepEqual(route.request().postDataJSON(), { client: 'assistant', resource });
      cuts++;
      await route.fulfill({ status: 204 });
    });
    await page.goto('/auth/oauth/consent?state=fixture');
    await page.getByRole('link', { name: 'Mes connexions' }).click(deadline);
    await page.getByText(uri, { exact: true }).waitFor(deadline);
    await page.getByText('Lire vos pages et leurs commentaires.', { exact: true }).waitFor(deadline);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.getByRole('button', { name: 'Couper', exact: true }).click(deadline);
    await page.getByRole('button', { name: 'Annuler', exact: true }).click(deadline);
    assert.equal(cuts, 0);
    await page.getByRole('button', { name: 'Couper', exact: true }).click(deadline);
    await page.getByText("L'accès s'arrête dans un délai de 30 minutes.", { exact: false }).waitFor(deadline);
    await page.getByRole('button', { name: 'Confirmer', exact: true }).click(deadline);
    await page.getByText('Aucun assistant connecté.', { exact: true }).waitFor(deadline);
    assert.equal(cuts, 1);

    await page.evaluate(() => localStorage.setItem('locale', 'en'));
    fixture.reset();
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto('/auth/login');
    await page.getByRole('button', { name: 'Sign in with my passkey', exact: true }).waitFor(deadline);
    await fixture.capture('login', 390, 'en');
    await page.goto('/auth/login?continue=expired');
    await checkExpiredScreen(page, false);
    await page.goto('/auth/register?unsupported=1');
    await page.getByText('This browser does not support passkeys. Open the link in an up-to-date Chrome, Edge, Firefox or Safari.', { exact: true }).waitFor(deadline);
    console.log('AUTH WORDS SMOKE PASS: 16 capture states and 18 additional browser cases');
  });
}
