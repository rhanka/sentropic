import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GONE_MS } from '../src/ui/catalogue/absence.ts';
import { AWAY_MS } from '../src/ui/terminal/view.ts';
import { terminal } from './fixtures/broker/scenario.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { joined } from './fixtures/ui/joined.ts';
import { mountWithTerminal } from './fixtures/ui/standalone.ts';
import { messages } from '../src/ui/i18n/messages.ts';

const timeout = 5_000;
const CUT = messages['workstation.gone'].en;
const offline = (catSeq: number) => ({ t: 'cat.snapshot.end', ch: 1, catSeq, nodeId: 'desk', snapId: 'cut', partCount: 0,
  totalRows: 0, truncatedRows: 0, offline: true }) as const;

test('a short cut of the workstation keeps the terminal, its content and its control', { timeout }, async t => {
  const j = await joined(t);
  const page = j.pages[0];
  const before = page.sent.length;
  const given = () => page.sent.slice(before).filter(record => record.t !== 'credit');
  j.drop();
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut', status: CUT });
  assert.deepEqual(given(), [], 'the page gives nothing up');
  j.type();
  assert.deepEqual(given(), [], 'nothing typed leaves during the cut');

  const back = j.s.node();
  const again = back.socket.last('term.open');
  assert.equal(again.afterSeq, 1, 'the output resumes where it stopped');
  back.opened(again.ch, 7);
  back.receive({ t: 'term.in.ack', ch: again.ch, inSeq: 1, result: 'applied' });
  back.receive({ t: 'term.in.synced', ch: again.ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 1, evicted: false });
  j.output(back, 2, ', after it');
  assert.equal(j.shown().status, CUT, 'the list has not confirmed the session yet');
  j.type();
  assert.equal(back.socket.all('term.in').length, 0);

  back.catalogue();
  j.pump();
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut, after it', status: 'You have control' });
  assert.equal(j.f.surfaces.length, 1, 'the same screen all along');
  j.type();
  assert.equal(back.socket.all('term.in').length, 1);
  assert.equal(page.sent.some(({ t: type }) => type === 'term.close' || type === 'resume'), false);
});

for (const code of ['audit-unavailable', 'broker-generation-unconfirmed', 'authority-expired', 'host-unavailable']) {
  test(`a temporary workstation refusal (${code}) keeps the same screen and replays only output`, { timeout }, async t => {
    const j = await joined(t);
    const { node, pages } = j;
    const ch = node.socket.last('term.open').ch;
    node.receive({ t: 'err', ch, code, retryable: code === 'host-unavailable' });
    j.pump();
    assert.equal(pages[0].sent.some(r => r.t === 'term.close'), false);
    assert.equal(j.shown().status, messages['terminal.resuming'].en);
    j.type();
    j.s.service.sweep();
    assert.equal(node.socket.last('term.open').ch, ch);
    j.s.service.reconfirmObservations();
    const request = node.socket.last('term.open');
    assert.notEqual(request.ch, ch);
    assert.equal(request.afterSeq, 1);
    node.opened(request.ch);
    j.output(node, 2, ', after it');
    assert.equal(j.shown().text, 'before the cut, after it');
    assert.equal(j.f.surfaces.length, 1);
    assert.equal(node.socket.all('term.in').length, 1);
  });
}

