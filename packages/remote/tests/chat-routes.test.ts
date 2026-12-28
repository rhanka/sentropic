import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { ClaudeState } from '#cluster-mesh/trunk';
import { ChatViews } from '../src/chat/views.ts';
import { createCommands } from '../src/chat/commands.ts';
import { deliveries } from '../src/chat/delivery.ts';
import type { ChatFeed } from '../src/chat/feed.ts';
import { chatStream } from '../src/server/chat-stream.ts';
import { mountChatRoutes } from '../src/server/chat-routes.ts';
import { VolatileCommands } from '../src/chat/reservations.ts';
import { mountChatCommands } from '../src/server/chat-command-routes.ts';
import { Clock, attachment, origin, terminal } from './fixtures/broker/scenario.ts';

const url = '/api/v1/chat/sessions/sid/messages';
const inputId = '7:8ac03eba-41d1-4541-92c7-68f1cd409b35';
const qualified = 'installed-qualified';
const message = { content: '  🛰️ été  ', clientCapabilities: { serverToolApproval: true } };
function setup(track = false, beforeWrite?: () => Promise<void>, onAudit?: (feed: ChatFeed) => void) {
  const app = new Hono();
  const clock = new Clock();
  const views = new ChatViews();
  const session = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
  const view = { ...attachment, ...terminal, chatViewRef: 'view', ch: 4, channelId: 'a', connectionId: 'c' };
  const feed = views.open(session, view, 0)!.feed;
  feed.onClaudeQuery = () => true;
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
      if (command.payload.t === 'x-sx-claude') writes.push(command.payload);
      command.dispatch(13, (...args) => {
        onAudit?.(feed);
        audits.push(args);
      });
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
  return { app, session, view, views, writes, post, caps, status, feed, clock, audits, receipts: () => store.receipts(view, clock.now()) };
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

test('an answer refuses edits, words, several choices, hidden detail, a wrong digest or session, stale handles and unknown choices', async () => {
  const faults: Record<string, [number, object?]> = {
    edit: [400, { args: {} }], words: [400, { decision: 'allow-once', words: 'oui' }],
    'two options': [400, { decision: 'allow-once', answers: [{ options: [0, 1] }] }],
    'two questions': [400, { decision: 'allow-once', answers: [{ options: [0] }, { options: [1] }] }],
    'option past 63': [400, { decision: 'allow-once', answers: [{ options: [64] }] }],
    'option with a no': [400, { answers: [{ options: [0] }] }], 'permanent rule': [400, { decision: 'allow-always' }],
    'injected key': [400, { decision: 'allow-once', answers: [{ options: [0], words: 'x' }] }],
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

const changes = '/api/v1/chat/sessions/sid/changes';
const changeKey = { 'Idempotency-Key': '7:00000000-0000-4000-8000-000000000002' };
const inspection = { inspect: true };
const provider = { key: 'anthropic', name: 'Anthropic' } as const;
const sonnet = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'Sonnet 5.6', provider };
const fable = { id: 'AAAAAAAAAAAAAAAAAAAAAQ', name: 'Fable 5.2', provider };
const high = { token: 'high', label: 'High' } as const;
const ready = (model = sonnet, revision = 'AAAAAAAAAAAAAAAAAAAAAg', level: typeof high | null = null): ClaudeState =>
  ({ availability: 'ready', revision, reason: null, expiresAtMs: 45_000,
    current: { model, level }, choices: [{ ...sonnet, levels: [] }, { ...fable, levels: [high] }] });

function enableClaude({ feed, clock }: ReturnType<typeof setup>) {
  feed.configureClaude(clock);
  feed.optInClaude();
  feed.claudeState(ready());
}

test('Claude model proof requires the new model with a cleared effort', async () => {
  for (const level of [null, high]) {
    const route = setup(true);
    const { feed, post, audits } = route;
    enableClaude(route);
    const action = { revision: ready().revision, model: fable.id };
    assert.equal((await post(action, {}, changes)).status, 202);
    const next = ready(fable, 'AAAAAAAAAAAAAAAAAAAAAw', level);
    feed.claudeState(next);
    const result = { orderId: inputId, disposition: 'applied', revision: next.revision!, current: next.current } as const;
    feed.claudeResult(result);
    const final = level ? { orderId: inputId, disposition: 'uncertain', reason: 'unproved' } : result;
    assert.deepEqual(await (await post(action, {}, changes)).json(), final);
    assert.deepEqual(feed.claudeEvent(Infinity, 0)?.data, final);
    assert.deepEqual(audits, [[final.disposition, level ? 'unproved' : undefined]]);
    assert.equal(feed.claudeChoice?.availability, level ? 'inspect' : 'ready');
  }
});

test('Claude capability downgrade clears choices and settles the pending order', async () => {
  const route = setup(true);
  const { feed, post, status, caps, audits } = route;
  enableClaude(route);
  assert.equal((await post(inspection, {}, changes)).status, 202);
  status('capabilities', { ...caps, structuredDeltas: 'unavailable' });
  assert.equal(feed.reason, 'unavailable');
  assert.equal(feed.claudeSource, undefined);
  assert.deepEqual(feed.claudeBootstrap().claude?.data.choices, []);
  assert.equal(feed.claudeBootstrap().claude?.data.change.ready, false);
  feed.claudeResult({ orderId: inputId, disposition: 'refused', reason: 'busy' });
  assert.deepEqual(await (await post(inspection, {}, changes)).json(),
    { orderId: inputId, disposition: 'uncertain', reason: 'lost-link' });
  assert.deepEqual(audits, [['uncertain', 'lost-link']]);
});

test('Claude audits settlement before publishing the final receipt and reading', async () => {
  let atAudit: ReturnType<ChatFeed['claudeBootstrap']> | undefined;
  const route = setup(true, undefined, feed => { atAudit = feed.claudeBootstrap(); });
  const { feed, post, audits } = route;
  enableClaude(route);
  feed.claudeControl = () => audits.length ? null : 'busy';
  assert.equal((await post(inspection, {}, changes)).status, 202);
  const pending = feed.claudeBootstrap();
  const final = { orderId: inputId, disposition: 'uncertain', reason: 'unproved' } as const;
  feed.claudeResult(final);
  assert.deepEqual(atAudit, pending);
  assert.deepEqual(feed.claudeBootstrap().claudeReceipts, [final]);
  assert.equal(feed.claudeBootstrap().claude?.data.availability, 'inspect');
  assert.equal(feed.claudeBootstrap().claude?.sequence, pending.claude!.sequence + 1);
});

for (const path of [url, answers]) {
  const endpoint = path.split('/').at(-1);
  test(`Claude busy preserves ${endpoint} replays and refuses new commands without consuming a card`, async () => {
    const route = setup(true);
    const { feed, post, status, writes } = route;
    enableClaude(route);
    const isAnswer = path === answers;
    if (isAnswer) status('approval_required', request, 'first');
    const approvalId = feed.pending(0)[0]?.approvalId;
    const body = isAnswer ? { ...choice, decision: 'deny', approvalId } : message;
    assert.equal((await post(body, {}, path)).status, 202);
    status('delivery', { disposition: 'applied', ...(isAnswer ? { requestId: request.requestId } : { inputId }) }, 'result');
    if (isAnswer) status('approval_resolved', { displayId: 'display', outcome: 'deny' }, 'first', 2);
    assert.equal((await post(inspection, changeKey, changes)).status, 202);
    status('approval_required', { ...request, requestId: 'next-native-request' }, 'next');
    const nextApproval = feed.pending(0)[0].approvalId;
    assert.ok(nextApproval);
    const nextBody = isAnswer ? { ...body, approvalId: nextApproval } : message;
    const nextKey = { 'Idempotency-Key': '7:next-command-0123456789' };
    const busy = await post(nextBody, nextKey, path);
    assert.deepEqual([busy.status, await busy.json()], [409, { reason: 'busy' }]);
    assert.equal(feed.pending(0)[0].approvalId, nextApproval);
    assert.equal(feed.pending(0)[0].used, undefined);
    const replay = await post(body, {}, path);
    assert.deepEqual([replay.status, await replay.json()],
      [200, { ...(isAnswer ? { approvalId } : { inputId }), disposition: 'applied' }]);
    assert.equal(writes.length, 2);
    if (isAnswer) {
      feed.claudeResult({ orderId: changeKey['Idempotency-Key'], disposition: 'refused', reason: 'busy' });
      assert.equal((await post(nextBody, { 'Idempotency-Key': '7:next-gesture-0123456789' }, path)).status, 202);
    }
  });
}

test('Claude reading requires new control after a capability revision fences the epoch', () => {
  const route = setup(true);
  const { feed, status, caps } = route;
  enableClaude(route);
  feed.claudeControl = () => null;
  assert.deepEqual(feed.claudeBootstrap().claude?.data.change, { ready: true, reason: null });
  status('capabilities', { ...caps, revision: 2 });
  assert.deepEqual(feed.claudeBootstrap().claude?.data.change, { ready: false, reason: 'not-controller' });
  feed.controllerEpoch = () => 8;
  assert.deepEqual(feed.claudeBootstrap().claude?.data.change, { ready: true, reason: null });
});

test('Claude changes reject foreign requests, closed action violations and stale revisions', async () => {
  const { post, feed, writes, clock } = setup(true);
  const path = '/api/v1/chat/sessions/sid/changes';
  assert.equal((await post({ inspect: true }, { origin: 'https://foreign.invalid' }, path)).status, 403);
  for (const action of [{ command: '/model' }, { inspect: true, level: 'high' }, { inspect: 'true' }]) {
    assert.equal((await post(action, {}, path)).status, 400);
  }
  assert.equal((await post({ inspect: true }, { 'Idempotency-Key': '7:invalid' }, path)).status, 400);
  assert.equal((await post({ inspect: true }, { 'X-Remote-Epoch': '8' }, path)).status, 409);
  feed.optInClaude();
  feed.configureClaude(clock);
  feed.claudeState({ availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [] });
  assert.equal((await post({ inspect: true }, { 'X-Remote-Revision': '2' }, path)).status, 409);
  assert.deepEqual(writes, []);
});

test('Claude admission saves pending and final replies with one dispatch', async () => {
  const { post, feed, writes, clock } = setup(true);
  const path = '/api/v1/chat/sessions/sid/changes';
  feed.optInClaude();
  feed.configureClaude(clock);
  feed.claudeState({ availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [] });
  const pending = { orderId: inputId, disposition: 'pending' };
  for (let n = 0; n < 2; n++) {
    const response = await post({ inspect: true }, {}, path);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), pending);
  }
  const final = { orderId: inputId, disposition: 'refused', reason: 'busy' } as const;
  feed.claudeResult(final);
  const replay = await post({ inspect: true }, {}, path);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), final);
  assert.equal((await post({ revision: 'AAAAAAAAAAAAAAAAAAAAAA', level: 'high' }, {}, path)).status, 409);
  assert.equal(writes.length, 1);
});

