import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { ChatViews } from '../src/chat/views.ts';
import { createCommands } from '../src/chat/commands.ts';
import { VolatileCommands } from '../src/chat/reservations.ts';
import { mountChatCommands } from '../src/server/chat-command-routes.ts';
import { Clock, attachment, origin, terminal } from './fixtures/broker/scenario.ts';

const url = '/api/v1/chat/sessions/sid/messages';
const inputId = '7:8ac03eba-41d1-4541-92c7-68f1cd409b35';
const qualified = 'installed-qualified';
const message = { content: '  🛰️ été  ', clientCapabilities: { serverToolApproval: true } };
function setup() {
  const app = new Hono();
  const clock = new Clock();
  const views = new ChatViews();
  const session = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  const view = { ...attachment, ...terminal, chatViewRef: 'view', ch: 4, channelId: 'a', connectionId: 'c' };
  const feed = views.open(session, view, 0)!.feed;
  let seq = 0;
  function status(status: string, metadata: object, turnId = 'view:' + seq, sequence = 1) {
    feed.receive({ sid: view.sid, producer: 'p', cliSeq: ++seq, kind: 'status',
      payload: { turnId, sequence, data: { status, metadata } } }, clock.now());
  }
  const caps = { literalInput: qualified, readyForInput: true, revision: 1, structuredDeltas: qualified,
    permissionResponse: qualified, completePermissionContext: qualified };
  status('capabilities', caps);
  const writes: unknown[] = [];
  const store = new VolatileCommands();
  const submit = createCommands(clock, store, {
    async mutateChat(_, target, command) {
      assert.equal(target, view);
      assert.equal(command.epoch, 7);
      assert.ok(command.current());
      command.dispatch(13, () => {});
      return 202;
    },
  }, (_, __, payload, ch) => writes.push({ ...payload, ch }));
  mountChatCommands(app, {
    views, origin, submit,
    verifyOwnerSession: async req => req.headers.get('cookie') === 'owner' ? session : null,
    resolveChatView: (_, ref, sid) => ref === view.chatViewRef && (!sid || sid === view.sid) ? view : undefined,
  });
  const post = (body: unknown, extra = {}, path = url) => app.request(path, {
    method: 'POST', body: JSON.stringify(body), headers: { origin, cookie: 'owner', 'Content-Type': 'application/json',
      'X-Remote-View': view.chatViewRef, 'X-Remote-Revision': '1', 'X-Remote-Epoch': '7',
      'Idempotency-Key': inputId, ...extra },
  });
  return { writes, post, caps, status, feed, clock };
}

test('only an authenticated current tab can POST and no response is cached', async () => {
  const { post, writes } = setup();
  for (const [headers, code] of [[{ cookie: '' }, 401], [{ origin: '' }, 403], [{ origin: origin + '.other' }, 403],
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ 'X-Remote-View': 'other' }, 403],
    [{ 'Idempotency-Key': '' }, 400], [{ 'X-Remote-Epoch': '07' }, 400],
    [{ 'X-Remote-Epoch': '8' }, 409], [{ 'X-Remote-Revision': '2' }, 409]] as const) {
    const response = await post(message, headers);
    assert.equal(response.status, code);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await post(message, {}, url.replace('/sid/', '/other/'))).status, 403);
  assert.deepEqual(writes, []);
});

test('Send preserves Unicode and whitespace, returns pending and never fabricates a user echo', async () => {
  const { post, writes, feed } = setup();
  for (let i = 0; i < 2; i++) {
    const response = await post(message);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { inputId, disposition: 'pending' });
  }
  assert.equal((await post({ content: 'changed' })).status, 409);
  assert.deepEqual(writes, [{ t: 'sx.input', inputId, text: message.content, ch: 13 }]);
  assert.equal(feed.store.entries(0).length, 1);
});