test('a site that holds keeps the terminal on screen, then goes on after what is there, with no key sent again', { timeout }, async t => {
  const f = browserFixture();
  const app = mountWithTerminal(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit(opened);
  socket.emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('before') });
  const state = { t: 'conn.state', ch: 0, mode: 'restricted', reason: 'broker-generation-unconfirmed', control: 'active', controlGrant: false,
    latches: [], brokerFencePending: true, persisted: true, stateGeneration: '2' } as const;
  const now = () => [f.root.querySelector('#terminal-panel [role="status"]')?.textContent, Buffer.concat(f.surfaces[0].chunks).toString()];
  socket.emit(state);
  socket.emit({ t: 'err', ch: 2, code: 'broker-generation-unconfirmed', retryable: true, resuming: true });
  socket.emit(state);
  assert.deepEqual(now(), [messages['terminal.resuming'].en, 'before']);
  f.surfaces[0].callbacks.key('x');
  socket.emit({ ...state, mode: 'full', reason: undefined, brokerFencePending: false, stateGeneration: '3' });
  // The site opens this channel again by itself.
  socket.emit({ ...opened, latestSeq: 1 });
  socket.emit({ ...address, t: 'term.out', firstSeq: 2, lastSeq: 2, seg: 0, segLast: true, dataB64: btoa(', after') });
  assert.deepEqual(now(), [messages['control.released'].en, 'before, after']);
  const sent = socket.sent.filter(r => r.t !== 'credit') as { t: string; ch: number; afterSeq?: number | null }[];
  assert.deepEqual(sent.map(r => [r.t, r.ch, r.afterSeq]), [['term.open', 2, null]]);
});

test('the workstation refusing a resize on an expired lease leaves observation open', { timeout }, async t => {
  const j = await joined(t);
  const ch = j.node.socket.last('term.open').ch;
  j.node.receive({ t: 'err', ch, code: 'lease-expired', retryable: false });
  j.output(j.node, 2, ', read only');
  j.type();
  assert.equal(j.shown().text, 'before the cut, read only');
  assert.equal(j.node.socket.all('term.in').length, 1);
  assert.equal(j.pages[0].sent.some(r => r.t === 'term.close'), false);
});

test('a session withdrawn during the cut closes when the workstation returns', { timeout }, async t => {
  const j = await joined(t);
  j.drop();
  const back = j.s.node();
  back.receive({ v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.end', nodeId: 'node', snapId: 'none', partCount: 0,
    totalRows: 0, truncatedRows: 0 }, 180);
  j.pump();
  assert.equal(j.shown().panels, 0);
  assert.equal(j.f.surfaces[0].disposed, true);
});

test('a first capacity refusal still offers a retry while the original channel can open itself', { timeout }, async t => {
  const f = browserFixture();
  const app = mountWithTerminal(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit({ t: 'err', ch: 2, code: 'capacity', retryable: true, resuming: true });
  assert.equal(button(f.root, 'Try again').hidden, false);
  assert.equal(f.root.querySelector('#terminal-panel [role="status"]')?.textContent, messages['refused.capacity'].en);
  socket.emit(opened);
  assert.equal(button(f.root, 'Try again').hidden, true);
  assert.equal(socket.sent.some(r => r.t === 'term.close'), false);
  assert.equal(button(f.root, 'Take control').disabled, false);
});

for (const [reason, key] of [
  ['killed', 'terminal.closedByStop'], ['node-quarantined', 'refused.node-quarantined'],
  ['public-key-revoked', 'terminal.keyRevoked'], ['restrictive-pending', 'terminal.restrictionPending'],
  ['timebox-expired', 'refused.timebox-expired'], ['session-expired', 'terminal.sessionExpired'],
  ['not-opted-in', 'refused.excluded'], ['opt-out', 'terminal.optOut'], ['stale-incarnation', 'refused.stale-incarnation'],
] as const) {
  test(`the terminal explains ${reason} in both languages and ignores late output`, { timeout }, async t => {
    const f = browserFixture();
    const app = mountWithTerminal(f.root, { ...f, autoReconnect: true });
    t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
    const [socket] = f.sockets;
    socket.ready();
    socket.emit(snapshotPart(1, 'desk', 'a', [work]));
    socket.emit(snapshotEnd(2, 'desk', 'a'));
    openConversation(f.root, work.name!).click();
    socket.emit(opened);
    socket.emit({ t: 'term.exit', ch: 2, sid: work.sid, reason });
    const status = () => f.root.querySelector('#terminal-panel [role="status"]')?.textContent;
    assert.notEqual(status(), messages['terminal.ended'].en);
    assert.equal(status(), messages[key].en);
    socket.emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('late') });
    assert.deepEqual(f.surfaces[0].chunks, []);
    socket.handlers.close();
    f.window.document.documentElement.lang = 'fr';
    app.localize();
    assert.equal(status(), messages[key].fr);
  });
}

