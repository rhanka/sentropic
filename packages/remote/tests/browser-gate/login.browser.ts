import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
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
