import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { mountChatRoutes } from '../../src/server/chat-routes.ts';
import { ChatViews } from '../../src/chat/views.ts';

const path = '/api/v1/chat/sessions/sid/';
const origin = 'https://remote.invalid';
const headers = { 'X-Remote-View': 'view', cookie: 'owner' };
function setup() {
  const app = new Hono();
  const view = { sid: 'sid', chatViewRef: 'view' };
  const views = new ChatViews();
  let starts = 0;
  mountChatRoutes(app, {
    origin, views, now: () => 0,
    verifyOwnerSession: async req => req.headers.get('cookie') === 'owner' ? { siteSessionId: 'owner' } : null,
    resolveChatView: (_, ref, sid) => ref === view.chatViewRef && sid === view.sid ? view : undefined,
    start: (_, __, feed) => { starts++; feed.unavailable('unsupported'); return true; },
    stream: () => new Response('stream'),
  });
  return { app, starts: () => starts };
}

test('both routes reject anonymous, cross-site and wrong-view requests without starting a watch', async () => {
  const { app, starts } = setup();
  for (const action of ['bootstrap', 'stream']) {
    for (const [extra, status] of [[{ cookie: '' }, 401], [{ cookie: 'other' }, 401],
      [{ origin: 'https://other.invalid' }, 403], [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
      [{ 'X-Remote-View': 'stale' }, 403]] as const) {
      const response = await app.request(path + action, { headers: { ...headers, ...extra } });
      assert.equal(response.status, status);
      assert.match(response.headers.get('cache-control')!, /no-store/);
    }
  }
  assert.equal(starts(), 0);
});

test('a terminal-only bootstrap is explicit and repeated GETs share one watch', async () => {
  const { app, starts } = setup();
  assert.equal((await app.request(path + 'stream', { headers })).status, 409);
  for (let i = 0; i < 2; i++) {
    const response = await app.request(path + 'bootstrap', { headers });
    assert.match(response.headers.get('cache-control')!, /no-store/);
    const body = await response.json();
    assert.equal(body.reason, 'unsupported');
    assert.deepEqual(body.events, []);
    assert.equal(body.mode, 'terminal-only');
  }
  assert.equal(starts(), 1);
  assert.equal((await app.request(path + 'messages', { method: 'POST', headers })).status, 404);
});
