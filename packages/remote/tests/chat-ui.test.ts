import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ModelSettings } from '../src/ui/chat/contract.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { speech } from './fixtures/ui/speech.ts';
import { OPEN_TIMEOUT_MS } from '../src/ui/terminal/view.ts';

const qualified = 'installed-qualified';
const caps = { state: 'capabilities', revision: 4, readyForInput: true, structuredDeltas: qualified,
  literalInput: qualified, completePermissionContext: qualified, permissionResponse: qualified };
const approval = { state: 'approval_required', approvalId: 'alias', displayId: 'display', toolCallId: 'call',
  toolName: 'Read', argsDigest: 'a'.repeat(64), scope: 'file', detail: 'Check contents', target: 'README',
  expiresAt: Date.now() + 60000 };
const view = 'v'.repeat(32);

async function fixture(t: TestContext, reply = 202, settings?: ModelSettings, api?: object) {
  const f = browserFixture();
  if (api) Object.assign(f.window, api);
  const posts: { path: string; headers: Headers; data: any }[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let sequence = 0;
  const emit = (data: object, type = 'status', streamId = 'turn', position?: number) => {
    const row = { streamId, sequence: position ?? ++sequence, data };
    stream.enqueue(new TextEncoder().encode('id: c' + sequence + '\nevent: ' + type + '\ndata: ' + JSON.stringify(row) + '\n\n'));
  };
  const fetchImpl: typeof fetch = async (url, init) => {
    if (init?.method === 'POST') {
      posts.push({ path: String(url), headers: new Headers(init.headers), data: JSON.parse(String(init.body)) });
      return Response.json({ disposition: 'pending' }, { status: reply });
    }
    if (String(url).endsWith('bootstrap')) return Response.json({ events: [], cursor: 'start' });
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        emit(caps);
        emit({ resync: false }, 'stream_ready');
        sequence--;
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const app = mountRemote(f.root, { ...f, fetchImpl, modelSettings: (node, share) =>
    node === 'desk' && share.sid === work.sid ? settings : undefined });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  const share = { ...work, canAnswer: true, summary: { model: 'claude-opus-4-6[1m]' } };
  socket.emit(snapshotPart(1, 'desk', 'a', [share]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit({ ...opened, chatViewRef: view });
  const paint = () => new Promise<void>(resolve => setImmediate(() => f.window.requestAnimationFrame(() => resolve())));
  /** The first turns show together, after a moment of quiet. */
  const read = async () => { await new Promise(resolve => setTimeout(resolve, QUIET_MS + 20)); await paint(); };
  const card = () => f.root.querySelector('.st-chatPermission');
  await read();
  const input = f.root.querySelector('#conversation textarea') as HTMLTextAreaElement;
  function edit(value: string) {
    input.value = value;
    input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  }
  function grant() {
    button(f.surfaces[0].panel, 'Take control').click();
    socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  }
  return { ...f, app, socket, edit, input, grant, emit, posts, paint, read, card };
}

test('model and effort menus require a session action and never send draft input', async t => {
  const picks: unknown[] = [];
  const { root, edit, input, posts, paint, socket } = await fixture(t, 202, {
    modelId: 'first', effortId: 'fast',
    models: [
      { id: 'first', label: 'First', provider: 'A', levels: [{ id: 'fast', label: 'Quick' }, { id: 'high', label: 'High' }] },
      { id: 'second', label: 'Second', provider: 'B', levels: [{ id: 'other', label: 'Other' }] },
    ],
    async select(choice) {
      picks.push(choice);
      return choice.effort ? { status: 'refused', reason: 'Busy' } : { status: 'next' };
    },
  });
  edit('keep this draft');
  assert.equal(root.querySelector('.compose [title="Model of the last answer"]'), null);
  const before = socket.sent.length;
  async function options(label: string) {
    root.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!.click();
    await paint();
    return [...root.ownerDocument.querySelectorAll<HTMLElement>('[role=option]')];
  }
  const levels = await options('Effort · Quick');
  assert.deepEqual(levels.map(item => item.textContent?.trim()), ['Quick', 'High']);
  levels[1].click();
  await paint();
  assert.match(root.textContent!, /Change refused. Busy/);
  const models = await options('Model · First');
  assert.deepEqual(models.map(item => item.textContent?.trim()), ['First', 'Second']);
  models[1].click();
  await paint();
  assert.match(root.textContent!, /Applies to the next message/);
  assert.ok(root.querySelector('[aria-label="Model · First"]'), 'only the host can confirm a new selection');
  assert.deepEqual(picks, [{ model: 'first', effort: 'high' }, { model: 'second' }]);
  assert.deepEqual([input.value, posts.length, socket.sent.length], ['keep this draft', 0, before]);
});

test('a finished answer is read on a tap, until Stop, a word of the person or the end of the session', async t => {
  const { calls, api } = speech();
  const f = await fixture(t, 202, undefined, api);
  const find = (label: string) => f.root.querySelector<HTMLButtonElement>(`#conversation button[aria-label^="${label} · "]`);
  f.emit({ delta: 'The menu is ready.' }, 'content_delta');
  await f.read();
  same(find('Read aloud'), null, 'it is still written');
  f.emit({ finishReason: 'stop' }, 'done');
  await f.paint();
  for (const stop of [() => find('Stop reading')!.click(), () => f.root.querySelector<HTMLButtonElement>('.reading button')!.click(), () => f.edit('wait'),
    () => f.socket.emit({ t: 'term.exit', ch: 2, sid: work.sid, reason: 'opt-out' })]) {
    f.edit('');
    await f.paint();
    calls.length = 0;
    find('Read aloud')!.click();
    assert.deepEqual(calls, ['cancel', 'The menu is ready.']);
    await f.paint();
    assert.equal(find('Stop reading')!.getAttribute('aria-pressed'), 'true');
    stop();
    await f.paint();
    assert.equal(calls.at(-1), 'cancel');
    same(find('Stop reading'), null);
  }
});

test('hands-free reads a new answer, nothing over a draft, and a failed one has no button', async t => {
  const { calls, api, end } = speech();
  const f = await fixture(t, 202, undefined, api);
  const tell = async (id: string, finishReason = 'stop') => {
    f.emit({ delta: id }, 'content_delta', id, 1);
    f.emit({ finishReason }, 'done', id, 2);
    await f.read();
  };
  await tell('Past');
  button(f.root, 'Read new answers aloud').click();
  await tell('First');
  end();
  assert.deepEqual(calls, ['cancel', 'I will read the new answers.', 'First']);
  f.edit('wait');
  await tell('Second');
  await tell('Broken', 'error');
  assert.equal(calls.at(-1), 'cancel');
  const buttons = [...f.root.querySelectorAll('[aria-label^="Read aloud · "]')];
  assert.equal(buttons.length, 3);
  assert.equal(new Set(buttons.map(node => node.getAttribute('aria-label'))).size, 3);
  f.edit('');
  await f.paint();
  assert.equal(calls.at(-1), 'Second');
});

test('the composer leaves both settings blank when the current values are unknown', async t => {
  const { root } = await fixture(t, 202, { models: [] });
  assert.equal(root.querySelector('.compose .settings')!.textContent!.trim(), '');
  assert.equal(root.querySelector('.compose .settings [role=group], .compose [aria-haspopup=listbox]'), null);
});

test('mobile chat keeps literal drafts through acquisition and only clears on the native receipt', async t => {
  const { root, posts, edit, input, socket, surfaces, window, emit, paint } = await fixture(t);
  assert.equal(root.querySelector('.compose [aria-haspopup=listbox]'), null);
  const message = '  café 👋  ';
  const send = button(root, 'Send message');
  assert.ok(send.disabled);
  edit(message);
  const sources: string[] = [];
  root.addEventListener('st-submit', event => sources.push((event as CustomEvent).detail.source));
  assert.equal(send.getAttribute('aria-label'), 'Send message');
  assert.ok(!send.disabled);
  input.focus();
  same(button(root, 'Send message'), send);
  assert.ok(!send.disabled);
  same(input.ownerDocument.activeElement, input);
  surfaces[0].callbacks.key('x');
  assert.ok(!socket.sent.some(row => row.t === 'term.in'));
  assert.equal(root.querySelector('#terminal-panel'), null);
  assert.equal(input.value, message);
  assert.equal(surfaces.length, 1);
  input.dispatchEvent(new window.Event('compositionstart', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  input.dispatchEvent(new window.Event('compositionend', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
  assert.equal(posts.length, 0);
  send.click();
  send.click();
  assert.equal(posts.length, 0);
  assert.equal(socket.sent.filter(frame => frame.t === 'term.ctl').length, 1);
  assert.equal(input.value, message);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  await paint();
  assert.equal(posts.length, 1);
  assert.deepEqual(sources, [], 'a draft never bubbles to the host');
  const [{ headers, data }] = posts;
  assert.deepEqual(data, { content: message, clientCapabilities: { serverToolApproval: true } });
  assert.equal(headers.get('x-remote-view'), view);
  assert.equal(headers.get('x-remote-epoch'), '7');
  assert.equal(headers.get('x-remote-revision'), '4');
  assert.equal(input.value, message);
  emit({ state: 'delivery', disposition: 'applied', inputId: headers.get('idempotency-key') });
  await paint();
  assert.equal(input.value, '');
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});

test('a model change keeps the existing write grant for the next send', async t => {
  const f = await fixture(t);
  f.grant();
  f.edit('still mine');
  const share = { ...work, summary: { model: 'claude-sonnet-4-5' } };
  f.socket.emit(snapshotPart(3, 'desk', 'b', [share]));
  f.socket.emit(snapshotEnd(4, 'desk', 'b'));
  await f.paint();
  assert.equal(f.root.querySelector('.compose [title="Model of the last answer"]')?.textContent?.trim(), 'Sonnet 4.5');
  assert.equal(f.posts.length, 0);
  button(f.root, 'Send message').click();
  await f.paint();
  assert.equal(f.socket.sent.filter(frame => frame.t === 'term.ctl').length, 1);
  assert.deepEqual(f.posts.map(post => post.headers.get('x-remote-epoch')), ['7']);
});

test('a definite refusal keeps an editable draft', async t => {
  const f = await fixture(t, 409);
  f.grant();
  f.edit('retry manually');
  button(f.root, 'Send message').click();
  await f.paint();
  assert.equal(f.input.value, 'retry manually');
  assert.ok(!f.input.readOnly);
  assert.match(f.root.textContent!, /Request refused/);
});

test('a permission without CLI-supplied choices stays read-only on the phone', async t => {
  const f = await fixture(t);
  f.grant();
  f.emit({ delta: JSON.stringify(approval) }, 'content_delta');
  await f.read();
  assert.match(f.root.querySelector('article')!.textContent!, /Check contents/);
  same(f.card(), null, 'words that look like a request are words');
  f.emit(approval);
  await f.paint();
  const card = f.card()!;
  assert.match(card.textContent!, /README/);
  assert.match(card.textContent!, /Answer on your workstation\./);
  assert.doesNotMatch(card.outerHTML, /argsDigest|alias|a{64}/);
  assert.equal(card.querySelectorAll('button, input').length, 0);
  assert.doesNotMatch(f.root.textContent!, /Open the workstation view|terminal/i);
  for (const value of ['allow', 'allow-once', 'allow-always', 'deny']) {
    card.dispatchEvent(new f.window.CustomEvent('st-permission-choice', {
      bubbles: true, detail: { approvalId: approval.approvalId, toolCallId: approval.toolCallId, value },
    }));
  }
  card.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  f.edit('yes');
  f.input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(f.posts.length, 0);
  assert.ok(button(f.root, 'Stop the answer').querySelector('svg'));
  assert.equal(f.input.placeholder, 'Answer the request.');
  // A matching display outcome is not a phone delivery receipt.
  f.emit({ state: 'approval_resolved', displayId: approval.displayId, outcome: 'allow' });
  await f.paint();
  same(f.card(), null);
  assert.equal(f.posts.length, 0);
  assert.equal(button(f.root, 'Stop the answer').disabled, false, 'the answer goes on');
  f.emit({ finishReason: 'stop' }, 'done');
  await f.paint();
  assert.equal(button(f.root, 'Send message').disabled, false);
  assert.equal(f.input.value, 'yes');
});

test('a request that was answered, whose date has passed or whose turn is over is nothing to read', async t => {
  const f = await fixture(t);
  f.grant();
  f.emit({ delta: 'I need your permission.' }, 'content_delta');
  f.emit(approval);
  f.emit({ state: 'approval_resolved', displayId: approval.displayId, outcome: 'allow-always' });
  f.emit({ ...approval, displayId: 'late', expiresAt: Date.now() - 1 });
  await f.read();
  same(f.card(), null);
  f.emit({ ...approval, displayId: 'left' });
  await f.paint();
  assert.ok(f.card());
  f.emit({ finishReason: 'stop' }, 'done');
  await f.paint();
  same(f.card(), null);
  assert.equal(f.root.querySelector('.st-chatMessage__text')!.textContent, 'I need your permission.');
  assert.equal(f.posts.length, 0);
});

test('a read-only request cannot change the pane, acquire control or release a frozen draft', async t => {
  const f = await fixture(t, 502);
  f.edit('pending');
  button(f.root, 'Send message').click();
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  await f.paint();
  f.emit(approval);
  await f.read();
  assert.equal(f.card()!.querySelector('button'), null);
  f.card()!.dispatchEvent(new f.window.CustomEvent('st-permission-fallback', { bubbles: true }));
  assert.equal(f.root.querySelector('#terminal-panel'), null);
  assert.equal(f.input.readOnly, true);
  assert.equal(f.socket.sent.filter(row => row.t === 'term.ctl').length, 1);
  f.root.ownerDocument.documentElement.lang = 'fr';
  f.app.localize();
  await f.paint();
  button(f.root, "J’ai vérifié sur mon poste, reprendre").click();
  await f.paint();
  assert.deepEqual([f.input.readOnly, f.input.value, f.posts.length], [false, 'pending', 1]);
});

test('a request of a session that was closed leads nowhere, also not in the next one', async t => {
  const f = await fixture(t);
  f.emit(approval);
  await f.read();
  const answer = f.card()!;
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...work, sid: 'session-2', name: 'Another work' }], removes: [] });
  openConversation(f.root, 'Another work').click();
  f.socket.emit({ ...opened, ch: 3, sid: 'session-2' });
  assert.equal(answer.isConnected, false);
  answer.dispatchEvent(new f.window.CustomEvent('st-permission-fallback', { bubbles: true }));
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.ctl').length, 0);
});

test('a request that comes again in a turn of its own is there until its end, however it ends', async t => {
  const f = await fixture(t);
  // The workstation can say nothing of its outcome. Of the last one it says only that its turn is over.
  for (const [at, outcome] of ['allow', 'deny', 'cancelled', 'expired', undefined, null].entries()) {
    const turn = 'again-' + at;
    let sequence = 0;
    const tell = (data: object, type?: string) => f.emit(data, type, turn, ++sequence);
    const over = () => tell({ finishReason: 'stop' }, 'done');
    tell({ state: 'started' });
    tell({ ...approval, displayId: turn });
    if (!at) await f.read(); else await f.paint();
    assert.ok(f.card(), 'it waits');
    if (outcome === null) over(); else tell({ state: 'approval_resolved', displayId: turn, outcome });
    await f.paint();
    same(f.card(), null, `its end: ${outcome}`);
    if (outcome !== null) over();
  }
});

test('a lost response freezes the draft without reissuing the action', async t => {
  const f = await fixture(t, 502);
  f.grant();
  f.edit('pending');
  button(f.root, 'Send message').click();
  await f.paint();
  assert.match(f.root.textContent!, /Delivery unknown/);
  assert.equal(f.input.value, 'pending');
  button(f.root, 'Send message').click();
  assert.equal(f.posts.length, 1);
  assert.deepEqual([f.input.readOnly, f.root.textContent!.includes('You have control')], [true, false]);
  button(f.root, 'I checked on my workstation, resume').click();
  await Promise.resolve();
  assert.deepEqual([f.input.readOnly, f.input.value, button(f.root, 'Send message').disabled], [false, 'pending', false]);
  assert.doesNotMatch(f.root.textContent!, /Delivery unknown/);
  assert.equal(f.posts.length, 1, 'the text waits for the person');
});

test('checking the workstation leaves neutral history until this attempt has a receipt', async t => {
  const f = await fixture(t, 502);
  f.grant();
  f.edit('check this send');
  button(f.root, 'Send message').click();
  await f.paint();
  button(f.root, 'I checked on my workstation, resume').click();
  await f.paint();
  const label = () => f.root.querySelector('.delivery-label')?.textContent?.trim();
  assert.equal(label(), 'Unconfirmed');
  f.edit('next draft');
  f.emit({ state: 'delivery', disposition: 'applied', inputId: f.posts[0].headers.get('idempotency-key') });
  await f.paint();
  assert.deepEqual([label(), f.input.value, f.posts.length], ['Received', 'next draft', 1]);
});

test('pane and session intents preserve the selection and Escape never answers a request', async t => {
  const f = await fixture(t);
  const workspace = f.root.querySelector('st-chat-code-workspace')!;
  const initial = f.root.querySelector('#conversation');
  const intents: string[] = [];
  workspace.addEventListener('st-pane-change', event => intents.push((event as CustomEvent).detail.pane));
  workspace.dispatchEvent(new f.window.CustomEvent('st-session-action', { detail: { id: 'stale', action: 'take' } }));
  assert.equal(f.socket.sent.filter(x => x.t === 'term.ctl').length, 0);
  f.grant();
  f.emit(approval);
  await f.paint();
  f.edit('same session');
  workspace.dispatchEvent(new f.window.CustomEvent('st-pane-change', { detail: { pane: 'terminal', open: true } }));
  const list = f.root.querySelector('aside')!;
  assert.equal(list.hidden, true);
  // The shared Drawer listens on its Svelte window, distinct from the fixture document.
  if (list.querySelector('.st-drawer')) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  else list.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await f.paint();
  assert.equal(list.hidden, true);
  assert.equal(f.posts.length, 0);
  assert.equal(f.input.value, 'same session');
  assert.deepEqual(intents, ['terminal']);
  same(f.root.querySelector('#conversation'), initial);
  assert.equal(f.root.querySelector('#terminal-panel'), null);
  assert.equal(f.socket.sent.filter(x => x.t === 'term.open').length, 1);
});

test('a replaced share clears the selection, writer and draft', async t => {
  const f = await fixture(t);
  f.grant();
  f.edit('private draft');
  f.emit(approval);
  await f.read();
  assert.ok(f.card());
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk',
    upserts: [{ ...work, shareRevision: 'replacement' }], removes: [] });
  same(f.root.querySelector('#conversation textarea'), null);
  same(f.card(), null);
  assert.equal(f.surfaces[0].disposed, true);
  const channel = f.socket.sent.filter(record => record.ch === address.ch);
  assert.equal(channel.at(-1)?.t, 'term.close');
  assert.deepEqual(channel.at(-2), { ...address, t: 'term.ctl', action: 'release', epoch: 7 });
  assert.equal(f.socket.sent.at(-1)?.t, 'credit');
  same(f.root.ownerDocument.activeElement, button(f.root, work.name!));
});

test('opt-out destroys visible text and the actionable view before late events', async t => {
  const f = await fixture(t);
  f.grant();
  f.edit('local text');
  f.emit({ delta: 'sensitive content' }, 'content_delta');
  f.emit(approval);
  await f.read();
  assert.match(f.root.textContent!, /sensitive content.*Check contents/s);
  f.socket.emit({ t: 'term.exit', ch: 2, sid: work.sid, reason: 'opt-out' });
  assert.equal(f.input.value, '');
  assert.ok(f.input.disabled);
  assert.equal(f.posts.length, 0);
  assert.doesNotMatch(f.root.textContent!, /sensitive content|Check contents/);
  assert.ok(!f.root.querySelector('[aria-label="Terminal output"]'));
});

test('a not-opted-in exit immediately clears the held composer and ignores a late grant', async t => {
  const f = await fixture(t);
  f.edit('unsent draft');
  f.socket.emit({ t: 'term.exit', ch: 2, sid: work.sid, reason: 'not-opted-in' });
  assert.equal(f.input.value, '');
  assert.ok(f.input.disabled);
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  await f.paint();
  assert.ok(f.input.disabled);
  assert.equal(f.posts.length, 0);
});

test('changing the source revision fences a held controller until a fresh grant', async t => {
  const f = await fixture(t);
  f.grant();
  f.edit('only after reauthorization');
  f.emit({ ...caps, revision: 5 });
  await f.paint();
  const send = button(f.root, 'Send message');
  assert.equal(send.disabled, false);
  send.click();
  assert.equal(f.socket.sent.filter(record => record.t === 'term.ctl').at(-1)?.action, 'release');
  assert.equal(f.posts.length, 0);
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'released', epoch: 7 });
  assert.equal(f.socket.sent.filter(record => record.t === 'term.ctl').at(-1)?.action, 'acquire');
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 8 });
  await f.paint();
  assert.deepEqual(f.posts.map(({ headers }) => headers.get('x-remote-epoch')), ['8']);
});