test('a stop during the cut empties the screen, and the wait says nothing over it', { timeout }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const app = mountWithTerminal(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit(opened);
  socket.emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('secret') });
  socket.emit(offline(3));
  assert.equal(f.surfaces[0].chunks.length, 1);
  socket.emit({ t: 'conn.state', ch: 0, mode: 'restricted', control: 'killed', controlGrant: false, latches: ['killed'],
    brokerFencePending: false, persisted: true, stateGeneration: '2' } as never);
  const status = () => f.root.querySelector('#terminal-panel [role="status"]')?.textContent;
  assert.deepEqual([status(), f.surfaces[0].chunks.length], [messages['terminal.closedByStop'].en, 0]);
  t.mock.timers.tick(AWAY_MS);
  assert.equal(status(), messages['terminal.closedByStop'].en);
});

test('a control withdrawn during the cut does not come back with the workstation', { timeout }, async t => {
  const j = await joined(t);
  j.drop();
  j.s.service.releaseAllLeases();
  j.pump();
  const back = j.s.node();
  back.opened();
  back.catalogue();
  j.pump();
  assert.equal(j.shown().status, 'Viewing only');
  j.type();
  assert.equal(back.socket.all('term.in').length, 0);
});

test('after two minutes the terminal says what to run on the workstation, keeps the content, and still resumes, without control', { timeout }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const j = await joined(t);
  j.drop();
  j.s.clock.advance(GONE_MS);
  t.mock.timers.tick(GONE_MS - 1);
  j.pump();
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut', status: CUT });
  t.mock.timers.tick(1);
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut', status: messages['workstation.late'].en });
  const back = j.s.node();
  back.opened();
  back.catalogue();
  j.output(back, 2, ', after it');
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut, after it', status: 'Viewing only' });
  j.type();
  assert.equal(back.socket.all('term.in').length, 0, 'the control ended with the 30 seconds');
  assert.equal(button(j.f.root, 'Take control again').disabled, false);
});

test('a page that reconnects while the workstation is away waits for it too', { timeout }, async t => {
  for (const listed of [false, true]) {
    const j = await joined(t);
    button(j.f.root, 'Release control').click();
    j.pump();
    j.drop();
    if (listed) await j.s.browser();
    j.pages[0].cut();
    // Another page keeps the workstation known. Its link is back but its list is not: an empty
    // list would close the terminal.
    const early = listed ? j.s.node() : undefined;
    j.retries.pop()!();
    await j.pages[1].open();
    assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut', status: messages['terminal.resuming'].en }, `listed ${listed}`);
    const back = early ?? j.s.node();
    back.catalogue();
    j.pump();
    back.opened();
    j.output(back, 2, ', after it');
    assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut, after it', status: 'Viewing only' }, `listed ${listed}`);
  }
});

test('a cut in the middle of a full repaint starts it over on another channel', { timeout }, async t => {
  const f = browserFixture();
  const app = mountWithTerminal(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  socket.emit(opened);
  socket.emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('old') });
  socket.emit({ ...opened, gap: true });
  socket.emit({ ...address, t: 'term.out', firstSeq: 9, lastSeq: 9, seg: 0, segLast: false,
    dataB64: Buffer.alloc(16_384, 65).toString('base64') });
  socket.emit(offline(3));
  assert.equal(Buffer.concat(f.surfaces[0].chunks).toString(), 'old', 'the last whole screen stays');
  socket.emit({ ...snapshotPart(4, 'desk', 'b', [work]) });
  const before = socket.sent.length;
  socket.emit(snapshotEnd(5, 'desk', 'b'));
  const open = socket.sent.slice(before).find(record => record.t === 'term.open');
  assert.deepEqual(open && [open.ch, open.afterSeq], [3, null]);
  assert.equal(f.surfaces[0].chunks.length, 0);
});