test('Send rejects blank, control, ambiguous, oversized and unavailable input', async () => {
  for (const [body, code] of [[{ content: '' }, 400], [{ content: ' \n ' }, 400], [{ content: 'x\ny' }, 400],
    [{ content: 'x\u001b' }, 400], [{ content: '\ud800' }, 400], [{ ...message, sid: 'other' }, 400],
    [{ ...message, clientCapabilities: { extra: true } }, 400], [{ content: '"'.repeat(4070) }, 413],
    [{ content: '𐐀'.repeat(2048) }, 413], [{ content: 'x'.repeat(17000) }, 413]] as const) {
    const { post, writes } = setup();
    assert.equal((await post(body)).status, code);
    assert.deepEqual(writes, []);
  }
  for (const [patch, code] of [[{ literalInput: 'contract-only' }, 503], [{ readyForInput: false }, 409],
    [{ structuredDeltas: 'unavailable' }, 503]] as const) {
    const { post, status, caps, writes } = setup();
    status('capabilities', { ...caps, ...patch });
    assert.equal((await post(message)).status, code);
    assert.deepEqual(writes, []);
  }
});
const request = { displayId: 'display', requestId: 'native-alias', toolName: 'edit', toolCallId: 'call',
  argsDigest: 'a'.repeat(64), scope: 'file', expiresAt: 60_000, detail: 'Apply edit', target: 'demo' };
const approvalPath = (id: string) => '/api/v1/chat/messages/turn/approvals/' + id;
const choice = { decision: 'deny', argsDigest: request.argsDigest };

for (const decision of ['allow-once', 'allow-always', 'deny']) {
  test('bind ' + decision + ' to one complete request and consume its alias once', async () => {
    const { feed, status, post, writes } = setup();
    status('approval_required', request, 'turn');
    const approvalId = feed.pending(0)[0].approvalId!;
    assert.ok(approvalId);
    const path = approvalPath(approvalId);
    assert.equal((await post(message)).status, 409);
    const body = { ...choice, decision };
    for (let i = 0; i < 2; i++) {
      const response = await post(body, {}, path);
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { approvalId, disposition: 'pending' });
    }
    assert.equal((await post({ ...choice, decision: decision === 'deny' ? 'allow-once' : 'deny' }, {}, path)).status, 409);
    assert.equal((await post(choice, { 'Idempotency-Key': 'second' }, path)).status, 409);
    assert.equal(feed.pending(0)[0].approvalId, undefined);
    assert.deepEqual(writes, [{ ch: 13, t: 'sx.permission', decision, argsDigest: request.argsDigest,
      requestId: request.requestId }]);
  });
}

test('approval rejects edits, hidden detail, wrong target, stale aliases and unknown choices', async () => {
  for (const fault of ['edit', 'digest', 'missing', 'message', 'expired', 'resolved', 'lost', 'replacement',
    'choice', 'unsupported']) {
    const { feed, clock, status, post, caps, writes } = setup();
    status('approval_required', fault === 'missing' ? { ...request, detail: ' ' } : request, 'turn');
    const path = approvalPath(feed.pending(0)[0].approvalId!);
    if (fault === 'expired') clock.advance(request.expiresAt);
    if (fault === 'resolved') status('approval_resolved', { displayId: 'display', outcome: 'deny' }, 'turn', 2);
    if (fault === 'lost') feed.invalidate();
    if (fault === 'replacement') status('approval_required', { ...request, target: 'elsewhere' }, 'turn', 2);
    if (fault === 'unsupported') status('capabilities', { ...caps, permissionResponse: 'unavailable' });
    const body = fault === 'edit' ? { ...choice, args: {} } : fault === 'digest' ? { ...choice, argsDigest: 'b'.repeat(64) }
      : fault === 'choice' ? { ...choice, decision: 'allow' } : choice;
    const result = await post(body, {}, fault === 'message' ? path.replace('/turn/', '/other/') : path);
    assert.equal(result.status, fault === 'choice' || fault === 'edit' ? 400 : fault === 'unsupported' ? 503 : 409, fault);
    assert.deepEqual(writes, []);
  }
});
