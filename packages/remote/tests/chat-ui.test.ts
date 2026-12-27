import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { OPEN_TIMEOUT_MS } from '../src/ui/terminal/view.ts';

const qualified = 'installed-qualified';
const caps = { state: 'capabilities', revision: 4, readyForInput: true, structuredDeltas: qualified,
  literalInput: qualified, completePermissionContext: qualified, permissionResponse: qualified };
const approval = { state: 'approval_required', approvalId: 'alias', displayId: 'display', toolCallId: 'call',
  toolName: 'Read', argsDigest: 'a'.repeat(64), scope: 'file', detail: 'Check contents', target: 'README',
  expiresAt: Date.now() + 60000 };
const view = 'v'.repeat(32);

async function fixture(t: TestContext, reply = 202) {
  const f = browserFixture();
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
  const app = mountRemote(f.root, { ...f, fetchImpl });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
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
    button(f.root, 'Take control').click();
    socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  }
  return { ...f, app, socket, edit, input, grant, emit, posts, paint, read, card };
}

test('mobile chat keeps literal drafts through panes and only clears on the native receipt', async t => {
  const { root, posts, edit, input, socket, surfaces, grant, window, emit, paint } = await fixture(t);
  const message = '  café 👋  ';
  const send = button(root, 'Send message');
  assert.ok(send.disabled);
  edit(message);
  const sources: string[] = [];
  root.addEventListener('st-submit', event => sources.push((event as CustomEvent).detail.source));
  assert.equal(send.getAttribute('aria-label'), 'Send message');
  assert.ok(!send.disabled);
  grant();
  same(button(root, 'Send message'), send);
  assert.ok(!send.disabled);
  same(input.ownerDocument.activeElement, input);
  surfaces[0].callbacks.key('x');
  assert.ok(!socket.sent.some(row => row.t === 'term.in'));
  button(root, 'Terminal').click();
  button(root, 'Conversation').click();
  assert.equal(input.value, message);
  assert.equal(surfaces.length, 1);
  input.dispatchEvent(new window.Event('compositionstart', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  input.dispatchEvent(new window.Event('compositionend', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
  assert.equal(posts.length, 0);
  send.click();
  send.click();
  await paint();
  assert.equal(posts.length, 1);
  assert.deepEqual(sources, ['submit']);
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
  const legacy = f.root.querySelector('st-chat-thread') as any;
  if (legacy) {
    const [message] = legacy.props.messages;
    assert.deepEqual([message.role, message.status], ['assistant', 'processing']);
    const block = message.blocks.at(-1);
    assert.deepEqual([block.controlled, block.cancelValue, block.disabled, block.target, block.choices], [true, null, true, approval.target, []]);
    assert.doesNotMatch(JSON.stringify(block), /argsDigest|alias/, 'what only the workstation needs stays out of the page');
    assert.deepEqual([...card.querySelectorAll('button')].map((button) => button.textContent), ['Answer in the terminal']);
  } else {
    assert.match(card.textContent!, /README/);
    assert.match(card.textContent!, /Answer on the workstation/);
    assert.doesNotMatch(card.outerHTML, /argsDigest|alias|a{64}/);
    assert.equal(card.querySelectorAll('button, input').length, 0);
    assert.ok(button(f.root, 'Open the workstation view'));
  }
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
  assert.match(f.root.textContent!, /A permission is pending/);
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

test('one gesture leads from a request to the terminal, with control asked for', async t => {
  const f = await fixture(t);
  f.emit(approval);
  await f.read();
  const answer = f.root.querySelector<HTMLButtonElement>('.st-chatPermission button, #conversation button.elsewhere')!;
  const terminal = f.root.querySelector<HTMLElement>('#terminal-panel')!;
  const moves: string[] = [];
  Object.assign(f.surfaces[0], { settle() { moves.push('settle'); }, toEnd() { moves.push('end'); } });
  assert.equal(terminal.hidden, true);
  answer.click();
  assert.deepEqual(moves, ['settle', 'end'], 'the terminal goes to its place, whatever the browser says of its size, then to the question');
  assert.deepEqual([terminal.hidden, f.root.querySelector<HTMLElement>('#conversation')!.hidden], [false, true]);
  assert.deepEqual(f.socket.sent.at(-1), { ...address, t: 'term.ctl', action: 'acquire' });
  answer.click();
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.ctl').length, 1, 'control is asked for once');
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  assert.ok(terminal.contains(f.root.ownerDocument.activeElement), 'the person stays in front of the question');
  moves.length = 0;
  button(f.root, 'Conversation').click();
  assert.deepEqual(moves, ['settle'], 'the terminal knows that it leaves the screen');
  answer.click();
  assert.equal(terminal.hidden, false);
  assert.deepEqual(moves, ['settle', 'settle', 'end']);
  assert.equal(f.socket.sent.filter(({ t }) => t === 'term.ctl').length, 1, 'nor when it is there');
  assert.equal(f.posts.length, 0);
});

test('in doubt, the tap on a request says next to the keys what comes first and what to press, and forces nothing', async t => {
  const f = await fixture(t, 502);
  f.grant();
  f.edit('pending');
  button(f.root, 'Send message').click();
  await f.paint();
  f.emit(approval);
  await f.read();
  const key = button(f.root, '1');
  const said = () => key.closest('.st-chatComposer')!.previousElementSibling!.textContent;
  const asked = () => f.socket.sent.filter(({ t }) => t === 'term.ctl').length;
  f.root.querySelector<HTMLButtonElement>('.st-chatPermission button, #conversation button.elsewhere')!.click();
  assert.equal(said(), 'The keys are closed: your last input is not confirmed. Check it in the terminal, then select “I checked, resume” at the top of this page.');
  assert.deepEqual([asked(), key.disabled], [1, true], 'the doubt holds until the person has looked');
  f.root.ownerDocument.documentElement.lang = 'fr';
  f.app.localize();
  assert.match(said()!, /^Touches fermées.*«\sJ’ai vérifié, reprendre\s» en haut de cette page\.$/, 'also in another language');
  button(f.root, 'J’ai vérifié, reprendre').click();
  assert.deepEqual([asked(), key.disabled, said()], [1, false, '']);
});

test('a request of a session that was closed leads nowhere, also not in the next one', async t => {
  const f = await fixture(t);
  f.emit(approval);
  await f.read();
  const answer = f.root.querySelector<HTMLButtonElement>('.st-chatPermission button, #conversation button.elsewhere')!;
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...work, sid: 'session-2', name: 'Another work' }], removes: [] });
  openConversation(f.root, 'Another work').click();
  f.socket.emit({ ...opened, ch: 3, sid: 'session-2' });
  assert.equal(button(f.root, 'Take control').disabled, false);
  answer.click();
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
  button(f.root, 'I checked, resume').click();
  await Promise.resolve();
  assert.deepEqual([f.input.readOnly, f.input.value, button(f.root, 'Send message').disabled], [false, 'pending', false]);
  assert.doesNotMatch(f.root.textContent!, /Delivery unknown/);
  assert.equal(f.posts.length, 1, 'the text waits for the person');
});

test('pane and session intents preserve the selection and Escape never answers a request', async t => {
  const f = await fixture(t);
  const workspace = f.root.querySelector('st-chat-code-workspace')!;
  const initial = f.root.querySelector('#terminal-panel');
  const intents: string[] = [];
  workspace.addEventListener('st-pane-change', event => intents.push((event as CustomEvent).detail.pane));
  workspace.dispatchEvent(new f.window.CustomEvent('st-session-action', { detail: { id: 'stale', action: 'take' } }));
  assert.equal(f.socket.sent.filter(x => x.t === 'term.ctl').length, 0);
  f.grant();
  f.emit(approval);
  await f.paint();
  f.edit('same session');
  button(f.root, 'Back to the sessions').click();
  const list = f.root.querySelector('aside')!;
  assert.equal(list.hidden, false);
  // The shared Drawer listens on its Svelte window, distinct from the fixture document.
  if (list.querySelector('.st-drawer')) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  else list.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await f.paint();
  assert.equal(list.hidden, true);
  assert.equal(f.posts.length, 0);
  assert.equal(f.input.value, 'same session');
  assert.deepEqual(intents, ['sessions']);
  same(f.root.querySelector('#terminal-panel'), initial);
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
  assert.equal(f.root.ownerDocument.activeElement?.textContent, 'Back to the list');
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
  test(`should keep the terminal tab available before and after ${latch}`, async t => {
    const f = await fixture(t);
    const hint = { t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlFromSiteSession: true,
      controlGrant: true, brokerFencePending: false, persisted: true, stateGeneration: '1' } as const;
    f.socket.emit({ ...hint, latches: [] });
    const tabs = button(f.root, 'Terminal').parentElement!;
    assert.equal(tabs.hidden, false);
    f.socket.emit({ ...hint, latches: [latch] });
    assert.equal(tabs.hidden, false);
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

test('a page says that a session has a terminal only once it knows it, not while the conversation is on its way', async t => {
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
  const said = () => f.root.querySelector('[slot=header-actions] [role=status]')!.textContent;
  assert.equal(said(), 'Viewing only');
  t.mock.timers.tick(5_000);
  assert.equal(said(), 'Viewing only · Terminal only');
});

test('discovery timeout shows terminal only until a qualified live snapshot arrives', async t => {
  const f = await fixture(t);
  f.grant();
  f.edit('retained');
  f.emit({ reason: 'unsupported' }, 'ping');
  await f.paint();
  assert.match(f.root.textContent!, /No conversation here yet/);
  assert.ok(button(f.root, 'Send message').disabled);
  assert.equal(f.root.querySelector<HTMLElement>('#terminal-panel')?.hidden, false);
  // Pings are separate from the ordered journal. Start a new capabilities stream.
  f.emit({ ...caps, structuredDeltas: 'contract-only' }, 'status', 'view:other', 1);
  await f.paint();
  assert.ok(button(f.root, 'Send message').disabled);
  f.emit(caps, 'status', 'view:ready', 1);
  await f.paint();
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
    button(f.root, 'Take control again').click();
    f.socket.emit({ ...address, ch, t: 'term.ctl.state', state: 'granted', epoch: 8 });
    button(f.root, 'Send message').click();
    await f.paint();
    assert.deepEqual(f.posts.map(({ headers, data }) => [headers.get('x-remote-view'), headers.get('x-remote-epoch'), data.content]), [['w'.repeat(32), '8', 'draft']]);
  });
}
