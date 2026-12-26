import { expect, it } from 'vitest';
import { createGamesApp } from '../src/games/app.ts';
import type { Account, GamesData } from '../src/games/ports.ts';
import { createGamesLogin } from '../src/games/login.ts';
import { createMemoryFeedbacksStorage } from '../../../packages/cluster-mesh/src/feedbacks/memory.ts';
import { createFakeIdp, CLIENT_ID, CLIENT_SECRET, ISSUER, readSetCookie } from '../../../packages/auth-hono/tests/__fixtures__/site-login/fake-idp.ts';

const origin = 'https://games.example';
const api = '/api/games/v1';
const feedbacks = `${api}/feedbacks`;
const rating = { app: 'games', kind: 'game', id: 'example', stars: 4, text: 'Nice', version: '0.2.138' };

async function fixture() {
  const idp = await createFakeIdp();
  const now = Date.now();
  const config = {
    tenantId: 'sentropic', publicOrigin: origin, meshId: 'games-test', issuer: ISSUER,
    clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, sessionKey: Buffer.alloc(32, 1),
    fetchImpl: idp.fetchImpl, now: () => now,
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
    erase: async (account) => {
      await opinions.eraseAccount(account.id, 'games');
      for (const [userId, candidate] of accounts) {
        if (candidate.id === account.id) accounts.delete(userId);
      }
    },
    hasGame: (id) => id === 'example',
    opinions,
  };
  const app = createGamesApp({ publicOrigin: origin, login, data, moderators: new Set(['owner']) });
  const cookieName = '__Host-games_session';
  const preauthName = `${cookieName}_preauth`;
  const call = (path: string, cookie = '', method = 'GET', body?: unknown, requestOrigin = origin) =>
    app.request(`${origin}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Origin: requestOrigin, Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const signIn = async (subject: string, jti: string, returnTo = '/play', acr = 'urn:sentropic:loa:bearer') => {
    const start = await call(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
    expect(start.status).toBe(302);
    const params = new URL(start.headers.get('location')!).searchParams;
    idp.nextClaims = {
      sub: subject, jti, acr, amr: ['pwd'], auth_time: Math.floor(now / 1000), nonce: params.get('nonce'),
      email: 'unused@example.test',
    };
    const callback = await call(`/auth/callback?code=fake&state=${params.get('state')}`,
      `${preauthName}=${readSetCookie(start, preauthName)}`);
    return { callback, cookie: `${cookieName}=${readSetCookie(callback, cookieName)}` };
  };
  return { accounts, call, config, data, now, signIn };
}

it('signs in, accepts one opinion per game and isolates data between accounts', async () => {
  const { call, signIn } = await fixture();
  expect((await call(`${api}/me`)).status).toBe(401);
  const { callback, cookie } = await signIn('alice', 'login-1');
  expect(callback.status).toBe(303);
  expect(callback.headers.get('location')).toBe('/play');
  const attributes = callback.headers.getSetCookie()[0]?.split('; ').slice(1);
  expect(attributes).toEqual(expect.arrayContaining(['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=604800']));
  expect((await call('/auth/session', cookie)).status).toBe(404);
  expect(await (await call(`${api}/me`, cookie)).json()).toEqual({ kind: null, age: 'none' });
  const rejected = await call(`${feedbacks}/rating`, cookie, 'PUT', rating);
  expect(rejected.status).toBe(403);
  expect(await rejected.json()).toMatchObject({ code: 'adult_required' });
  expect((await call(`${api}/me/age`, cookie, 'POST', { adult: false })).status).toBe(403);
  const age = await call(`${api}/me/age`, cookie, 'POST', { adult: true, ignored: 1 });
  expect(await age.json()).toEqual({ kind: 'adult', age: 'declared' });
  expect(age.headers.get('cache-control')).toBe('no-store');
  const saved = await (await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, extra: 1 })).json();
  const replaced = await (await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, stars: 3 })).json();
  expect(replaced).toMatchObject({ reference: saved.reference, stars: 3, textState: 'received' });
  const { cookie: bob } = await signIn('bob', 'login-2');
  expect(await (await call(`${api}/me/export`, bob)).json()).toMatchObject({ age: 'none', opinions: [] });
  expect(await (await call(`${api}/me/export`, cookie)).json()).toMatchObject({ opinions: [replaced] });
  expect(await (await call(`${feedbacks}/aggregates?app=games`)).json()).toEqual({ items: [] });
  expect(await (await call(`${feedbacks}/texts?app=games&kind=game&id=example`)).json())
    .toEqual({ items: [], nextCursor: null });
  expect((await call(`${feedbacks}/moderation/ratings?app=games`, bob)).status).toBe(403);
  const { cookie: owner } = await signIn('owner', 'login-3');
  expect(await (await call(`${feedbacks}/moderation/ratings?app=games&version=0.2.138`, owner)).json())
    .toMatchObject({ items: [replaced] });
});

it('refuses foreign origins and unknown games, preserves verified age and revokes erased sessions', async () => {
  const { accounts, call, config, data, now, signIn } = await fixture();
  const { cookie } = await signIn('alice', 'login-1', '/play/%2f');
  const other = await signIn('alice', 'login-2', '/play//escape');
  expect(other.callback.headers.get('location')).toBe('/');
  expect(await createGamesLogin(config, now + 1).readSession(new Request(origin, { headers: { Cookie: cookie } }))).toBeNull();
  accounts.set('alice', { id: crypto.randomUUID(), age: 'verified' });
  expect(await (await call(`${api}/me/age`, cookie, 'POST', { adult: true })).json())
    .toEqual({ kind: 'adult', age: 'verified' });
  expect((await call(`${feedbacks}/rating`, cookie, 'PUT', rating, 'http://games.example')).status).toBe(403);
  expect((await call(`${feedbacks}/rating?app=games&kind=game&id=unknown`, cookie, 'DELETE')).status).toBe(403);
  expect((await call(`${feedbacks}/rating`, cookie, 'PUT', { ...rating, unused: 'x'.repeat(8192) })).status).toBe(413);
  expect((await call(`${feedbacks}/rating`, cookie, 'PUT', rating)).status).toBe(200);
  const erased = await call(`${api}/me/erase`, cookie, 'POST', {});
  expect(await erased.json()).toEqual({ erased: true, backupsUntil: null });
  expect(erased.headers.getSetCookie()[0]).toMatch(/^__Host-games_session=;/);
  expect((await call(`${api}/me`, cookie)).status).toBe(401);
  expect(await (await call(`${api}/me/export`, other.cookie)).json()).toMatchObject({ age: 'none', opinions: [] });
  expect((await call(`${api}/session/end`, other.cookie, 'POST', {})).status).toBe(204);
  expect((await call(`${api}/session/end`, other.cookie, 'POST', {})).status).toBe(401);
  data.ready = async () => { throw new Error('unavailable'); };
  expect((await call('/healthz')).status).toBe(200);
  expect((await call('/readyz')).status).toBe(503);
  expect((await call(`${feedbacks}/aggregates?app=games`)).status).toBe(500);
});

it('shows a safe page when the central passkey flow is refused', async () => {
  const { signIn } = await fixture();
  const { callback } = await signIn('alice', 'login-1', '/play', 'urn:sentropic:loa:passkey-fresh');
  expect(callback.status).toBe(401);
  expect(await callback.text()).toContain('Back to games');
});
