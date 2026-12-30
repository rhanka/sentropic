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
  feed.controllerEpoch = () => 7;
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
const answers = '/api/v1/chat/sessions/sid/answers';
const olderPath = (id: string) => '/api/v1/chat/messages/turn/approvals/' + id;
const choice = { decision: 'deny', argsDigest: request.argsDigest };
const handle = /^[A-Za-z0-9_-]{32}$/;

test('an approval without a request ID issues no handle, and neither address sends anything', async () => {
  const { feed, status, post, writes, receipts, audits } = setup();
  const { requestId: _, ...local } = request;
  status('approval_required', local, 'turn');
  const [{ approvalId, requestId, entry }] = feed.pending(0);
  assert.equal(approvalId, undefined);
  assert.equal(requestId, undefined);
  assert.equal(feed.render(entry, 0, true).data.reason, 'choices-unavailable');
  const forged = 'f'.repeat(32);
  for (const decision of ['allow-always', 'allow-once', 'deny']) {
    const key = { 'Idempotency-Key': '7:' + decision + '-0123456789abcdef' };
    const response = await post({ ...choice, decision, approvalId: forged }, key, answers);
    assert.deepEqual([response.status, await response.json()],
      decision === 'allow-always' ? [400, { reason: 'invalid-decision' }] : [409, { reason: 'stale-request' }]);
    // A page from before the answers route still posts to the older address: nothing leaves.
    const older = await post({ ...choice, decision }, key, olderPath(forged));
    assert.deepEqual([older.status, await older.json()], [400, { reason: 'invalid-request' }]);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(receipts(), []);
  assert.deepEqual(audits, []);
});

for (const decision of ['allow-once', 'deny']) {
  test('bind ' + decision + ' to one complete request and consume its handle once', async () => {
    const { feed, status, post, writes } = setup();
    status('approval_required', request, 'turn');
    const { approvalId } = feed.pending(0)[0];
    assert.match(String(approvalId), handle);
    assert.deepEqual(await (await post(message)).json(), { reason: 'not-ready' }, 'a waiting card holds the next message');
    const body = { ...choice, decision, approvalId };
    for (let i = 0; i < 2; i++) {
      const response = await post(body, {}, answers);
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { approvalId, disposition: 'pending' });
    }
    const other = await post({ ...body, decision: decision === 'deny' ? 'allow-once' : 'deny' }, {}, answers);
    assert.deepEqual([other.status, await other.json()], [409, { reason: 'conflict' }]);
    const again = await post(body, { 'Idempotency-Key': '7:second-0123456789abcdef' }, answers);
    assert.deepEqual([again.status, await again.json()], [409, { reason: 'stale-request' }]);
    assert.equal(feed.pending(0)[0].approvalId, undefined);
    assert.deepEqual(writes, [{ ch: 13, t: 'sx.permission', decision: decision === 'deny' ? 'deny' : 'allow',
      argsDigest: request.argsDigest, requestId: request.requestId }]);
  });
}

test('an answer carries one to four questions, each with places of its options or own words', async () => {
  for (const given of [
    [{ options: [2, 0] }],
    [{ options: [], words: 'Port 8080,\n\tplease' }],
    [{ options: [1] }, { options: [0, 3] }, { options: [], words: 'Later' }, { options: [63] }],
  ]) {
    const { feed, status, post, writes } = setup();
    status('approval_required', request, 'turn');
    const { approvalId } = feed.pending(0)[0];
    const body = { ...choice, decision: 'allow-once', approvalId, answers: given };
    assert.equal((await post(body, {}, answers)).status, 202);
    assert.deepEqual(writes, [{ ch: 13, t: 'sx.permission', decision: 'allow', argsDigest: request.argsDigest,
      requestId: request.requestId, answers: given }]);
    // Another answer under the same key is another one: nothing more leaves.
    const other = await post({ ...body, answers: [{ options: [3] }] }, {}, answers);
    assert.deepEqual([other.status, await other.json()], [409, { reason: 'conflict' }]);
    assert.equal(writes.length, 1);
  }
});