test('Claude times out once, ignores a late result and requires a fresh proved inspection', async () => {
  const { post, feed, clock } = setup(true);
  const path = '/api/v1/chat/sessions/sid/changes';
  feed.optInClaude();
  feed.configureClaude(clock);
  const model = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'Sonnet 5.6',
    provider: { key: 'anthropic', name: 'Anthropic' } } as const;
  const selected = { availability: 'ready', revision: 'AAAAAAAAAAAAAAAAAAAAAQ', reason: null, expiresAtMs: 45_000,
    current: { model, level: null }, choices: [{ ...model, levels: [{ token: 'high', label: 'High' }] }] } as const;
  feed.claudeState(structuredClone(selected) as import('#cluster-mesh/trunk').ClaudeState);
  const effort = { revision: selected.revision, level: 'high' };
  assert.equal((await post(effort, {}, path)).status, 202);
  clock.advance(30_000);
  const next = { ...structuredClone(selected), revision: 'AAAAAAAAAAAAAAAAAAAAAg',
    current: { model, level: { token: 'high', label: 'High' } }, expiresAtMs: 60_000 } as import('#cluster-mesh/trunk').ClaudeState;
  feed.claudeState(next);
  feed.claudeResult({ orderId: inputId, disposition: 'applied', revision: next.revision!, current: next.current });
  assert.deepEqual(await (await post(effort, {}, path)).json(), { orderId: inputId, disposition: 'uncertain', reason: 'timeout' });
  assert.equal(feed.claudeBootstrap().claude?.data.availability, 'inspect');
  const inspectId = '7:00000000-0000-4000-8000-000000000002';
  assert.equal((await post({ inspect: true }, { 'Idempotency-Key': inspectId }, path)).status, 202);
  const proof = { ...next, revision: 'AAAAAAAAAAAAAAAAAAAAAw' };
  feed.claudeState(proof);
  feed.claudeResult({ orderId: inspectId, disposition: 'inspected', revision: proof.revision, current: proof.current });
  assert.equal(feed.claudeBootstrap().claude?.data.revision, proof.revision);
});

