// SPDX-License-Identifier: Apache-2.0

import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeJwt, SignJWT } from 'jose';
import { createGamesApp } from '../src/games/app.ts';
import type { Account, GamesData } from '../src/games/ports.ts';
import { createGamesLogin } from '../src/games/login.ts';
import { createMemoryFeedbacksStorage } from '../../../packages/cluster-mesh/src/feedbacks/memory.ts';
import { createFakeIdp, CLIENT_ID, CLIENT_SECRET, ISSUER, readSetCookie } from '../../../packages/auth-hono/tests/__fixtures__/site-login/fake-idp.ts';

const origin = 'https://games.example';
const api = '/api/games/v1';
const feedbacks = `${api}/feedbacks`;
const rating = { app: 'games', kind: 'game', id: 'example', stars: 4, text: 'Nice', version: '0.2.138' };

async function fixture(beforeFetch?: (input: RequestInfo | URL) => Promise<void>) {
  const idp = await createFakeIdp();
  const now = Date.now();
  const config = {
    tenantId: 'sentropic', publicOrigin: origin, meshId: 'games-test', issuer: ISSUER,
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, sessionKey: Buffer.alloc(32, 1),
    fetchImpl: (async (input, init) => {
      await beforeFetch?.(input);
      return idp.fetchImpl(input, init);
    }) as typeof fetch,
    now: () => now,
  };
  const login = createGamesLogin(config, now);
  const accounts = new Map<string, Account>();
  const opinions = createMemoryFeedbacksStorage();
  const data: GamesData = {
    ready: async () => {},
    find: async (userId) => accounts.get(userId) ?? null,
    declare: async (userId) => {
      const account = accounts.get(userId) ?? { id: crypto.randomUUID(), age: 'declared' };
      accounts.set(userId, account);
      return account;
    },
    erase: async (userId) => {
      const account = accounts.get(userId);
      if (!account) return;
      await opinions.eraseAccount(account.id, 'games');
      accounts.delete(userId);
    },
    hasGame: (id) => id === 'example',
    opinions: { ...opinions },
  };
  const logs: string[] = [];
  const app = createGamesApp({
    publicOrigin: origin, login, data, moderators: new Set(['owner']), log: (line) => logs.push(line),
    now: () => new Date(now),
  });
  const cookieName = '__Host-games_session';
  const preauthName = `${cookieName}_preauth`;
  const call = (path: string, cookie = '', method = 'GET', body?: unknown, requestOrigin = origin) =>
    app.request(`${origin}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Origin: requestOrigin, Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const signIn = async (subject: string, jti: string, returnTo = '/play', acr = 'urn:sentropic:loa:bearer') => {
    const start = await call(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
    equal(start.status, 302);
    const params = new URL(start.headers.get('location')!).searchParams;
    idp.nextClaims = {
      sub: subject, jti, acr, amr: ['pwd'], auth_time: Math.floor(now / 1000), nonce: params.get('nonce'),
      email: 'unused@example.test',
    };
    const callback = await call(`/auth/callback?code=fake&state=${params.get('state')}`,
      `${preauthName}=${readSetCookie(start, preauthName)}`);
    return { callback, cookie: `${cookieName}=${readSetCookie(callback, cookieName)}` };
  };
  return { accounts, app, call, config, data, logs, now, signIn };
}

it('signs in, accepts one opinion per game and isolates data between accounts', async () => {
  const { call, signIn } = await fixture();
  equal((await call(`${api}/me`)).status, 401);
  const { callback, cookie } = await signIn('alice', 'login-1');
  equal(callback.status, 303);
  equal(callback.headers.get('location'), '/play');
  const attributes = callback.headers.getSetCookie()[0]?.split('; ').slice(1);
  for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=604800']) {
    ok(attributes?.includes(attribute));
  }
  equal((await call('/auth/session', cookie)).status, 404);
  deepEqual(await (await call(`${api}/me`, cookie)).json(), { kind: null, age: 'none' });
  const rejected = await call(`${feedbacks}/rating`, cookie, 'PUT', rating);
  equal(rejected.status, 403);
  equal((await rejected.json()).code, 'adult_required');
  equal((await call(`${api}/me/age`, cookie, 'POST', { adult: false })).status, 403);
  const age = await call(`${api}/me/age`, cookie, 'POST', { adult: true, ignored: 1 });
  deepEqual(await age.json(), { kind: 'adult', age: 'declared' });
  equal(age.headers.get('cache-control'), 'no-store');
  const saved = await (await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, extra: 1 })).json();
  const replaced = await (await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, stars: 3 })).json();
  equal(replaced.reference, saved.reference);
  equal(replaced.stars, 3);
  equal(replaced.textState, 'received');
  const { cookie: bob } = await signIn('bob', 'login-2');
  const bobExport = await (await call(`${api}/me/export`, bob)).json();
  equal(bobExport.age, 'none');
  deepEqual(bobExport.opinions, []);
  deepEqual((await (await call(`${api}/me/export`, cookie)).json()).opinions, [replaced]);
  deepEqual(await (await call(`${feedbacks}/aggregates?app=games`)).json(), { items: [] });
  deepEqual(await (await call(`${feedbacks}/texts?app=games&kind=game&id=example`)).json(), { items: [], nextCursor: null });
  equal((await call(`${feedbacks}/moderation/ratings?app=games`, bob)).status, 403);
  const { cookie: owner } = await signIn('owner', 'login-3');
  deepEqual((await (await call(`${feedbacks}/moderation/ratings?app=games&version=0.2.138`, owner)).json()).items, [replaced]);
});

it('refuses foreign origins and unknown games, preserves verified age and revokes the current session', async () => {
  const { accounts, call, config, data, now, signIn } = await fixture();
  const { cookie } = await signIn('alice', 'login-1', '/play/%2f');
  const other = await signIn('alice', 'login-2', '/play//escape');
  equal(other.callback.headers.get('location'), '/');
  equal(await createGamesLogin(config, now + 1).readSession(new Request(origin, { headers: { Cookie: cookie } })), null);
  accounts.set('alice', { id: crypto.randomUUID(), age: 'verified' });
  deepEqual(await (await call(`${api}/me/age`, cookie, 'POST', { adult: true })).json(), { kind: 'adult', age: 'verified' });
  equal((await call(`${feedbacks}/rating`, cookie, 'PUT', rating, 'http://games.example')).status, 403);
  equal((await call(`${feedbacks}/rating?app=games&kind=game&id=unknown`, cookie, 'DELETE')).status, 403);
  equal((await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, unused: 'x'.repeat(8192) })).status, 413);
  equal((await call(`${feedbacks}/rating`, cookie, 'PUT', rating)).status, 200);
  const erased = await call(`${api}/me/erase`, cookie, 'POST', {});
  deepEqual(await erased.json(), { erased: true, backupsUntil: null });
  match(erased.headers.getSetCookie()[0] ?? '', /^__Host-games_session=;/);
  equal((await call(`${api}/me`, cookie)).status, 401);
  const afterErase = await (await call(`${api}/me/export`, other.cookie)).json();
  equal(afterErase.age, 'none');
  deepEqual(afterErase.opinions, []);
  equal((await call(`${api}/session/end`, other.cookie, 'POST', {})).status, 204);
  equal((await call(`${api}/session/end`, other.cookie, 'POST', {})).status, 401);
  data.ready = async () => { throw new Error('unavailable'); };
  equal((await call('/healthz')).status, 200);
  equal((await call('/readyz')).status, 503);
  equal((await call(`${feedbacks}/aggregates?app=games`)).status, 500);
});

async function whileBlocked<T>(request: T | Promise<T>): Promise<T | null> {
  const timer = new AbortController();
  try {
    return await Promise.race([request, delay(500, null, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

it('serves readiness while an age request streams its body and rejects the oversized body', async () => {
  const { app, call, signIn } = await fixture();
  const { cookie } = await signIn('alice', 'login-1');
  const reading = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 });
  const headers = { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie };
  const age = app.fetch(new Request(`${origin}${api}/me/age`, {
    method: 'POST', body, headers, duplex: 'half',
  } as RequestInit));
  await reading.promise;
  try {
    equal((await whileBlocked(call('/readyz')))?.status, 200);
  } finally {
    stream.enqueue(new Uint8Array(8_193));
    stream.close();
    equal((await age).status, 413);
  }
});

it('serves public aggregates while the callback waits for the issuer', async () => {
  const exchanging = Promise.withResolvers<void>();
  const issuer = Promise.withResolvers<void>();
  const { call, signIn } = await fixture(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/oauth/token')) return;
    exchanging.resolve();
    await issuer.promise;
  });
  const callback = signIn('alice', 'login-1');
  try {
    equal(await whileBlocked(exchanging.promise), undefined);
    equal((await whileBlocked(call(`${feedbacks}/aggregates?app=games`)))?.status, 200);
  } finally {
    issuer.resolve();
    equal((await callback).callback.status, 303);
  }
});

it('keeps closed public text reads and sign-in available during database recovery', async () => {
  const { call, data } = await fixture();
  data.ready = async () => { throw new Error('database recovery in progress'); };
  equal((await call('/readyz')).status, 503);
  equal((await call('/auth/login')).status, 302);
  const texts = await call(`${feedbacks}/texts?app=games&kind=game&id=example`);
  equal(texts.status, 200);
  deepEqual(await texts.json(), { items: [], nextCursor: null });
});

it('keeps sign-in, aggregate reads and signed-in erasure available after anonymous traffic', async () => {
  const { accounts, app, call, signIn } = await fixture();
  for (let count = 0; count < 121; count++) {
    equal((await app.request(`${origin}${api}/me/erase`, { method: 'POST' })).status, 403);
    equal((await call(`${api}/me/erase`, '', 'POST', {})).status, 401);
    equal((await call('/auth/login')).status, 302);
    equal((await call('/auth/callback')).status, 400);
  }
  for (let count = 0; count < 301; count++) {
    equal((await call(`${feedbacks}/aggregates?app=games`)).status, 200);
  }
  const { callback, cookie } = await signIn('alice', 'login-1');
  equal(callback.status, 303);
  equal((await call(`${api}/me/age`, cookie, 'POST', { adult: true })).status, 200);
  ok(accounts.has('alice'));
  equal((await call(`${api}/me/erase`, cookie, 'POST', {})).status, 200);
  equal(accounts.has('alice'), false);
});

it('limits authenticated account operations per subject after the origin check', async () => {
  const { call, signIn } = await fixture();
  const { cookie } = await signIn('alice', 'login-1');
  const sameSubject = await signIn('alice', 'login-2');
  const other = await signIn('bob', 'login-3');
  const cases = [
    [10, `${api}/me/age`, cookie, 'POST', { adult: false }, 403],
    [5, `${api}/me/export`, cookie, 'GET', undefined, 200],
    [5, `${api}/me/erase`, cookie, 'POST', null, 400],
    [10, `${api}/session/end`, cookie, 'POST', null, 400],
  ] as const;
  for (const [limit, route, session, method, body, status] of cases) {
    if (method === 'POST') {
      for (let count = 0; count < limit; count++) {
        equal((await call(route, session, method, body, 'https://elsewhere.example')).status, 403, route);
      }
    }
    for (let count = 0; count < limit; count++) equal((await call(route, session, method, body)).status, status, route);
    equal((await call(route, sameSubject.cookie, method, body)).status, 429, route);
  }
  equal((await call('/auth/logout', cookie, 'POST')).status, 429);
  equal((await call('/auth/logout', other.cookie, 'POST', undefined, 'https://elsewhere.example')).status, 403);
  equal((await call(`${api}/me/export`, other.cookie)).status, 200);
  equal((await call('/auth/logout', other.cookie, 'POST')).status, 303);
});

it('preserves the rating write budget after foreign-origin PUT and DELETE requests', async () => {
  const { call, signIn } = await fixture();
  const { cookie } = await signIn('alice', 'login-1');
  equal((await call(`${api}/me/age`, cookie, 'POST', { adult: true })).status, 200);
  for (let count = 0; count < 31; count++) {
    equal((await call(`${feedbacks}/rating`, cookie, 'PUT', rating, 'https://elsewhere.example')).status, 403);
    const query = '?app=games&kind=game&id=example';
    equal((await call(`${feedbacks}/rating${query}`, cookie, 'DELETE', undefined, 'https://elsewhere.example')).status, 403);
  }
  equal((await call(`${feedbacks}/rating`, cookie, 'PUT', rating)).status, 200);
});

it('logs only the route, error type and code for thrown request failures', async () => {
  const { call, data, logs, signIn } = await fixture();
  const { cookie } = await signIn('private-subject', 'login-1');
  equal((await call(`${api}/me/age`, cookie, 'POST', { adult: true })).status, 200);
  data.opinions.put = async () => {
    throw Object.assign(new TypeError('private-subject cookie=private-token body=private-text'), { code: 'EIO' });
  };
  equal((await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, text: 'private-text' })).status, 500);
  equal(logs.length, 1);
  match(logs[0] ?? '', /^Games request failed at .*rating \(TypeError EIO\)$/u);
  ok(!logs[0]?.includes('private-'));
});

it('logs a repeated readiness failure once until readiness recovers', async () => {
  const { call, data, logs } = await fixture();
  let down = true;
  data.ready = async () => {
    if (down) throw Object.assign(new Error('private connection string'), { code: '42501' });
  };
  equal((await call('/readyz')).status, 503);
  equal((await call('/readyz')).status, 503);
  deepEqual(logs, ['Games readiness check failed (Error 42501)']);
  down = false;
  equal((await call('/readyz')).status, 200);
  down = true;
  equal((await call('/readyz')).status, 503);
  equal(logs.length, 2);
});

it('completes sign-in with a safe redirect for a non-ASCII return target', async () => {
  const { signIn } = await fixture();
  const { callback } = await signIn('alice', 'login-1', '/jeux/€');
  equal(callback.status, 303);
  equal(callback.headers.get('location'), '/');
});

it('shows a safe page when the central passkey flow is refused', async () => {
  const { signIn } = await fixture();
  const { callback } = await signIn('alice', 'login-1', '/play', 'urn:sentropic:loa:passkey-fresh');
  equal(callback.status, 401);
  match(await callback.text(), /Back to games/u);
});

it('isolates two client registrations at the same issuer', async () => {
  const idp = await createFakeIdp();
  const sign = idp.signIdToken;
  let audience = '';
  idp.signIdToken = async (claims) => new SignJWT(decodeJwt(await sign(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: 'kid-1' })
    .setAudience(audience)
    .sign(idp.keyPair.privateKey);
  const now = Date.now();
  const site = (clientId: string, key: number) => {
    const publicOrigin = `https://${clientId}.example`;
    const login = createGamesLogin({
      tenantId: 'sentropic', meshId: clientId, publicOrigin, issuer: ISSUER, clientId,
      clientSecret: CLIENT_SECRET, sessionKey: Buffer.alloc(32, key), fetchImpl: idp.fetchImpl, now: () => now,
    }, now);
    const cookieName = '__Host-games_session';
    const preauthName = `${cookieName}_preauth`;
    const request = (path: string, cookie = '') => new Request(publicOrigin + path, { headers: { Cookie: cookie } });
    return {
      async start() {
        const response = await login.route(request('/auth/login?return_to=https%3A%2F%2Fforeign.example'));
        equal(response.status, 302);
        const params = new URL(response.headers.get('location')!).searchParams;
        equal(params.get('client_id'), clientId);
        equal(params.get('redirect_uri'), publicOrigin + '/auth/callback');
        return {
          nonce: params.get('nonce'),
          path: `/auth/callback?code=fake&state=${params.get('state')}`,
          preauth: `${preauthName}=${readSetCookie(response, preauthName)}`,
        };
      },
      finish: (path: string, cookie: string) => login.route(request(path, cookie)),
      read: (cookie: string) => login.readSession(request('/', `${cookieName}=${cookie}`)),
    };
  };
  const games = site('games', 1);
  const peer = site('peer', 2);
  for (const [client, other, ownAudience, crossedAudience] of [
    [games, peer, 'games', 'peer'], [peer, games, 'peer', 'games'],
  ] as const) {
    const pending = await client.start();
    const exchanges = idp.tokenRequests.length;
    equal((await other.finish(pending.path, pending.preauth)).status, 400);
    equal(idp.tokenRequests.length, exchanges);
    idp.nextClaims = {
      nonce: pending.nonce, acr: 'urn:sentropic:loa:bearer', amr: ['pwd'], auth_time: Math.floor(now / 1000),
    };
    audience = crossedAudience;
    equal((await client.finish(pending.path, pending.preauth)).status, 502);
    audience = ownAudience;
    const result = await client.finish(pending.path, pending.preauth);
    equal(result.status, 303);
    equal(result.headers.get('location'), '/');
    equal(idp.tokenRequests.at(-1)?.body.redirect_uri, `https://${ownAudience}.example/auth/callback`);
    const cookie = readSetCookie(result, '__Host-games_session');
    ok(cookie);
    ok(await client.read(cookie));
    equal(await other.read(cookie), null);
  }
});