test('returning to the page or to the network reconnects at once, and only a waiting page', { timeout }, async t => {
  const f = browserFixture();
  const waits: (() => void)[] = [];
  const app = mountWithTerminal(f.root, { ...f, autoReconnect: true, schedule(_ms, retry) { waits.push(retry); return () => {}; } });
  t.after(async () => { await f.window.happyDOM.close(); });
  const show = () => f.window.document.dispatchEvent(new f.window.Event('visibilitychange'));
  f.sockets[0].ready();
  show();
  assert.equal(f.sockets.length, 1, 'a live page stays on its connection');
  f.sockets[0].handlers.close();
  show();
  assert.equal(f.sockets.length, 2);
  f.window.dispatchEvent(new f.window.Event('online'));
  assert.equal(f.sockets.length, 2, 'an attempt in progress is left alone');
  f.sockets[1].handlers.close();
  f.window.dispatchEvent(new f.window.Event('online'));
  assert.equal(f.sockets.length, 3);
  f.sockets[2].handlers.close();
  app.dispose();
  show();
  assert.equal(f.sockets.length, 3);
});

test('a try that fails as the network comes back is made again after a second, not after the last wait', { timeout }, async t => {
  const f = browserFixture();
  const waits: number[] = [];
  let retry = () => {};
  const app = mountWithTerminal(f.root, { ...f, autoReconnect: true, schedule(ms, run) { waits.push(ms); retry = run; return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  f.sockets[0].ready();
  f.sockets[0].handlers.close();
  for (const index of [1, 2, 3]) { retry(); f.sockets[index].handlers.close(); }
  assert.deepEqual(waits, [1000, 2000, 4000, 4000]);
  const online = () => f.window.dispatchEvent(new f.window.Event('online'));
  online();
  f.sockets[4].handlers.close();
  assert.equal(waits.at(-1), 1000);
  for (const index of [5, 6]) { retry(); f.sockets[index].handlers.close(); }
  retry();
  online();
  assert.equal(f.sockets.length, 8, 'a try that is on its way is left alone');
  f.sockets[7].handlers.close();
  assert.deepEqual(waits.slice(5), [2000, 4000, 1000], 'it began before the network was back');
});

test('a page tries its link again within four seconds while the person looks at it, and less often out of sight', { timeout }, async t => {
  const f = browserFixture();
  const waits: number[] = [];
  let retry = () => {};
  const app = mountWithTerminal(f.root, { ...f, autoReconnect: true, schedule(ms, run) { waits.push(ms); retry = run; return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  let sight = 'visible';
  Object.defineProperty(f.window.document, 'visibilityState', { get: () => sight });
  const fails = (times: number) => {
    for (let time = 0; time < times; time++) { f.sockets.at(-1)!.handlers.close(); retry(); }
    return waits.splice(0);
  };
  f.sockets[0].ready();
  assert.deepEqual(fails(6), [1000, 2000, 4000, 4000, 4000, 4000]);
  sight = 'hidden';
  assert.deepEqual(fails(1), [15000]);
  f.sockets.at(-1)!.ready();
  assert.deepEqual(fails(6), [1000, 2000, 4000, 8000, 15000, 15000]);
});

test('a page back from a cut can take control on the first press after the workstation answers', { timeout }, async t => {
  const j = await joined(t);
  const back = async (page: number) => {
    j.pages[page - 1].cut();
    j.retries.pop()!();
    await j.pages[page].open();
    j.node.opened(undefined, 7);
    j.pump();
  };
  const take = () => button(j.f.root, 'Take control again');
  const checked = () => {
    j.node.receive({ t: 'term.in.synced', ch: j.node.socket.last('term.in.sync').ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false });
    j.pump();
  };
  await back(1);
  assert.equal(j.shown().status, messages['terminal.inputChecking'].en);
  j.type();
  checked();
  assert.equal(take().disabled, false);
  assert.equal(j.node.socket.last('term.ctl').action, 'release', 'no automatic takeover');
  take().click();
  j.pump();
  assert.equal(j.shown().status, messages['control.requesting'].en);
  assert.equal(j.node.socket.last('term.ctl').action, 'acquire', 'the old channel can close during grace');
  j.type();
  j.node.receive({ t: 'term.ctl.state', ch: j.node.socket.last('term.open').ch, ...terminal, state: 'granted', epoch: 8 });
  j.pump();
  assert.equal(j.shown().status, 'You have control');
  assert.equal(j.pages[1].sent.some(record => record.t === 'term.in'), false, 'no keys sent or replayed');
  j.type();
  assert.equal(j.node.socket.last('term.in').epoch, 8);
});

for (const when of ['before', 'during']) test(`a press after a loss ${when} sync waits for the broker's answer`, { timeout }, async t => {
  const j = await joined(t);
  j.pages[0].cut();
  if (when === 'before') j.s.service.releaseAllLeases();
  j.retries.pop()!();
  await j.pages[1].open();
  j.node.opened(undefined, 7);
  const { ch } = j.node.socket.last('term.in.sync');
  // A workstation can report a loss, but cannot mark the broker's sync complete.
  const loss = { t: 'term.ctl.state', ch, ...terminal, state: 'released', epoch: 7, syncEnded: true } as const;
  if (when === 'during') j.node.receive(loss);
  j.pump();
  const requests = () => j.pages[1].sent.filter(record => record.t === 'term.ctl' && record.action === 'acquire');
  button(j.f.root, 'Take control again').click();
  j.pump();
  assert.equal(requests().length, 0);
  j.node.receive({ t: 'err', ch, code: 'not-controller', retryable: false });
  j.pump();
  assert.equal(requests().length, 1);
  assert.equal(j.node.socket.last('term.ctl').action, 'acquire');
});

test('a workstation that refuses sync on its return lets the page ask again', { timeout }, async t => {
  const j = await joined(t);
  j.drop();
  const back = j.s.node();
  back.opened(undefined, 7);
  back.catalogue();
  back.receive({ t: 'err', ch: back.socket.last('term.in.sync').ch, code: 'not-controller', retryable: false });
  j.pump();
  button(j.f.root, 'Take control again').click();
  j.pump();
  assert.equal(back.socket.last('term.ctl').action, 'acquire');
});

test('a request for control is not lost either when the workstation leaves before it has confirmed the last keys', { timeout }, async t => {
  const j = await joined(t);
  j.pages[0].cut();
  j.retries.pop()!();
  await j.pages[1].open();
  j.node.opened(undefined, 7);
  j.pump();
  j.drop();
  const back = j.s.node();
  back.opened(undefined, 7);
  back.catalogue();
  j.pump();
  assert.equal(j.shown().status, messages['terminal.inputChecking'].en);
  back.receive({ t: 'term.in.synced', ch: back.socket.last('term.in.sync').ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false });
  j.pump();
  const take = button(j.f.root, 'Take control again');
  take.click();
  j.pump();
  // The old channel went with the link. It cannot be closed on this one.
  assert.equal(j.shown().status, messages['control.refused-kept'].en);
  assert.equal(take.disabled, false);
  j.s.clock.advance(30_000);
  j.pump();
  assert.equal(back.socket.all('term.ctl').some(record => record.action === 'acquire'), false);
  take.click();
  j.pump();
  assert.equal(back.socket.last('term.ctl').action, 'acquire');
});