test('Claude opt-in bootstraps and streams only within the authorized view and cursor', async () => {
  const { app, feed, clock, session, view, views, post, status } = setup(true);
  mountChatRoutes(app, { origin, views, now: clock.now, verifyOwnerSession: async () => session,
    resolveChatView: (_, ref) => ref === view.chatViewRef ? view : undefined,
    start: () => true, stream: reader => chatStream(reader, clock) });
  let queries = 0;
  feed.onClaudeQuery = () => { queries++; return true; };
  feed.configureClaude(clock);
  const url = '/api/v1/chat/sessions/sid/';
  const headers = { 'X-Remote-View': view.chatViewRef, 'X-Remote-Claude': '1' };
  const old = await (await app.request(url + 'bootstrap', { headers: { 'X-Remote-View': view.chatViewRef } })).json();
  assert.equal(Object.hasOwn(old, 'claude'), false);
  assert.equal(queries, 0);
  const first = await (await app.request(url + 'bootstrap', { headers })).json();
  assert.equal(first.claude, null);
  assert.deepEqual(first.claudeReceipts, []);
  const read = async () => {
    const response = await app.request(url + 'stream', { headers: { ...headers, 'Last-Event-ID': first.cursor } });
    return response.body!.getReader();
  };
  const reader = await read();
  const next = async (from = reader) => new TextDecoder().decode((await from.read()).value);
  assert.match(await next(), /event: stream_ready/);
  feed.claudeState({ availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [] });
  assert.match(await next(), new RegExp('event: session_claude\nid: ' + first.cursor));
  assert.equal((await post({ inspect: true }, {}, url + 'changes')).status, 202);
  const final = { orderId: inputId, disposition: 'refused', reason: 'busy' } as const;
  feed.claudeResult(final);
  const after = await next();
  if (after.startsWith('event: session_claude')) assert.match(after, new RegExp('id: ' + first.cursor));
  assert.match(after.startsWith('event: claude_result') ? after : await next(),
    new RegExp('event: claude_result\nid: ' + first.cursor));
  const restored = await (await app.request(url + 'bootstrap', { headers })).json();
  assert.equal(restored.cursor, first.cursor);
  assert.equal(restored.claude.data.availability, 'inspect');
  assert.deepEqual(restored.claudeReceipts, [final]);
  assert.equal((await app.request(url + 'bootstrap', { headers: { ...headers, 'X-Remote-View': 'other' } })).status, 403);
  assert.equal(queries, 1);
  await reader.cancel();
  const resumed = await read();
  assert.match(await next(resumed), /event: stream_ready/);
  assert.match(await next(resumed), /event: session_claude/);
  assert.match(await next(resumed), /event: claude_result/);
  status('user_message', { text: 'ordinary' }, 'turn');
  assert.match(await next(resumed), new RegExp('id: ' + feed.store.head.cursor));
  assert.notEqual(feed.store.head.cursor, first.cursor);
  await resumed.cancel();
});

