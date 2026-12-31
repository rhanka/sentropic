import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createOidcSession, DuplicateCookieError } from '../server/adapters/oidc.ts';
import { LOGOUT_DONE_PATH, OAUTH_CALLBACK_PATH, type OidcSessionPort } from '../server/ports.ts';
import { AUTHORIZE, END_SESSION, startFakeIdp } from './fixtures/v0/oidc.ts';

const SITE = 'https://pages.sent-tech.ca';
const PREAUTH = '__Host-pages_preauth';
const RETURN = '__Host-pages_return';
const SESSION = '__Host-pages_session';
const SESSION_SECONDS = 168 * 60 * 60;
const RETURN_SECONDS = 2 * 60 * 60;

function request(url: string | URL, cookies?: string) {
  return new Request(new URL(url, SITE), { headers: cookies ? { Cookie: cookies } : undefined });
}

function browserRequest(url: string | URL, cookies?: string) {
  return new Request(new URL(url, SITE), { headers: { ...(cookies ? { Cookie: cookies } : {}),
    'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' } });
}

function cookiePair(response: Response, name: string, maxAge: number) {
  const matches = response.headers.getSetCookie().filter((cookie) => cookie.startsWith(`${name}=`));
  assert.equal(matches.length, 1);
  const [pair, ...attributes] = matches[0].split('; ');
  assert.deepEqual(new Set(attributes), new Set(['Secure', 'HttpOnly', 'Path=/', 'SameSite=Lax', `Max-Age=${maxAge}`]));
  assert.equal(pair.length > name.length + 1, maxAge > 0);
  return pair;
}

async function setup(t: TestContext, claimsSupported?: string[]) {
  const idp = await startFakeIdp(t, SITE, 0, claimsSupported);
  const sessionEncryptionKey = randomBytes(32);
  let time = Math.floor(Date.now() / 1000) * 1000;
  const recreate = (overrides?: Partial<Parameters<typeof createOidcSession>[0]>) => createOidcSession({
    siteOrigin: SITE, issuer: idp.issuer, sessionEncryptionKey, adminEmails: 'other@example.test, ADMIN@example.test ',
    now: () => time, ...overrides,
  });
  const adapter = recreate();

  async function start(returnTo = '/', token?: Parameters<typeof idp.authorize>[1], auth = adapter, cookies?: string) {
    const login = new URL('/auth/login', SITE);
    login.searchParams.set('return_to', returnTo);
    const response = await auth.login(request(login, cookies));
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const preauth = cookiePair(response, PREAUTH, 600);
    const returnCookie = cookiePair(response, RETURN, RETURN_SECONDS);
    const authorize = new URL(response.headers.get('location')!);
    assert.equal(authorize.origin, idp.issuer);
    assert.equal(authorize.pathname, AUTHORIZE);
    const callback = await idp.authorize(authorize, token);
    return { preauth, returnCookie, callback };
  }

  return { idp, adapter, recreate, start, sessionEncryptionKey, now: () => time, advance: (seconds: number) => { time += 1000 * seconds; } };
}

async function assertBrowserRedirect(adapter: OidcSessionPort, callback: Request, location: string) {
  const response = await adapter.callback(callback);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), location);
  assert.equal(response.headers.getSetCookie()
    .some((entry) => entry.startsWith(`${SESSION}=`) && !entry.includes('Max-Age=0')), false);
  return response;
}

async function assertInvalidCallback(adapter: OidcSessionPort, callback: Request) {
  const response = await adapter.callback(callback);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { code: 'invalid_callback' });
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.getSetCookie().length, 1);
  cookiePair(response, PREAUTH, 0);
}

test('should establish a session across adapter instances when the public PKCE flow succeeds', async (t) => {
  const { idp, start, recreate, now } = await setup(t);
  const returnTo = '/p/42?q=plans%20et%20%C3%A9tudes#notes';
  const { preauth, callback } = await start(returnTo);
  assert.equal(callback.origin, SITE);
  assert.equal(callback.pathname, OAUTH_CALLBACK_PATH);
  const response = await recreate().callback(request(callback, `other=1; ${preauth}`));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), returnTo);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.getSetCookie().length, 2);
  cookiePair(response, PREAUTH, 0);
  const session = cookiePair(response, SESSION, SESSION_SECONDS);
  assert.equal(idp.tokenRequests, 1);
  assert.deepEqual(await recreate().session(request('/auth/me', session)), {
    iss: idp.issuer, sub: 'account-42', email: 'Admin@Example.test', emailVerified: true,
    name: 'Pages Tester', exp: now() / 1000 + SESSION_SECONDS, admin: true,
  });
  await assertInvalidCallback(recreate(), request(callback, preauth));
});

