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
    // No workstation behind these routes: older turns are refused, as when no conversation is live.
    older: async () => 'not-live',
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

test('an authorized history GET is answered, never a 500', async () => {
  const { app } = setup();
  const response = await app.request(path + 'history', { headers });
  assert.deepEqual([response.status, (await response.json()).reason], [409, 'not-live']);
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

import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import { attachment, controlled, scenario, terminal } from '../fixtures/broker/scenario.ts';
import { chatStream } from '../../src/server/chat-stream.ts';

test('a real broker watch feeds bootstrap and the stream, then revocation purges the projection', async t => {
  const { service, clock, node, browser } = scenario(t);
  const host = node(), tab = await browser();
  host.catalogue();
  tab.open(9);
  const ch = host.socket.last('term.open').ch;
  host.opened(ch);
  const ref = tab.socket.last('term.opened').chatViewRef;
  const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  const app = new Hono();
  mountChatRoutes(app, {
    origin, now: clock.now, views: service.chatViews, verifyOwnerSession: async () => owner,
    resolveChatView: service.resolveChatView, start: service.startChat, stream: reader => chatStream(reader, clock),
    older: service.olderChat, moved: service.chatMoved,
  });
  const get = (action: string, extra = {}) => app.request(path + action, { headers: { 'X-Remote-View': ref, ...extra } });
  const bootstrap = await (await get('bootstrap')).json();
  assert.equal(bootstrap.reason, 'connecting');
  const older = await get('history');
  // These rows carry no share revision: the workstation reads none of its conversation.
  assert.deepEqual([older.status, (await older.json()).reason], [403, 'forbidden'], 'no older turn without a share of the right shape');
  assert.equal(host.socket.last('x-sx-watch').producer, null);
  const view = service.resolveChatView(owner, ref)!;
  const feed = service.chatViews.get(view)!;
  const response = await get('stream', { 'Last-Event-ID': bootstrap.cursor });
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /stream_ready/);
  for (const source of sxWireVectors().nodeToApp) {
    const event = { ...source, sid: terminal.sid, ch };
    host.receive(event, trunkRecordJcsBytes(event).length);
    const frame = new TextDecoder().decode((await reader.read()).value);
    assert.ok(frame.startsWith('event: ' + source.kind + '\n'));
  }
  const snapshot = await (await get('bootstrap')).json();
  assert.equal(snapshot.reason, 'live');
  assert.equal(snapshot.events[1].data.message.content, '  hé 🌐\n');
  const tail = reader.read();
  service.revokeShare(terminal.sid);
  assert.equal((await tail).done, true);
  assert.equal(service.chatViews.get(view), undefined);
  assert.deepEqual(feed.store.entries(0), []);
  assert.equal((await get('bootstrap')).status, 403);
});

test('a controlled qualified request issues no approval alias, before or after releasing control', async t => {
  const s = scenario(t);
  const { node, browser, ch } = await controlled(s);
  const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  const view = s.service.resolveChatView(owner, browser.socket.last('term.opened').chatViewRef)!;
  const { feed } = s.service.chatViews.open(owner, view, 0)!;
  assert.ok(s.service.startChat(owner, view, feed));
  const snapshot = sxWireVectors().nodeToApp[0];
  const metadata = { displayId: 'd', requestId: 'request', toolName: 'read', toolCallId: 'c',
    expiresAt: 10000, argsDigest: 'a'.repeat(64), scope: 'file', detail: 'read', target: 'sample' };
  const send = (source: object) => {
    const event = { ...snapshot, sid: terminal.sid, ch, ...source };
    node.receive(event, trunkRecordJcsBytes(event).length);
  };
  send({});
  const payload = { turnId: 'turn', sequence: 1, data: { status: 'approval_required', metadata } };
  send({ s: 1, cliSeq: 2, payload });
  const [{ entry, approvalId }] = feed.pending(0);
  assert.equal(approvalId, undefined);
  assert.equal(feed.render(entry, 0, true).data.reason, 'choices-unavailable');
  s.service.releaseAllLeases();
  assert.equal(feed.render(entry, 0, true).data.approvalId, undefined);
  assert.equal(feed.pending(0)[0].requestId, undefined);
  send({ s: 2, cliSeq: 3, payload: { ...payload, sequence: 2 } });
  assert.equal(feed.pending(0)[0].approvalId, undefined);
  assert.equal(feed.closed, false);
});

test('parked resume uses the last applied cursor, erases old content and starts without authority', async t => {
  const s = scenario(t);
  const { node, browser, ch } = await controlled(s);
  const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  function open(tab: typeof browser, cursor?: string) {
    const ref = tab.socket.last('term.opened').chatViewRef;
    const view = s.service.resolveChatView(owner, ref)!;
    const result = s.service.chatViews.open(owner, view, 0, cursor)!;
    assert.ok(s.service.startChat(owner, view, result.feed));
    return result;
  }
  const { feed } = open(browser);
  for (const source of sxWireVectors().nodeToApp.slice(0, 4)) {
    const event = { ...source, sid: terminal.sid, ch };
    node.receive(event, trunkRecordJcsBytes(event).length);
  }
  const cursor = feed.store.entries(0)[2].cursor;
  browser.drop();
  assert.equal(feed.closed, true);
  assert.deepEqual(feed.snapshot(0, true), []);
  const tab = await s.browser(browser.id);
  tab.resume(7);
  node.opened(undefined, 7);
  const result = open(tab, cursor);
  assert.ok(result.continued);
  assert.notEqual(result.feed.store.head.cursor, cursor);
  assert.equal(result.feed.capabilities, undefined);
  assert.equal(node.socket.last('x-sx-watch').afterCliSeq, 3);
  assert.equal(node.socket.last('x-sx-watch').producer, 'cli');
});
