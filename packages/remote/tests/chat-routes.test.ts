import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { ChatViews } from '../src/chat/views.ts';
import { createCommands } from '../src/chat/commands.ts';
import { deliveries } from '../src/chat/delivery.ts';
import { chatStream } from '../src/server/chat-stream.ts';
import { VolatileCommands } from '../src/chat/reservations.ts';
import { mountChatCommands } from '../src/server/chat-command-routes.ts';
import { Clock, attachment, origin, terminal } from './fixtures/broker/scenario.ts';

const url = '/api/v1/chat/sessions/sid/messages';
const inputId = '7:8ac03eba-41d1-4541-92c7-68f1cd409b35';
const qualified = 'installed-qualified';
const message = { content: '  🛰️ été  ', clientCapabilities: { serverToolApproval: true } };
function setup(track = false, beforeWrite?: () => Promise<void>) {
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
  const audits: unknown[] = [];
  const writes: unknown[] = [];
  const store = new VolatileCommands();
  const submit = createCommands(clock, store, {
    async mutateChat(_, target, command) {
      if (beforeWrite) await beforeWrite();
      assert.equal(target, view);
      assert.equal(command.epoch, 7);
      assert.ok(command.current());
      command.dispatch(13, (...args) => audits.push(args));
      return 202;
    },
  }, (...args) => {
    writes.push({ ...args[2], ch: args[3] });
    return track ? deliveries(clock, store)(...args) : () => {};
  });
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
  return { writes, post, caps, status, feed, clock, audits, receipts: () => store.receipts(view, clock.now()) };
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

test('reject permanent approval without reserving the key or consuming the alias', async () => {
  const { feed, status, post, writes, receipts, audits } = setup();
  status('approval_required', request, 'turn');
  const approvalId = feed.pending(0)[0].approvalId!;
  const path = approvalPath(approvalId);
  const response = await post({ ...choice, decision: 'allow-always' }, {}, path);
  assert.equal(response.status, 400);
  assert.deepEqual(writes, []);
  assert.deepEqual(receipts(), []);
  assert.deepEqual(audits, []);
  assert.equal(feed.pending(0)[0].approvalId, approvalId);
  assert.equal((await post(choice, {}, path)).status, 202);
});

for (const [decision, wire] of [['allow-once', 'allow'], ['deny', 'deny']]) {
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
    assert.deepEqual(writes, [{ ch: 13, t: 'sx.permission', decision: wire, argsDigest: request.argsDigest,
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
test('a late native delivery reconciles a timeout without another dispatch or audit outcome', async () => {
  const { post, status, writes, clock, feed, receipts, audits } = setup(true);
  const cursor = feed.store.head.cursor;
  const open = () => chatStream({ feed, cursor, approvals: true, request: new Request(origin),
    authorized: () => true }, clock).body!.getReader();
  const previous = open();
  const reader = open();
  assert.equal((await previous.read()).done, true);
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await next(), /stream_ready/);
  assert.equal((await post(message)).status, 202);
  assert.equal(receipts()[0].disposition, 'pending');
  clock.advance(25_000);
  assert.match(await next(), /ping/);
  const notice = next();
  clock.advance(5_000);
  assert.match(await notice, /uncertain/);
  assert.equal((await (await post(message)).json()).disposition, 'uncertain');
  assert.equal((await post(message, { 'Idempotency-Key': inputId + 'b' })).status, 409);
  assert.equal(writes.length, 1);
  status('delivery', { inputId, disposition: 'applied', reason: 'ok' });
  assert.match(await next(), /applied/);
  assert.deepEqual(receipts(), [{ inputId, disposition: 'applied' }]);
  assert.deepEqual(audits, [['uncertain', 'timeout']]);
  await reader.cancel();
});

test('match permission delivery to a private request and expose only its browser handle', async () => {
  const { feed, post, status, audits, receipts } = setup(true);
  status('approval_required', request, 'turn');
  const approvalId = feed.pending(0)[0].approvalId!;
  await post(choice, {}, approvalPath(approvalId));
  status('delivery', { requestId: 'wrong', disposition: 'applied', reason: 'ok' });
  assert.deepEqual(audits, []);
  status('delivery', { requestId: request.requestId, disposition: 'refused', reason: 'expired' });
  assert.deepEqual(audits, [['refused', 'native-refusal']]);
  assert.deepEqual(receipts(), [{ approvalId, disposition: 'refused', reason: 'native-refusal' }]);
  const data = feed.store.head.event.data;
  assert.equal(data.approvalId, approvalId);
  assert.equal(data.requestId, undefined);
  assert.equal(data.disposition, 'refused');
});

test('an acknowledged prompt is echoed once and link loss is never reported as success', async () => {
  for (const lost of [true, false]) {
    const { feed, clock, post, status, audits, writes } = setup(true);
    await post(message);
    if (lost) feed.close();
    else {
      status('user_message', { messageId: 'user', text: message.content, inputId }, 'turn');
      status('delivery', { inputId, disposition: 'applied', reason: 'confirmed' });
      assert.equal(feed.store.entries(0).filter(row => row.event.data.state === 'user_message').length, 1);
    }
    clock.advance(60_000);
    assert.deepEqual(audits, lost ? [['uncertain', 'lost-link']] : [['applied', undefined]]);
    assert.equal(writes.length, 1);
  }
});
test('a fresh capability revision fences the existing epoch even with an updated HTTP revision', async () => {
  const { feed, status, caps, post, writes } = setup();
  feed.controllerEpoch = () => 7;
  status('capabilities', { ...caps, revision: 2 });
  const response = await post(message, { 'X-Remote-Revision': '2' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { reason: 'reacquire-control' });
  status('approval_required', request, 'turn');
  assert.equal(feed.pending(0)[0].approvalId, undefined);
  feed.controllerEpoch = () => 8;
  assert.equal(feed.needsFreshControl(8), false);
  assert.equal(feed.pending(0)[0].approvalId, undefined);
  status('approval_required', { ...request, requestId: 'fresh' }, 'turn', 2);
  assert.ok(feed.pending(0)[0].approvalId);
  assert.deepEqual(writes, []);
});
test('one outstanding admission per feed even across nonces, with a fresh check on failure', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let fail = true;
  const { post, writes } = setup(true, async () => {
    entered.resolve();
    await release.promise;
    if (fail) throw new Error('audit not available');
  });
  const first = post(message);
  await entered.promise;
  assert.equal((await post(message)).status, 409);
  assert.equal((await post(message, { 'Idempotency-Key': inputId + '2' })).status, 409);
  release.resolve();
  assert.equal((await first).status, 503);
  fail = false;
  assert.equal((await post(message)).status, 503);
  assert.equal((await post(message, { 'Idempotency-Key': inputId + '3' })).status, 202);
  assert.equal(writes.length, 1);
});