test('should derive artifact scopes from a verified session or a Pages-audience bearer', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, callback } = await start();
  const cookie = cookiePair(await adapter.callback(request(callback, preauth)), SESSION, SESSION_SECONDS);
  assert.deepEqual((await adapter.artifactsActor(request('/api', cookie)))?.scopes,
    ['pages:artifacts:read', 'pages:artifacts:write']);
  const bearer = (token: string) => new Request(new URL('/api', SITE), { headers: {
    Cookie: cookie, Authorization: `Bearer ${token}`,
  } });
  const actor = await adapter.artifactsActor(bearer(await idp.accessToken({ admin: true })));
  assert.equal(actor?.iss, idp.issuer);
  assert.equal(actor?.sub, 'account-42');
  assert.equal(actor?.admin, false);
  assert.deepEqual(actor?.scopes, ['pages:artifacts:read']);
  for (const claims of [{ aud: 'other-app' }, { exp: 1 }, { nonce: 'id-token' }, { account_status: 'disabled' }]) {
    assert.equal(await adapter.artifactsActor(bearer(await idp.accessToken(claims))), null);
  }
});

test('should open previous-key sessions and pending logins while sealing with the current key', async (t) => {
  const { adapter, recreate, start, sessionEncryptionKey, advance } = await setup(t);
  const first = await start();
  const signedIn = await adapter.callback(request(first.callback, first.preauth));
  const previousSession = request('/auth/me', cookiePair(signedIn, SESSION, SESSION_SECONDS));
  const pending = await start('/p/42');
  const currentKey = randomBytes(32);
  const currentOnly = recreate({ sessionEncryptionKey: currentKey });
  const rotated = recreate({
    sessionEncryptionKey: currentKey,
    previousSessionEncryptionKey: sessionEncryptionKey,
  });
  assert.equal(await currentOnly.session(previousSession), null);
  assert.equal((await rotated.session(previousSession))?.sub, 'account-42');
  await assertInvalidCallback(currentOnly, request(pending.callback, pending.preauth));
  const resumed = await rotated.callback(request(pending.callback, pending.preauth));
  assert.equal(resumed.headers.get('location'), '/p/42');
  const newSession = request('/auth/me', cookiePair(resumed, SESSION, SESSION_SECONDS));
  assert.equal((await currentOnly.session(newSession))?.sub, 'account-42');
  assert.equal(await adapter.session(newSession), null);

  const newLogin = await start('/', undefined, rotated);
  await assertInvalidCallback(adapter, request(newLogin.callback, newLogin.preauth));
  assert.equal((await currentOnly.callback(request(newLogin.callback, newLogin.preauth))).status, 302);
  advance(SESSION_SECONDS);
  assert.equal(await rotated.session(previousSession), null);
  assert.throws(() => recreate({ previousSessionEncryptionKey: new Uint8Array(31) }), /must be 32 bytes/);
});

test('should reject the callback before exchanging a code when state or response issuer is invalid', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, callback } = await start();
  for (const [param, value] of [['state', 'wrong-state'], ['iss', 'https://other.example']] as const) {
    const changed = new URL(callback);
    changed.searchParams.set(param, value);
    await assertInvalidCallback(adapter, request(changed, preauth));
  }
  await assertInvalidCallback(adapter, request(callback));
  const ambiguous = new URL(callback);
  ambiguous.searchParams.append('state', callback.searchParams.get('state')!);
  await assertInvalidCallback(adapter, request(ambiguous, preauth));
  assert.equal(idp.tokenRequests, 0);
});

test('should reject callback tokens with a bad signature or invalid claims', async (t) => {
  const { adapter, start } = await setup(t);
  for (const token of [
    { wrongSignature: true },
    { claims: { iss: 'https://other.example' } },
    { claims: { aud: 'other-client' } },
    { claims: { exp: 1 } },
    { claims: { exp: undefined } },
    { claims: { nonce: 'wrong-nonce' } },
    { claims: { sub: '' } },
  ]) {
    const { preauth, callback } = await start('/', token);
    await assertInvalidCallback(adapter, request(callback, preauth));
  }
});

