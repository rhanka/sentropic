import assert from 'node:assert/strict';
import { once } from 'node:events';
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