test('Claude rejects expired or wrong-model levels and leaves open card handles untouched', async () => {
  const { app, feed, view, post, clock, status, writes } = setup(true);
  const path = '/api/v1/chat/sessions/sid/changes';
  feed.configureClaude(clock);
  feed.optInClaude();
  const provider = { key: 'anthropic', name: 'Anthropic' } as const;
  const model = { id: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'Sonnet 5.6', provider } as const;
  const other = { id: 'AAAAAAAAAAAAAAAAAAAAAQ', name: 'Fable 5.2', provider } as const;
  const revision = 'AAAAAAAAAAAAAAAAAAAAAg';
  feed.claudeState({ availability: 'ready', revision, reason: null, expiresAtMs: 200,
    current: { model, level: null }, choices: [
      { ...model, levels: [{ token: 'high', label: 'High' }] },
      { ...other, levels: [{ token: 'max', label: 'Max' }] },
    ] });
  assert.equal((await post({ revision, model: other.id, allowReread: 'true' }, {}, path)).status, 400);
  const duplicate = await app.request(path, { method: 'POST', body: '{"inspect":true,"insp\\u0065ct":true}',
    headers: { origin, cookie: 'owner', 'Content-Type': 'application/json', 'X-Remote-View': view.chatViewRef,
      'X-Remote-Revision': '1', 'X-Remote-Epoch': '7', 'Idempotency-Key': inputId } });
  assert.equal(duplicate.status, 400);
  assert.equal((await post({ revision, level: 'max' }, {}, path)).status, 409);
  for (const toolName of ['edit', 'AskUserQuestion']) {
    status('approval_required', { ...request, toolName }, 'turn-' + toolName);
    const before = feed.pending(clock.now()).map(({ approvalId, requestId }) => [approvalId, requestId]);
    const epoch = feed.controllerEpoch?.();
    const cursor = feed.store.head.cursor;
    const key = toolName === 'edit' ? '7:00000000-0000-4000-8000-000000000003' : '7:00000000-0000-4000-8000-000000000004';
    assert.deepEqual(await (await post({ inspect: true }, { 'Idempotency-Key': key }, path)).json(), { reason: 'busy' });
    assert.equal(feed.claudeBootstrap().claude?.data.change.reason, 'card');
    assert.deepEqual(feed.pending(clock.now()).map(({ approvalId, requestId }) => [approvalId, requestId]), before);
    assert.equal(feed.controllerEpoch?.(), epoch);
    assert.equal(feed.store.head.cursor, cursor);
    status('approval_resolved', { displayId: request.displayId, outcome: 'cancelled' }, 'turn-' + toolName, 2);
  }
  clock.advance(200);
  assert.equal(feed.claudeBootstrap().claude?.data.availability, 'inspect');
  assert.deepEqual(feed.claudeBootstrap().claude?.data.change, { ready: false, reason: 'stale' });
  assert.equal((await post(inspection, {}, path)).status, 409);
  assert.equal((await post({ revision, level: 'high' }, {
    'Idempotency-Key': '7:00000000-0000-4000-8000-000000000005',
  }, path)).status, 409);
  assert.deepEqual(writes, []);
});