test('should require the approval claim when the issuer advertises it', async (t) => {
  const { adapter, start } = await setup(t, ['account_status']);
  for (const account_status of [undefined, 'pending_admin_approval', 'disabled', 'active']) {
    const { preauth, callback } = await start('/', { claims: { account_status } });
    const response = await adapter.callback(request(callback, preauth));
    if (account_status === 'active') {
      assert.equal(response.status, 302);
      cookiePair(response, SESSION, SESSION_SECONDS);
    } else {
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { code: 'account_not_approved' });
      assert.equal(response.headers.getSetCookie().length, 1);
    }
  }
});

test('should reject swapped cookies and cookies with truncated GCM tags', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, callback } = await start();
  const signedIn = await adapter.callback(request(callback, preauth));
  const session = cookiePair(signedIn, SESSION, SESSION_SECONDS);
  const pending = await start();
  const truncateTag = (pair: string) => {
    const [name, value] = pair.split('=');
    const bytes = Buffer.from(value, 'base64url');
    return `${name}=${bytes.subarray(0, -4).toString('base64url')}`;
  };
  assert.equal(await adapter.session(request('/auth/me', preauth.replace(PREAUTH, SESSION))), null);
  assert.equal(await adapter.session(request('/auth/me', truncateTag(session))), null);
  await assertInvalidCallback(adapter, request(pending.callback, session.replace(SESSION, PREAUTH)));
  await assertInvalidCallback(adapter, request(pending.callback, truncateTag(pending.preauth)));
  assert.equal(idp.tokenRequests, 1);
});

test('should reject cookies copied to a different site origin even with the same encryption key', async (t) => {
  const { adapter, idp, recreate, start } = await setup(t);
  const { preauth, callback } = await start();
  const otherSite = 'https://preprod.pages.sent-tech.ca';
  const wrongOrigin = recreate({ siteOrigin: otherSite });
  await assertInvalidCallback(wrongOrigin, request(new URL(callback.pathname + callback.search, otherSite), preauth));
  assert.equal(idp.tokenRequests, 0);
  const signedIn = await adapter.callback(request(callback, preauth));
  const session = cookiePair(signedIn, SESSION, SESSION_SECONDS);
  assert.equal(await wrongOrigin.session(request(new URL('/auth/me', otherSite), session)), null);
});

test('should fall back to the site root when return_to could escape the site', async (t) => {
  const { adapter, start } = await setup(t);
  for (const path of [
    'https://evil.test/', `${SITE}/p/42`, '//evil.test/', '/\\evil.test/', '/\tevil.test/',
    '/\n/evil.test/', '/\u0000bad', '/%2fevil.test/', '/%5cevil.test/', '/%00bad', '/.//evil.test/',
    '/%2e%2e//evil.test/', 'p/42', '/' + 'a'.repeat(512),
  ]) {
    const { preauth, callback } = await start(path);
    const response = await adapter.callback(request(callback, preauth));
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('location'), '/', path);
  }
  const longest = '/' + 'a'.repeat(511);
  const longestStart = await start(longest);
  assert.equal((await adapter.callback(request(longestStart.callback, longestStart.preauth))).headers.get('location'), longest);
});

test('should compute admin from the current allowlist and a verified email', async (t) => {
  const { adapter, recreate, start } = await setup(t);
  for (const [emailVerified, admin] of [[true, true], [false, false], ['true', false]] as const) {
    const { preauth, callback } = await start('/', { claims: { email_verified: emailVerified } });
    const response = await adapter.callback(request(callback, preauth));
    const session = cookiePair(response, SESSION, SESSION_SECONDS);
    const me = request('/auth/me', session);
    assert.equal((await adapter.session(me))?.admin, admin);
    assert.equal((await recreate({ adminEmails: 'other@example.test' }).session(me))?.admin, false);
  }
});

test('should recognize canonically equivalent verified admin emails', async (t) => {
  const { start, recreate } = await setup(t);
  const adapter = recreate({ adminEmails: ' ÉLISE@BÜCHER.example ' });
  const { preauth, callback } = await start('/', {
    claims: { email: 'E\u0301lise@xn--bcher-kva.example', email_verified: true },
  }, adapter);
  const response = await adapter.callback(request(callback, preauth));
  const me = request('/auth/me', cookiePair(response, SESSION, SESSION_SECONDS));
  assert.equal((await adapter.session(me))?.admin, true);
  assert.equal((await recreate({ adminEmails: 'élise@bücher.example/path' }).session(me))?.admin, false);
});