test('should keep an editable draft when control renewal receives no release reply', async t => {
  const f = await fixture(t);
  f.grant();
  const draft = 'retry after renewal';
  f.edit(draft);
  f.emit({ ...caps, revision: 5 });
  await f.paint();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const send = button(f.root, 'Send message');
  send.click();
  assert.deepEqual(f.socket.sent.filter(frame => frame.t === 'term.ctl').at(-1),
    { ...address, t: 'term.ctl', action: 'release', epoch: 7 });
  t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(send.getAttribute('aria-label'), 'Sending…');
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await Promise.resolve();
  assert.equal(send.getAttribute('aria-label'), 'Send message');
  assert.equal(send.disabled, false);
  assert.equal(f.input.readOnly, false);
  assert.equal(f.input.value, draft);
  assert.equal(f.posts.length, 0);

  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'released', epoch: 7 });
  assert.equal(f.socket.sent.filter(frame => frame.t === 'term.ctl').at(-1)?.action, 'release');
  send.click();
  assert.equal(f.socket.sent.filter(frame => frame.t === 'term.ctl').at(-1)?.action, 'acquire');
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 8 });
  assert.deepEqual(f.posts.map(({ headers }) => headers.get('x-remote-epoch')), ['8']);
});

for (const latch of ['killed', 'quarantined'] as const) {
  test(`should keep the conversation as the only view before and after ${latch}`, async t => {
    const f = await fixture(t);
    const hint = { t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlFromSiteSession: true,
      controlGrant: true, brokerFencePending: false, persisted: true, stateGeneration: '1' } as const;
    f.socket.emit({ ...hint, latches: [] });
    const tabs = () => f.root.querySelector('#terminal-panel, .remote-tabs');
    assert.equal(tabs(), null);
    f.socket.emit({ ...hint, latches: [latch] });
    assert.equal(tabs(), null);
  });
}

