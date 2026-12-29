import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';
import { email, withAuthWordsFixture } from './auth-words-fixture';

const expiredFr = 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.';
const expiredEn = 'This sign-in link has expired. Open the page you wanted to see again.';
const createdFr = 'Votre compte est créé.';
const loginFr = "Se connecter avec ma clé d'accès";
const createFr = "Créer ma clé d'accès";
const deadline = { timeout: 5000 };

export async function checkExpiredScreen(page: Page, french: boolean): Promise<void> {
  await page.getByText(french ? expiredFr : expiredEn, { exact: true }).waitFor(deadline);
  assert.equal(await page.locator('form, st-login-screen').count(), 0);
  const notice = page.getByRole('status').filter({ hasText: french ? expiredFr : expiredEn });
  assert.equal(await notice.locator('a, button').count(), 0);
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
      await page.getByRole('link', { name: 'Première visite ? Créer mon compte', exact: true }).waitFor(deadline);
      await fixture.capture('login', width);

      await page.getByRole('link', { name: "J'ai perdu mon appareil", exact: true }).click(deadline);
      await page.getByText("Vous recevrez un code par e-mail, puis vous créerez une nouvelle clé d'accès.", { exact: true }).waitFor(deadline);
      await page.getByRole('link', { name: "Créer une nouvelle clé d'accès", exact: true }).waitFor(deadline);
      await checkFrame(page.locator('.st-alert--info'));
      await fixture.capture('lost-device', width);

      await page.goto('/auth/login?continue=expired&returnUrl=https%3A%2F%2Fexample.com%2Funsafe');
      await checkExpiredScreen(page, true);
      assert.equal(fixture.counts()[1], 0);
      await fixture.capture('expired-login', width);

      fixture.reset();
      await page.goto('/auth/register?continue=active');
      await page.getByRole('heading', { name: 'Créer mon compte', exact: true }).waitFor(deadline);
      await page.getByText("Un code par e-mail, puis une clé d'accès.", { exact: true }).waitFor(deadline);
      await checkHeight(page.getByRole('button', { name: 'Obtenir un code', exact: true }), width === 390 ? 44 : 36);
      await fixture.capture('registration-start', width);
      await verifyEmail(page);
      await checkFrame(page.locator('.st-alert--info'));
      await fixture.capture('code-verified', width);

      fixture.expire();
      await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
      await page.getByRole('button', { name: 'Création de la clé…', exact: true }).waitFor(deadline);
      await fixture.capture('last-step', width);
      fixture.release();
      await checkExpiredScreen(page, true);
      assert.equal((await page.getByRole('status').filter({ hasText: expiredFr }).locator('p').first().innerText()), createdFr);
      assert.deepEqual(fixture.counts(), [2, 0]);
      await fixture.capture('expired-after-registration', width);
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
    await page.getByText('Connexion impossible pour le moment. Réessayez dans quelques minutes.', { exact: true }).waitFor(deadline);
    assert.equal(new URL(page.url()).pathname, '/auth/login');

    fixture.reset('unsafe');
    await page.goto('/auth/register?continue=active');
    await verifyEmail(page);
    await page.getByRole('button', { name: createFr, exact: true }).click(deadline);
    await page.getByText('Connexion impossible pour le moment. Réessayez dans quelques minutes.', { exact: true }).waitFor(deadline);
    assert.equal(await page.getByText(createdFr, { exact: true }).count(), 1);

    fixture.reset();
    await page.goto('/auth/login?continue=fresh');
    await page.waitForURL('**/auth/oauth/consent?state=fixture', deadline);
    await page.getByRole('button', { name: 'Autoriser', exact: true }).waitFor(deadline);
    assert.deepEqual(fixture.counts(), [2, 1]);

    await page.goto('/auth/register?unsupported=1');
    await page.getByText("Ce navigateur ne gère pas les clés d'accès. Ouvrez le lien dans Chrome, Edge, Firefox ou Safari, à jour.", { exact: true }).waitFor(deadline);
    await checkFrame(page.locator('.st-alert--error'));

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
    console.log('AUTH WORDS SMOKE PASS: 15 capture states and 9 additional browser cases');
  });
}