test('should reject a duplicate Pages cookie on auth routes and session lookup', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, callback } = await start();
  const duplicate = `${preauth}; ${PREAUTH}=other`;
  const headers = new Headers({ Origin: SITE, 'Sec-Fetch-Site': 'same-origin' });
  headers.append('Cookie', `${SESSION}=first`);
  headers.append('Cookie', `${SESSION}=second`);
  for (const response of [
    await adapter.login(request('/auth/login', duplicate)),
    await adapter.callback(request(callback, duplicate)),
    await adapter.logout(new Request(`${SITE}/auth/logout`, { method: 'POST', headers })),
    await adapter.logoutDone(request(LOGOUT_DONE_PATH, duplicate)),
  ]) {
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: 'duplicate_cookie' });
  }
  await assert.rejects(adapter.session(new Request(`${SITE}/auth/me`, { headers })), (error: unknown) => {
    assert.ok(error instanceof DuplicateCookieError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'duplicate_cookie');
    return true;
  });
  assert.equal(idp.tokenRequests, 0);
});

test('should ignore a duplicate cookie of another site', async (t) => {
  const { adapter, start } = await setup(t);
  const { preauth, callback } = await start();
  const foreign = 'other=first; other=second';
  const signed = await adapter.callback(request(callback, `${foreign}; ${preauth}`));
  assert.equal(signed.status, 302);
  const session = cookiePair(signed, SESSION, SESSION_SECONDS);
  assert.ok(await adapter.session(request('/auth/me', `${session}; ${foreign}`)));
  await assert.rejects(adapter.session(request('/auth/me', `${session}; ${foreign}; ${SESSION}=second`)), DuplicateCookieError);
});

test('should expire sealed cookies after their respective lifetimes', async (t) => {
  const { adapter, idp, advance, start } = await setup(t);
  const { preauth, callback } = await start();
  const session = cookiePair(await adapter.callback(request(callback, preauth)), SESSION, SESSION_SECONDS);
  const pending = await start();
  advance(600);
  await assertInvalidCallback(adapter, request(pending.callback, pending.preauth));
  assert.equal(idp.tokenRequests, 1);
  const me = request('/auth/me', session);
  advance(SESSION_SECONDS - 601);
  assert.ok(await adapter.session(me));
  advance(1);
  assert.equal(await adapter.session(me), null);
});

test('should clear the session and return the registered IdP logout URL for a same-origin POST', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, callback } = await start();
  const session = cookiePair(await adapter.callback(request(callback, preauth)), SESSION, SESSION_SECONDS);
  const endpoint = `${SITE}/auth/logout`;
  const get = await adapter.logout(request(endpoint, session));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  for (const [origin, fetchSite] of [['https://other.example', 'same-origin'], [SITE, 'same-site'], [SITE, null], [null, 'same-origin']]) {
    const headers = new Headers({ Cookie: session });
    if (origin) headers.set('Origin', origin);
    if (fetchSite) headers.set('Sec-Fetch-Site', fetchSite);
    const forbidden = await adapter.logout(new Request(endpoint, { method: 'POST', headers }));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.getSetCookie().length, 0);
  }
  const response = await adapter.logout(new Request(endpoint, {
    method: 'POST', headers: { Cookie: session, Origin: SITE, 'Sec-Fetch-Site': 'same-origin' },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('location'), null);
  const cleared = cookiePair(response, SESSION, 0);
  cookiePair(response, RETURN, 0);
  assert.equal(await adapter.session(request('/auth/me', cleared)), null);
  const expectedUrl = new URL(END_SESSION, idp.issuer);
  expectedUrl.search = new URLSearchParams({ client_id: 'pages', post_logout_redirect_uri: SITE + LOGOUT_DONE_PATH }).toString();
  assert.deepEqual(await response.json(), { url: expectedUrl.href });
  const logout = await fetch(expectedUrl, { redirect: 'manual' });
  assert.equal(logout.status, 302);
  const done = await adapter.logoutDone(request(logout.headers.get('location')!));
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/');
});

test('should send a browser back to the sealed page when the preauth expired, without exchanging', async (t) => {
  const { adapter, idp, start, advance } = await setup(t);
  const loop = await start(`${OAUTH_CALLBACK_PATH}?code=old&state=old`);
  advance(601);
  await assertBrowserRedirect(adapter, browserRequest(loop.callback, `${loop.preauth}; ${loop.returnCookie}`), '/');
  const { preauth, returnCookie, callback } = await start('/p/42');
  advance(601);
  const both = `${preauth}; ${returnCookie}`;
  await assertInvalidCallback(adapter, request(callback, both));
  await assertBrowserRedirect(adapter, browserRequest(callback, both), '/p/42');
  assert.equal(idp.tokenRequests, 0);
  advance(RETURN_SECONDS);
  await assertBrowserRedirect(adapter, browserRequest(callback, returnCookie), '/');
  assert.equal(idp.tokenRequests, 0);
});