test('an oversized wire envelope leaves an editable draft and explains how to retry', async t => {
  const f = await fixture(t, 413);
  f.grant();
  const draft = '"'.repeat(4096);
  f.edit(draft);
  button(f.root, 'Send message').click();
  await f.paint();
  assert.equal(f.input.value, draft);
  assert.ok(!f.input.readOnly);
  assert.match(f.root.textContent!, /Message too large/);
});

test('a session explains missing conversation data only after discovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const app = mountRemote(f.root, { ...f, fetchImpl: () => new Promise(() => {}) });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit({ ...opened, chatViewRef: view });
  const said = () => f.root.querySelector('#conversation .status p')!.textContent;
  assert.equal(said(), 'Connecting…');
  t.mock.timers.tick(5_000);
  assert.equal(said(), 'This session has no conversation available here.');
});

test('discovery timeout keeps the draft until a qualified live snapshot arrives', async t => {
  const f = await fixture(t);
  const model = () => f.root.querySelector('.compose [aria-label="Model of the last answer"]');
  assert.equal(model()?.textContent?.trim(), 'Opus 4.6');
  f.grant();
  f.edit('retained');
  f.emit({ reason: 'unsupported' }, 'ping');
  await f.paint();
  assert.match(f.root.textContent!, /no conversation available here/);
  assert.equal(model(), null);
  assert.ok(button(f.root, 'Send message').disabled);
  assert.equal(f.root.querySelector('#terminal-panel'), null);
  // Pings are separate from the ordered journal. Start a new capabilities stream.
  f.emit({ ...caps, structuredDeltas: 'contract-only' }, 'status', 'view:other', 1);
  await f.paint();
  assert.ok(button(f.root, 'Send message').disabled);
  f.emit(caps, 'status', 'view:ready', 1);
  await f.paint();
  assert.equal(model()?.textContent?.trim(), 'Opus 4.6');
  assert.equal(button(f.root, 'Send message').disabled, false);
  assert.equal(f.input.value, 'retained');
  assert.equal(f.surfaces.length, 1);
  assert.equal(f.posts.length, 0);
});

