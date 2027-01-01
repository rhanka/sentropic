import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { liveBrowser } from '../fixtures/live/chromium.ts';
import { liveRuntime } from '../fixtures/live/runtime.ts';
import { createIssuer } from './issuer.ts';
import { checkLogin } from './login-check.mjs';
import './language.browser.ts';
import './one-passkey.browser.ts';
import './open.browser.ts';
import './grid.browser.ts';
import './phone.browser.ts';
import './phone-share.browser.ts';
import './pane.browser.ts';
import './terminal.browser.ts';
import './unlock.browser.ts';
import './kept.browser.ts';

test('Remote redirects to the strict-CSP issuer login screen', async (t) => {
  const { publicPort, config } = await liveRuntime(t);
  const remote = 'http://127.0.0.1:' + publicPort;
  const root = await fetch(remote, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/auth/login');
  assert.equal(root.headers.get('content-security-policy'),
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss://preprod.remote.sent-tech.ca; frame-ancestors 'none'; manifest-src 'self'");
  const login = await fetch(remote + '/auth/login', { redirect: 'manual' });
  assert.equal(login.status, 302);
  const authorize = new URL(login.headers.get('location')!);
  assert.equal(authorize.origin, new URL(config.base.oidcIssuer).origin);
  const issuer = 'http://127.0.0.1:6011';
  const server = createServer(createIssuer({
    origin: config.base.publicOrigin, issuer, redirectUri: config.base.oidcRedirectUri,
    clientId: config.base.oidcClientId, clientSecret: '', tenantId: config.tenantId,
    meshId: config.base.meshId, ownerUserId: config.ownerUserId, nodeId: config.nodeId,
  }, () => {}, remote));
  await new Promise<void>((resolve) => server.listen(6011, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  try {
    await checkLogin(browser, issuer + '/api/v1/auth/oauth/authorize' + authorize.search, '/shots');
  } finally {
    await browser.close();
  }
});

test('the existing stop control works after reloading during a session store outage', async (t) => {
  let unavailable = false;
  const { page, origin } = await liveBrowser(t, {
    sessionRevocationStore: {
      async isRevoked() {
        if (unavailable) throw new Error('revocation database unavailable');
        return false;
      },
      async revoke() { throw new Error('revocation database unavailable'); },
    },
  }, 'en-US');
  unavailable = true;
  const probe = page.waitForResponse(origin + '/auth/session');
  assert.equal((await page.reload())?.status(), 200);
  assert.equal((await (await probe).json()).verified, false);
  const statuses = await page.evaluate(async () => Promise.all([
    '/api/v1/enrollment/site-connection', '/api/v1/chat/sessions/s1/bootstrap', '/api/v1/chat/sessions/s1/stream',
  ].map(async (route) => (await fetch(route)).status)));
  assert.deepEqual(statuses, [503, 503, 503]);

  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect Remote', exact: true }).click();
  const posted = page.waitForResponse(origin + '/api/v1/kill');
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  const stop = await posted;
  assert.equal(stop.request().method(), 'POST');
  assert.equal(stop.status(), 200);
  const { fenced, persisted } = await stop.json();
  assert.deepEqual({ fenced, persisted }, { fenced: true, persisted: true });
});

test('a failed sign-out keeps the existing menu open for a retry despite the socket closing', async (t) => {
  let unavailable = true;
  const revoked = new Set<string>();
  const { page, context, origin, live, restart } = await liveBrowser(t, {
    sessionRevocationStore: {
      async isRevoked(id) { return revoked.has(id); },
      async revoke(id) {
        if (unavailable) throw new Error('revocation database unavailable');
        revoked.add(id);
      },
    },
  }, 'en-US');
  // Keep the real probe response pending in the page until the POST answers.
  await page.addInitScript(() => {
    const fetchFromSite = window.fetch.bind(window);
    let logout: Promise<Response> | undefined;
    window.fetch = async (input, init) => {
      if (input === '/auth/logout') return logout = fetchFromSite(input, init);
      const response = await fetchFromSite(input, init);
      if (input === '/auth/session' && response.status === 401) await logout;
      return response;
    };
  });
  // The first page may open its own socket late: only the one of the reloaded page counts here.
  let reloaded = false;
  page.once('framenavigated', () => { reloaded = true; });
  const socket = page.waitForEvent('websocket', { predicate: (ws) => reloaded && ws.url().endsWith('/ws/v1') });
  const closed = socket.then((ws) => ws.waitForEvent('close'));
  await page.reload();
  await socket;
  const sessionUrl = origin + '/auth/session';
  const logoutUrl = origin + '/auth/logout';
  const loginUrl = origin + '/auth/login';
  const failure = page.getByRole('alert').filter({ hasText: /^Sign-out failed\. Try again\.$/u });
  const leave = page.getByRole('button', { name: 'Sign out', exact: true });
  await page.getByRole('button', { name: 'Account', exact: true }).click();

  const logout = page.waitForResponse(logoutUrl);
  const probe = page.waitForResponse(sessionUrl);
  const login = page.waitForRequest((request) => request.url() === loginUrl && request.isNavigationRequest());
  await leave.click();
  assert.equal((await logout).status(), 503);
  await closed;
  assert.equal((await probe).status(), 401);
  const outcome = await Promise.race([
    login.then(() => '/auth/login'),
    failure.waitFor({ state: 'visible' }).then(async () => {
      // Flush the probe before checking for navigation, even if the menu rendered first.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return new URL(page.url()).pathname;
    }),
  ]);
  const cookie = (await context.cookies(origin)).find(({ name }) => name === live.config.cookieName);
  assert.ok(cookie, 'the 503 leaves the browser cookie in place');
  const replacement = await restart();
  const retained = await replacement.request('/auth/session', {
    headers: { cookie: `${cookie.name}=${cookie.value}` },
  });
  assert.equal(retained.status, 200, 'the browser cookie still authenticates after a restart');
  assert.equal(outcome, '/', 'the failed logout must keep the shell open');
  assert.equal(await failure.isVisible(), true);

  unavailable = false;
  const retry = page.waitForResponse(logoutUrl);
  await leave.click();
  assert.equal((await retry).status(), 303);
  await login;
  assert.equal((await context.cookies(origin)).some(({ name }) => name === live.config.cookieName), false);
});
