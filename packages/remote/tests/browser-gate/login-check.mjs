import assert from 'node:assert/strict';
import { join } from 'node:path';

// Observe the whole context, including the passkey popup before it closes itself.
export function watchCsp(context) {
  const violations = [];
  context.on('console', message => {
    if (/content[ -]security[ -]policy/iu.test(message.text())) violations.push(message.text());
  });
  return violations;
}

// Exercise both CSS delivery paths against the issuer that Remote redirects to.
// Use a fresh browser context so that approval never changes the candidate session.
export async function checkLogin(browser, url, directory) {
  const origin = new URL(url).origin;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const violations = watchCsp(context);
  try {
    const page = await context.newPage();
    const failures = [];
    page.on('pageerror', (error) => failures.push(error.message));
    page.on('request', (request) => {
      if (new URL(request.url()).origin !== origin) failures.push(request.url());
    });
    await page.addInitScript(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', (event) => window.violations.push(event.violatedDirective));
    });
    const screen = page.locator('st-login-screen');
    const passkey = screen.getByRole('button', { name: 'Sign in with passkey' });
    const providers = '/api/v1/auth/federation/providers';
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === providers);
    const response = await page.goto(url);
    assert.match(response.headers()['content-security-policy'], /style-src 'self';/u);
    await loaded;
    await passkey.waitFor({ timeout: 2000 });
    assert.equal(await screen.getByRole('button').count(), 1);
    assert.equal(await screen.evaluate((el) => el.shadowRoot.adoptedStyleSheets.length), 1);
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.evaluate(() => document.fonts.ready);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ caret: 'initial', path: join(directory, `remote-${colorScheme}-${width}.png`) });
      }
    }
    assert.deepEqual(await page.evaluate(() => window.violations), []);
    assert.equal(await page.locator('style, [style]').count(), 0);

    await page.addInitScript(() => { delete ShadowRoot.prototype.adoptedStyleSheets; });
    const configured = [{ id: 'github', label: 'GitHub' }];
    await page.route('**' + providers, (route) => route.fulfill({ json: { providers: configured } }));
    const css = page.waitForResponse(origin + '/assets/login.css');
    await page.reload();
    assert.equal((await css).status(), 200);
    await screen.getByRole('button', { name: 'Continue with GitHub' }).waitFor({ timeout: 2000 });
    assert.equal(await screen.getByRole('button').count(), 2);
    assert.equal(await passkey.evaluate((button) => getComputedStyle(button).minHeight), '44px');
    assert.deepEqual(await page.evaluate(() => window.violations), []);
    assert.equal(await page.locator('style, [style]').count(), 0);
    configured.push({ id: 'google', label: 'Google' });
    await page.reload();
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await google.waitFor({ timeout: 2000 });
    assert.equal(await screen.getByRole('button').count(), 3);
    const continuation = await page.locator('input[name=id]').inputValue();
    const start = origin + '/api/v1/auth/federation/google/start?continue=' + continuation;
    await page.route(start, (route) => route.fulfill({ status: 204 }));
    await Promise.all([page.waitForRequest(start), google.click()]);
    assert.deepEqual(await page.evaluate(() => window.violations), []);
    assert.deepEqual(violations, []);
    assert.deepEqual(failures, []);
  } finally {
    await context.close();
  }
}