test('a rebuilt feed retains sequences and receipts only for the same authorized view', async () => {
  const { feed, views, view, session, caps, clock, post } = setup(true);
  feed.configureClaude(clock);
  feed.optInClaude();
  const state = { availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [] } as const;
  const value = { ...state, choices: [] };
  feed.claudeState(value);
  assert.equal((await post({ inspect: true }, {}, '/api/v1/chat/sessions/sid/changes')).status, 202);
  const final = { orderId: inputId, disposition: 'refused', reason: 'busy' } as const;
  feed.claudeResult(final);
  const before = feed.claudeBootstrap().claude!.sequence;
  views.remove(view);
  const next = views.open(session, view, clock.now())!.feed;
  next.onClaudeQuery = () => true;
  assert.deepEqual(next.claudeBootstrap(), { claude: null, claudeReceipts: [final] });
  next.receive({ sid: view.sid, producer: 'new', cliSeq: 1, kind: 'status',
    payload: { turnId: 'capabilities', sequence: 1, data: { status: 'capabilities', metadata: caps } } }, clock.now());
  next.optInClaude();
  next.claudeState(value);
  assert.ok(next.claudeBootstrap().claude!.sequence > before);
  const foreign = views.open(session, { ...view, chatViewRef: 'different' }, clock.now())!.feed;
  assert.deepEqual(foreign.claudeBootstrap(), { claude: null, claudeReceipts: [] });
});