test('a cut of the workstation leaves the conversation on screen, closed to input', async t => {
  const f = await fixture(t);
  f.grant();
  await f.paint();
  const conversation = f.root.querySelector<HTMLElement>('#conversation')!;
  assert.equal(conversation.hidden, false);
  f.edit('draft');
  f.socket.emit({ t: 'cat.snapshot.end', ch: 1, catSeq: 3, nodeId: 'desk', snapId: 'cut', partCount: 0, totalRows: 0,
    truncatedRows: 0, offline: true });
  await f.paint();
  assert.equal(conversation.hidden, false);
  assert.match(conversation.textContent!, /Reconnecting chat/);
  assert.equal(f.input.value, 'draft');
  assert.equal(button(f.root, 'Send message').disabled, true);
  assert.equal(f.posts.length, 0);
  f.socket.emit({ ...opened, chatViewRef: 'w'.repeat(32) });
  await f.paint();
  assert.match(conversation.textContent!, /Reconnecting chat/, 'the site refuses a view before the list is back');
  f.socket.emit(snapshotPart(4, 'desk', 'b', [work]));
  f.socket.emit(snapshotEnd(5, 'desk', 'b'));
  await f.paint();
  await f.paint();
  assert.equal(conversation.hidden, false);
  assert.doesNotMatch(conversation.textContent!, /Reconnecting chat/);
});