test('an answer refuses edits, outer words, malformed answers, hidden detail, a wrong digest or session, stale handles and unknown choices', async () => {
  const faults: Record<string, [number, object?]> = {
    edit: [400, { args: {} }], words: [400, { decision: 'allow-once', words: 'oui' }],
    ...Object.fromEntries(Object.entries({
      'no question': [], 'five questions': Array(5).fill({ options: [0] }), 'not a list': { options: [0] }, 'no answer': [null],
      'no option': [{ options: [] }], 'no list of options': [{ words: 'x' }], 'an option twice': [{ options: [1, 1] }],
      'option past 63': [{ options: [64] }], 'half an option': [{ options: [0.5] }], 'too many options': [{ options: Array.from({ length: 17 }, (_, i) => i) }],
      'one good and one bad': [{ options: [0] }, { options: ['1'] }], 'words and an option': [{ options: [0], words: 'x' }],
      'blank words': [{ options: [], words: ' \t\n' }], 'words that are none': [{ options: [], words: 7 }],
      'a control character': [{ options: [], words: 'x\u001b' }], 'half a sign': [{ options: [], words: 'x\ud800' }],
      'injected key': [{ options: [0], label: 'x' }],
    }).map(([name, answers]) => [name, [400, { decision: 'allow-once', answers }] as [number, object]])),
    'option with a no': [400, { answers: [{ options: [0] }] }], 'permanent rule': [400, { decision: 'allow-always' }],
    'no handle': [400, { approvalId: undefined }], 'short handle': [400, { approvalId: 'short' }],
    choice: [400, { decision: 'allow' }], digest: [409, { argsDigest: 'b'.repeat(64) }], missing: [409],
    session: [403], expired: [409], resolved: [409], lost: [409], replacement: [409], unsupported: [503],
  };
  for (const [fault, [code, change]] of Object.entries(faults)) {
    const { feed, clock, status, post, caps, writes } = setup();
    status('approval_required', fault === 'missing' ? { ...request, detail: ' ' } : request, 'turn');
    const { approvalId } = feed.pending(0)[0];
    if (fault === 'expired') clock.advance(request.expiresAt);
    if (fault === 'resolved') status('approval_resolved', { displayId: 'display', outcome: 'deny' }, 'turn', 2);
    if (fault === 'lost') feed.invalidate();
    if (fault === 'replacement') status('approval_required', { ...request, target: 'elsewhere' }, 'turn', 2);
    if (fault === 'unsupported') status('capabilities', { ...caps, permissionResponse: 'unavailable' });
    const result = await post({ ...choice, approvalId, ...change }, {}, fault === 'session' ? answers.replace('/sid/', '/other/') : answers);
    assert.equal(result.status, code, fault);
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

test('unissued permission deliveries are ignored without exposing a private request id', async () => {
  const { feed, status, audits, receipts } = setup(true);
  status('approval_required', request, 'turn');
  const { approvalId } = feed.pending(0)[0];
  assert.match(String(approvalId), handle);
  status('delivery', { requestId: request.requestId, disposition: 'refused', reason: 'expired' });
  assert.deepEqual(audits, []);
  assert.deepEqual(receipts(), []);
  assert.equal(feed.store.head.event.data.requestId, undefined);
  assert.equal(feed.store.head.event.data.approvalId, undefined, 'a receipt names a handle only for an answer of this view');
  assert.equal(feed.pending(0)[0].approvalId, approvalId);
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
  // A handle does not depend on control: the answer route checks control at each step.
  const { approvalId } = feed.pending(0)[0];
  assert.match(String(approvalId), handle);
  const answer = await post({ ...choice, approvalId }, { 'X-Remote-Revision': '2', 'Idempotency-Key': '7:answer-0123456789abcdef' }, answers);
  assert.deepEqual([answer.status, await answer.json()], [409, { reason: 'reacquire-control' }]);
  feed.controllerEpoch = () => 8;
  assert.equal(feed.needsFreshControl(8), false);
  assert.equal(feed.pending(0)[0].approvalId, approvalId);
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