test('should send a browser on a second callback landing to the sealed page or the root', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, returnCookie, callback } = await start('/p/42');
  const signedIn = await adapter.callback(request(callback, preauth));
  assert.equal(signedIn.status, 302);
  const session = cookiePair(signedIn, SESSION, SESSION_SECONDS);
  assert.equal(idp.tokenRequests, 1);
  // A browser reload sends no preauth (cleared on success) but keeps the return cookie.
  await assertBrowserRedirect(adapter, browserRequest(callback, returnCookie), '/p/42');
  await assertBrowserRedirect(adapter, browserRequest(callback), '/');
  await assertBrowserRedirect(adapter, browserRequest(callback, `${RETURN}=AAAA`), '/');
  assert.equal(idp.tokenRequests, 1);
  assert.equal((await adapter.session(request('/auth/me', session)))?.sub, 'account-42');
});

test('should not exchange a forged callback carrying another browser state', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const victim = await start('/p/42');
  const attacker = await start('/p/attacker-page');
  const forged = new URL(attacker.callback);
  forged.searchParams.set('return_to', 'https://evil.test/');
  forged.searchParams.set('redirect_uri', 'https://evil.test/');
  const victimCookies = `${victim.preauth}; ${victim.returnCookie}`;
  await assertInvalidCallback(adapter, request(forged, victimCookies));
  await assertBrowserRedirect(adapter, browserRequest(forged, victimCookies), '/');
  const badIss = new URL(victim.callback);
  badIss.searchParams.set('iss', 'https://other.example');
  await assertInvalidCallback(adapter, browserRequest(badIss, victimCookies));
  assert.equal(idp.tokenRequests, 0);
});

test('should keep each tab page when two sign-ins end in the other order', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const first = await start('/p/first');
  const second = await start('/p/second', undefined, adapter, first.returnCookie);
  const signedIn = await adapter.callback(request(second.callback, `${second.preauth}; ${second.returnCookie}`));
  assert.equal(signedIn.status, 302);
  assert.equal(signedIn.headers.get('location'), '/p/second');
  assert.equal(idp.tokenRequests, 1);
  await assertBrowserRedirect(adapter, browserRequest(first.callback, second.returnCookie), '/p/first');
  await assertBrowserRedirect(adapter, browserRequest(second.callback, second.returnCookie), '/p/second');
  assert.equal(idp.tokenRequests, 1);
});

test('should keep only the three latest saved pages', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const first = await start('/p/one');
  const second = await start('/p/two', undefined, adapter, first.returnCookie);
  const third = await start('/p/three', undefined, adapter, second.returnCookie);
  const fourth = await start('/p/four', undefined, adapter, third.returnCookie);
  await assertBrowserRedirect(adapter, browserRequest(first.callback, fourth.returnCookie), '/');
  await assertBrowserRedirect(adapter, browserRequest(fourth.callback, fourth.returnCookie), '/p/four');
  assert.equal(idp.tokenRequests, 0);
});

test('should send a refused sign-in to the root without exchanging a code', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { preauth, returnCookie, callback } = await start('/p/42');
  const refused = new URL(callback);
  refused.searchParams.set('error', 'access_denied');
  await assertBrowserRedirect(adapter, request(refused, preauth), '/');
  await assertBrowserRedirect(adapter, browserRequest(refused, returnCookie), '/');
  assert.equal(idp.tokenRequests, 0);
});

test('should redirect a late landing without Sec-Fetch-Dest when HTML is accepted', async (t) => {
  const { adapter, idp, start } = await setup(t);
  const { returnCookie, callback } = await start('/p/42');
  const html = new Request(callback, { headers: { Cookie: returnCookie, Accept: 'text/html,application/xhtml+xml' } });
  await assertBrowserRedirect(adapter, html, '/p/42');
  const json = new Request(callback, { headers: { Cookie: returnCookie, Accept: 'application/json' } });
  await assertInvalidCallback(adapter, json);
  assert.equal(idp.tokenRequests, 0);
});
