import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { PgSiteSessionRevocationStore, type SessionRevocationPool } from '../src/auth/site-session-revocation.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

/**
 * When the durable store is down, the library's verified logout hook
 * closes live connections and the 503 keeps the cookie for retry.
 */

class FlakyRevocationStore {
  fail = false;
  readonly revoked = new Set<string>();

  async revoke(siteSessionId: string): Promise<void> {
    if (this.fail) throw new Error('revocation store down');
    this.revoked.add(siteSessionId);
  }

  async isRevoked(siteSessionId: string): Promise<boolean> {
    if (this.fail) throw new Error('revocation store down');
    return this.revoked.has(siteSessionId);
  }
}

test('an unverified owner can load the static shell but all other Remote routes refuse admission', async (t) => {
  const store = new FlakyRevocationStore();
  const live = await liveRuntime(t, { REMOTE_UI_DIST_DIR: 'src/ui/shell' }, undefined, {
    sessionRevocationStore: store,
  });
  const normal = await live.request('/auth/session');
  assert.equal(normal.status, 200);
  const bytes = await normal.text();
  const { userId, email, tenantId, expiresAt, siteSessionId } = JSON.parse(bytes);
  assert.equal(Object.hasOwn(JSON.parse(bytes), 'verified'), false);

  store.fail = true;
  const shell = await live.request('/');
  assert.equal(shell.status, 200);
  assert.equal(await shell.text(), await readFile('src/ui/shell/index.html', 'utf8'));
  const probe = await live.request('/auth/session');
  assert.equal(probe.status, 200);
  assert.equal(probe.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await probe.json(), { userId, email, tenantId, expiresAt, verified: false });
  assert.equal((await live.request('/', { headers: { cookie: '' } })).status, 302);
  assert.equal((await live.request('/auth/session', { headers: { cookie: '' } })).status, 401);

  const refused = {
    GET: [
      '/auth/login', '/auth/callback', '/auth/logout', '/auth/step-up/blank', '/auth/step-up/done',
      '/enrolment/approve', '/enrolment/v1/profile', '/api/v1/enrollment/site-connection',
      '/api/v1/sessions', '/api/v1/chat/sessions/s1/bootstrap', '/api/v1/chat/sessions/s1/stream', '/ws/v1',
    ],
    HEAD: ['/', '/auth/session'],
    POST: [
      '/', '/auth/session', '/auth/step-up', '/auth/step-up/start', '/api/v1/reactivate', '/api/v1/quarantine/recover',
      '/api/v1/enrollment/view', '/api/v1/enrollment/start-approve', '/api/v1/enrollment/start-deny',
      '/api/v1/enrollment/approve', '/api/v1/enrollment/deny', '/api/v1/chat/sessions/s1/messages',
      '/api/v1/chat/messages/m1/approvals/a1', '/enrolment/v1/ceremony/open', '/enrolment/v1/ceremony/poll',
      '/enrolment/v1/status', '/enrolment/v1/refresh/challenge', '/enrolment/v1/refresh',
    ],
  };
  for (const [method, paths] of Object.entries(refused)) {
    for (const path of paths) {
      assert.equal((await live.request(path, { method })).status, 503, method + ' ' + path);
    }
  }
  const phone = await live.request('/api/v1/phone', { method: 'POST' });
  assert.deepEqual([phone.status, await phone.json()], [503, { code: 'unavailable' }]);
  const answers = await live.request('/api/v1/chat/sessions/s1/answers', { method: 'POST' });
  assert.deepEqual([answers.status, await answers.json()], [503, { reason: 'unavailable' }]);
  const browser = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
  t.after(() => browser.terminate());
  await assert.rejects(once(browser, 'open'), /503/u);
  assert.equal((await live.request('/api/v1/kill', {
    method: 'POST', headers: { origin: 'https://other.example' },
  })).status, 403);
  assert.equal(live.controlState.snapshot().killed, false);

  store.fail = false;
  assert.equal(await (await live.request('/auth/session')).text(), bytes, 'verified session payload is unchanged');
  store.revoked.add(siteSessionId);
  assert.equal((await live.request('/')).status, 302);
  assert.equal((await live.request('/auth/session')).status, 401);
  assert.equal((await live.request('/api/v1/kill', { method: 'POST' })).status, 401);
});

for (const [stage, failure] of [
  ['SET search_path', new Error('connection lost during SET')],
  ['revocation query', new Error('Query read timeout')],
] as const) {
  test(`revocation pool discards a client when ${stage} fails`, async () => {
    const releases: unknown[] = [];
    const query = (async (sql: string) => {
      if ((sql === 'set search_path to pg_catalog, remote, pg_temp') === (stage === 'SET search_path')) {
        throw failure;
      }
      return { rows: [], rowCount: 0, command: 'SET', oid: 0, fields: [] };
    }) as SessionRevocationPool['query'];
    const store = new PgSiteSessionRevocationStore({
      pool: { query, async connect() { return { query, release: (error) => { releases.push(error); } }; } },
    });
    await assert.rejects(store.isRevoked('test-session'), (error) => error === failure);
    assert.equal(releases.length, 1);
    assert.equal(releases[0], failure, 'pg must discard the client');
  });
}

test('store down at logout: sockets close, 503, retry persists, duplicate logout stays clean', async (t) => {
  const store = new FlakyRevocationStore();
  const live = await liveRuntime(t, {}, undefined, { sessionRevocationStore: store });
  const origin = live.config.base.publicOrigin;
  const cookieHeader = live.headers().cookie;
  assert.ok(cookieHeader, 'sign-in left a session cookie');

  const socket = new WebSocket(`ws://127.0.0.1:${live.publicPort}/ws/v1`, { headers: live.headers() });
  t.after(() => socket.terminate());
  const admitted = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5_000);
    socket.on('message', (data) => {
      try {
        if ((JSON.parse(String(data)) as { t?: string }).t === 'conn.state') {
          clearTimeout(timer);
          resolve(true);
        }
      } catch { /* not a frame */ }
    });
  });
  assert.equal(admitted, true, 'the browser connection is admitted before logout');

  store.fail = true;
  const [down] = await Promise.all([
    live.request('/auth/logout', { method: 'POST' }),
    once(socket, 'close', { signal: AbortSignal.timeout(5_000) }),
  ]);
  assert.equal(down.status, 503, 'an uncertain durable write answers 503');
  assert.match(await down.text(), /session_revocation_unavailable/u);
  assert.equal((await live.request('/')).status, 302);
  assert.equal((await live.request('/auth/session')).status, 401);
  assert.equal((await live.request('/api/v1/kill', { method: 'POST' })).status, 401,
    'local logout refuses stop even before revocation is persisted');

  store.fail = false;
  const retry = await live.request('/auth/logout', { method: 'POST' });
  assert.equal(retry.status, 303, 'the retry persists the revocation and clears the cookie');
  assert.equal(store.revoked.size, 1);

  // A duplicate request with the original cookie confirms the durable logout.
  const duplicate = await fetch(`http://127.0.0.1:${live.publicPort}/auth/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin, cookie: cookieHeader },
  });
  assert.equal(duplicate.status, 303, 'a duplicate logout of the same cookie answers cleanly');

  const session = await fetch(`http://127.0.0.1:${live.publicPort}/auth/session`, {
    headers: { origin, cookie: cookieHeader },
  });
  assert.equal(session.status, 401, 'the signed-out cookie reads no session');
});