for (const cause of ['a silence of the site', 'a quarantine that a person lifts'] as const) {
  test(`after ${cause} the conversation comes back with its terminal, and so does what was being written`, async t => {
    const locked = cause.includes('quarantine');
    const f = await fixture(t);
    f.grant();
    f.edit('draft');
    f.emit({ delta: 'before it' }, 'content_delta', 'told', 1);
    await f.read();
    const conversation = f.root.querySelector<HTMLElement>('#conversation')!;
    assert.match(conversation.textContent!, /before it/);
    const site = (holds: boolean, stateGeneration: string, controlGrant = false) => f.socket.emit({ t: 'conn.state', ch: 0,
      mode: holds ? 'restricted' : 'full', control: holds && locked ? 'quarantined' : 'active', controlGrant,
      latches: holds && locked ? ['quarantined'] : [], brokerFencePending: holds && !locked, persisted: true, stateGeneration } as never);
    site(true, '2');
    if (!locked) f.socket.emit({ t: 'err', ch: address.ch, code: 'broker-generation-unconfirmed', retryable: true, resuming: true });
    await f.paint();
    assert.equal(conversation.textContent!.includes('before it'), !locked, 'a quarantine takes it away, a silence does not');

    site(false, '3');
    f.socket.emit(snapshotPart(3, 'desk', 'b', [work]));
    f.socket.emit(snapshotEnd(4, 'desk', 'b'));
    const asked = f.socket.sent.filter(({ t }) => t === 'term.open').map(({ ch }) => ch);
    assert.equal(asked.length, locked ? 2 : 1, 'the site kept the terminal during its silence alone');
    const ch = asked.at(-1)!;
    f.socket.emit({ ...opened, ch, chatViewRef: 'w'.repeat(32) });
    await f.paint();
    // The site tells its last turn again, then how it goes on.
    f.emit({ delta: 'before it' }, 'content_delta', 'told', 1);
    f.emit({ delta: ', and after it' }, 'content_delta', 'told', 2);
    f.emit({ finishReason: 'stop' }, 'done', 'told', 3);
    await f.read();
    assert.equal(conversation.textContent!.split('before it').length, 2, 'nothing is told twice');
    assert.match(conversation.textContent!, /before it, and after it/);
    assert.deepEqual([f.input.value, f.input.readOnly, f.input.disabled], ['draft', false, false]);
    site(false, '3', true);
    await f.paint();
    button(f.root, 'Send message').click();
    assert.equal(f.posts.length, 0);
    f.socket.emit({ ...address, ch, t: 'term.ctl.state', state: 'granted', epoch: 8 });
    await f.paint();
    assert.deepEqual(f.posts.map(({ headers, data }) => [headers.get('x-remote-view'), headers.get('x-remote-epoch'), data.content]), [['w'.repeat(32), '8', 'draft']]);
  });
}
