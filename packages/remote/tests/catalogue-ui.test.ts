import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

/** The name of the sign of a row, as a screen reader says it. */
const signOf = (row: Element) => row.querySelector('[data-session-detail][role="img"]')!.getAttribute('aria-label');
const sessionText = (row: Element) => [...row.querySelectorAll(".st-agentRow__name, [data-session-detail]")]
  .map(part => part.textContent).join("");

test('should publish independent node snapshots atomically and display omitted sessions', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  assert.deepEqual(socket.sent[0], {
    t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  });
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  assert.doesNotMatch(fixture.root.textContent!, /Build review/);
  socket.emit(snapshotEnd(2, 'desk', 'a', 3));
  socket.emit(snapshotPart(3, 'laptop', 'b', [{ ...work, name: 'Read only', operable: false }]));
  socket.emit(snapshotEnd(4, 'laptop', 'b'));
  socket.emit(snapshotPart(5, 'desk', 'c', [{ ...work, name: '<b>Replacement</b>' }]));
  assert.match(fixture.root.textContent!, /Build review.*3 sessions omitted/s);
  socket.emit(snapshotEnd(6, 'desk', 'c'));
  assert.match(fixture.root.textContent!, /<b>Replacement<\/b>/);
  same(fixture.root.querySelector('b'), null);
  assert.doesNotMatch(fixture.root.textContent!, /Build review|sessions omitted/);
  assert.match(fixture.root.textContent!, /Read only.*Unavailable/s);
  assert.equal(fixture.root.querySelectorAll('[data-session-id]:not([aria-disabled])').length, 1);
});

test('should purge old rows, staged data, terminal and late socket callbacks when switching tenants', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [previous] = fixture.sockets;
  previous.ready();
  previous.emit(snapshotPart(1, 'desk', 'a', [work]));
  previous.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(fixture.root, work.name!).click();
  previous.emit(opened);
  previous.emit(snapshotPart(3, 'desk', 'pending', [{ ...work, name: 'Old staged title' }]));
  app.switchTenant();
  assert.equal(previous.closed, true);
  assert.deepEqual(previous.sent.at(-1), { t: 'term.close', ch: 2, sid: work.sid });
  assert.equal(fixture.surfaces[0].disposed, true);
  const next = fixture.sockets[1];
  next.ready();
  previous.emit(snapshotEnd(4, 'desk', 'pending'));
  previous.handlers.close();
  next.emit(snapshotPart(1, 'desk', 'a', [{ ...work, name: 'Other tenant' }]));
  next.emit(snapshotEnd(2, 'desk', 'a'));
  assert.doesNotMatch(fixture.root.textContent!, /Build review|Old staged title|Disconnected/);
  assert.match(fixture.root.textContent!, /Other tenant/);
  same(fixture.root.querySelector('[aria-label="Terminal output"]'), null);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('session navigation retains focus and marks only the selected workstation across updates', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  // The same session identifier on two workstations: two sessions.
  const other = { ...work, name: 'Nightly run' };
  socket.emit(snapshotPart(3, 'studio', 'b', [other]));
  socket.emit(snapshotEnd(4, 'studio', 'b'));
  const updated = () => button(fixture.root, other.name);
  assert.equal(sessionText(updated()), 'Nightly run', 'a sign has no word next to it');
  assert.equal(updated().dataset.tool, '1', 'the tool has its local mark only');
  assert.equal(signOf(updated()), 'session open');
  assert.doesNotMatch(fixture.root.innerHTML, /desk|studio/, 'the identifier of a workstation is not its name');
  updated().focus();
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 5, nodeId: 'studio', upserts: [{ ...other, workStatus: 'idle' }], removes: [] });
  same(fixture.root.ownerDocument.activeElement, updated());
  assert.equal(signOf(updated()), 'idle');
  updated().click();
  assert.equal(fixture.surfaces.length, 1, 'the selected row opens one channel');
  socket.emit(opened);
  assert.equal(updated().getAttribute('aria-current'), 'true');
  assert.equal(fixture.root.querySelectorAll('[aria-current]').length, 1);
  assert.ok(fixture.root.querySelector('main#main-panel #conversation:not([hidden])'));
  assert.equal(fixture.root.querySelector('#terminal-panel'), null);
  updated().click();
  assert.equal(fixture.surfaces.length, 1);
  same(fixture.root.querySelector('[aria-current]'), updated());
});

test('the name of the workstation shows once it comes, next to the title, and leaves with its link', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, { ...f, autoReconnect: true, schedule: () => () => {} });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  const station = () => f.root.querySelector('.remote-station')!.textContent;
  let catSeq = 0;
  const list = (workstationName?: string, nodeId = 'desk') => {
    socket.emit(snapshotPart(++catSeq, nodeId, 'a', [work]));
    socket.emit({ ...snapshotEnd(++catSeq, nodeId, 'a'), workstationName } as ReturnType<typeof snapshotEnd>);
  };
  socket.ready();
  list();
  assert.equal(station(), '', 'nothing waits for it, and nothing stands in for it');
  list('desk');
  assert.equal(station(), '', 'an identifier is not a name');
  list('<b>Bureau</b>');
  assert.equal(station(), '<b>Bureau</b>', 'as text');
  same(f.root.querySelector('b'), null);
  list('Bureau de Zoé 🌻');
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId: 'desk', upserts: [{ ...work, workStatus: 'idle' }], removes: [] });
  assert.equal(station(), 'Bureau de Zoé 🌻');
  assert.equal(f.root.querySelectorAll('[data-zone=tree] h2, [data-zone=tree] h3').length, 0, 'one workstation is not a group');
  socket.emit({ t: 'cat.snapshot.end', ch: 1, catSeq: ++catSeq, nodeId: 'desk', snapId: 'b', partCount: 0, totalRows: 0, truncatedRows: 0, offline: true });
  assert.equal(station(), '');
  assert.match(f.root.textContent!, /Build review.*workstation away/s, 'its sessions stay');
  list('Bureau de Zoé 🌻');
  list('Portable', 'laptop');
  assert.equal(station(), '');
  assert.deepEqual([...f.root.querySelectorAll('.st-chatSessionList__meta')].map((row) => /Bureau de Zoé 🌻|Portable/u.exec(row.textContent!)?.[0]), ['Bureau de Zoé 🌻', 'Portable']);
  socket.handlers.close();
  assert.doesNotMatch(f.root.textContent!, /Zoé|Portable/);
});

test('excluded and replaced rows have no usable selection handle', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  const list = f.root.querySelector('.remote-pane') as any;
  const idOf = () => list.querySelector('[data-session-id]').dataset.sessionId;
  const prior = openConversation(f.root, 'Build review');
  const id = idOf();
  assert.doesNotMatch(f.root.innerHTML, new RegExp(work.sid), 'no identifier of the workstation is on the page');
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...work, excluded: true }], removes: [] });
  prior.click();
  assert.match(list.textContent!, /Not shared/);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 4, nodeId: 'desk', upserts: [{ ...work, workStatus: 'paused' }], removes: [] });
  const restored = openConversation(f.root, 'Build review');
  assert.equal(idOf(), id, 'the same share of the same process');
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 5, nodeId: 'desk', upserts: [{ ...work, incarnation: 'next' }], removes: [] });
  assert.notEqual(idOf(), id);
  restored.click();
  prior.click();
  assert.equal(f.surfaces.length, 0, 'an old tap never reaches another process');
});

test('the list marks what was said since a session was open, and holds its places under a finger', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  const list = f.root.querySelector('.remote-pane') as any;
  const other = { ...work, sid: 'session-2', name: 'Release notes', workStatus: 'idle' };
  const row = (name: string) => button(list, name).textContent!;
  let catSeq = 2;
  const update = (...upserts: object[]) => socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId: 'desk', upserts, removes: [] } as any);
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work, { ...other, summary: { lastLine: 'Draft ready' } } as any]));
  socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: 2 });
  assert.match(row('Release notes'), /Draft ready$/, 'nothing is new on arrival');
  list.dispatchEvent(new f.window.Event('pointerenter'));
  update({ ...other, summary: { lastLine: 'Which version?', state: 'waiting' } });
  assert.match(row('Release notes'), /Which version\?.*New activity$/);
  assert.equal(signOf(button(list, 'Release notes')), 'waiting for your answer');
  const order = () => [...list.querySelectorAll('[data-session-id]')].map((item: any) => item.getAttribute('aria-label').split(' · ')[0]);
  assert.deepEqual(order(), ['Build review', 'Release notes']);
  list.dispatchEvent(new f.window.Event('pointerleave'));
  assert.deepEqual(order(), ['Release notes', 'Build review']);
  assert.match(list.textContent!, /Shared sessions.*Release notes.*Build review/s);
  openConversation(list, 'Release notes').click();
  assert.doesNotMatch(row('Release notes'), /New activity/);
});

test('a session that ends keeps its row and its last words, says so, and does not open any more', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  const row = () => button(f.root, 'Build review');
  const change = (catSeq: number, upsert: object) =>
    socket.emit({ t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', upserts: [{ ...work, ...upsert } as typeof work], removes: [] });
  const summary = { model: 'claude-opus-5-6', contextUsed: 38, messages: 2, lastLine: 'Tests pass' };
  const legend = () => f.root.querySelector('.st-chatSessionList__legend')?.textContent;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [{ ...work, summary: { ...summary, activity: 'working' } } as typeof work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  assert.equal(sessionText(row()), 'Build reviewOpus 5.6context left: 62%messages waiting:\u00a02Tests pass');
  assert.match(legend()!, /^Gateway, messages .* not live\.\nOnly shared sessions can be opened here\.$/);
  openConversation(f.root, 'Build review').click();
  socket.emit(opened);
  change(3, { operable: false, workStatus: 'done', summary: { ...summary, activity: 'finished', state: 'unknown' } });
  assert.match(f.root.querySelector('aside [role="status"]')!.textContent!, /“Build review” ended/);
  assert.equal(f.surfaces[0].disposed, true);
  assert.deepEqual([signOf(row()), sessionText(row()), legend()], ['finished', 'Build reviewOpus 5.6Tests pass', 'Only shared sessions can be opened here.'], 'nothing more is left of it');
  assert.equal(row().getAttribute('aria-disabled'), 'true');
  row().click();
  assert.throws(() => openConversation(f.root, 'Build review'));
  assert.equal(f.surfaces.length, 1);
  // Claude has left, and its terminal lives: the row opens.
  change(4, { summary: { ...summary, activity: 'finished', state: 'unknown' } });
  assert.deepEqual([signOf(row()), row().hasAttribute('aria-disabled')], ['finished', false]);
  openConversation(f.root, 'Build review').click();
  assert.equal(f.surfaces.length, 2);
});

test('the conversation is headed by the name of the list, never by an identifier', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  const sid = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const row = { ...work, sid, name: sid, workspaceName: 'Weekly report' };
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [row]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  f.root.querySelector<HTMLButtonElement>('.repo + ul [data-session-id]')!.click();
  socket.emit({ ...opened, sid });
  const heading = f.root.querySelector<HTMLElement>('.remote-name')!;
  assert.deepEqual([heading.textContent, heading.title], ['Weekly report', 'Weekly report']);
  assert.doesNotMatch(f.root.innerHTML, new RegExp(sid.slice(0, 8)), 'the identifier is nowhere on the page');
  // A person names the session while it is open.
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...row, name: 'Friday numbers' }], removes: [] });
  assert.deepEqual([heading.textContent, heading.title], ['Friday numbers', 'Friday numbers']);
});

test('the open session that leaves the list is named there, until the person opens one', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  let seq = 2;
  const change = (upserts: object[], removes: string[] = []) =>
    socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++seq, nodeId: 'desk', upserts: upserts as typeof work[], removes });
  const said = () => f.root.querySelector('aside [role="status"]')!.textContent;
  const [gone, replaced] = ['The session “Build review” ended or is no longer shared.',
    'The session “Build review” restarted or was shared again. Open it again from the list.'];
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  const open = () => { openConversation(f.root, 'Build review').click(); assert.equal(said(), ''); };
  open();
  change([], [work.sid]);
  assert.equal(said(), gone);
  change([{ ...work, shareRevision: 'second' }]);
  assert.equal(said(), replaced, 'it can be opened again');
  open();
  change([{ ...work, shareRevision: 'third' }]);
  assert.equal(said(), replaced);
  open();
  change([{ ...work, shareRevision: 'third', excluded: true }]);
  assert.equal(said(), gone, 'its row stays in the list, and opens no more');
  app.switchTenant();
  f.sockets[1].ready();
  assert.equal(said(), '', 'another account reads nothing of it');
});

test('an empty list always says why, and what to do next', async t => {
  const f = browserFixture();
  const retries: (() => void)[] = [];
  const app = mountRemote(f.root, { ...f, autoReconnect: true, schedule: (_delay, retry) => { retries.push(retry); return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const said = () => ['aside > .st-filterBar', '[data-zone=tree]']
    .map(selector => f.root.querySelector(selector)!.textContent).join('').trim();
  const panel = f.root.querySelector<HTMLElement>('.st-empty-state')!;
  const nothing = { partCount: 0, totalRows: 0 };
  const restart = 'Your workstation is connected, but no session is shared. After a restart, they have to be shared again on the workstation.';
  const [socket] = f.sockets;
  assert.match(said(), /^Connecting….*Loading your sessions…$/);
  socket.ready();
  assert.match(said(), /Loading your sessions…$/, 'a silence is not an answer yet');
  assert.equal(panel.hidden, true);
  // The site answers, and still names no workstation: the page beside the list says it, once.
  app.setSiteConnection({});
  const absent = messages['empty.none'].en + messages['workstation.gone'].en;
  assert.doesNotMatch(said(), /workstation|Loading/);
  assert.deepEqual([panel.hidden, panel.textContent], [false, absent]);
  socket.emit({ ...snapshotEnd(1, 'desk', 'a'), ...nothing });
  assert.ok(said().endsWith(restart));
  assert.equal(panel.querySelector('code')!.textContent, "h2a remote on 'SESSION_NAME' --confirm on");
  assert.equal(button(panel, 'Copy').textContent, 'Copy');

  // Its workstation leaves: what it shared stays on screen, and nothing opens on it.
  socket.emit(snapshotPart(2, 'desk', 'b', [work]));
  socket.emit(snapshotEnd(3, 'desk', 'b'));
  assert.doesNotMatch(said(), /no session is shared/);
  socket.emit({ ...snapshotEnd(4, 'desk', 'c'), ...nothing, offline: true });
  assert.equal(panel.textContent, absent);
  assert.match(said(), /Build review.*workstation away/s);
  assert.doesNotMatch(said(), /Your workstation/);
  assert.throws(() => openConversation(f.root, 'Build review'));
  assert.equal(f.surfaces.length, 0);
  socket.emit(snapshotPart(5, 'desk', 'd', [work]));
  socket.emit(snapshotEnd(6, 'desk', 'd'));
  assert.doesNotMatch(said() + panel.textContent, /not connected|away/);

  // The page loses its own connection: the same sessions wait for it. Then none is shared any more.
  socket.handlers.close();
  assert.match(said(), /Disconnected\. Next try in 1 s\..*Build review.*workstation away/s);
  retries.pop()!();
  const next = f.sockets[1];
  next.ready();
  assert.match(said(), /Loading your sessions….*Build review/s);
  next.emit({ ...snapshotEnd(1, 'desk', 'e'), ...nothing });
  assert.ok(said().endsWith('The sessions from before the interruption are no longer shared. ' + restart));
  assert.doesNotMatch(said(), /Build review/);
});

test('published parents nest only within one workstation and workspace, regardless of arrival order', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  const base = { ...work, workspaceId: 'repo', workspaceName: 'Project', repoId: 'repo-a', portfolioId: 'p', portfolioName: 'Library' };
  const rows = [
    { ...base, sid: 'child', name: 'Read', role: 'reviewer', parentSid: work.sid },
    { ...base, role: 'conductor' },
    { ...base, sid: 'other', name: 'Elsewhere', repoId: 'repo-b', parentSid: work.sid },
    { ...base, sid: 'loop', name: 'Self', parentSid: 'loop' },
    { ...base, sid: 'untitled', name: 'Annex', workspaceName: 'Annex', repoId: 'repo-c', role: 'conductor' },
  ];
  socket.emit(snapshotPart(1, 'desk', 'a', rows));
  socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: rows.length });
  const parent = button(f.root, 'Project · Build review').closest('[data-row]')!;
  assert.ok(parent.contains(button(f.root, 'reviewer · Read')));
  assert.ok(!parent.contains(button(f.root, 'Elsewhere')));
  assert.ok(button(f.root, 'Self'));
  assert.ok(button(f.root, 'Library'));
  assert.doesNotMatch(f.root.textContent!, /Shared sessions/);
  button(f.root, 'reviewer · Read').click();
  assert.equal(f.root.querySelector('.remote-name')?.getAttribute('title'), 'reviewer · Read\nLibrary › Project');
  button(f.root, 'Project · Build review').click();
  assert.equal(f.root.querySelector('.remote-name > strong')?.textContent, 'Project');
  assert.equal(f.root.querySelector('.remote-name > span')?.textContent, ' · Build review');
  button(f.root, 'Annex').click();
  assert.equal(f.root.querySelector('.remote-name > strong')?.textContent, 'Annex');
  assert.equal(f.root.querySelector('.remote-name > span')?.textContent, '');
});

test('Decisions opens only shared waiting sessions and folds on the last resolution', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  const waiting = { ...work, workStatus: 'waiting' };
  const other = { ...waiting, name: 'Unavailable', sid: 'other', operable: false };
  socket.emit(snapshotPart(1, 'desk', 'a', [waiting, other]));
  socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: 2 });
  const decisions = () => [...f.root.querySelectorAll<HTMLButtonElement>('.remote-request')];
  assert.equal(decisions().length, 1);
  assert.match(decisions()[0].textContent!, /Build review/);
  f.root.querySelector<HTMLButtonElement>('button.search')!.click();
  await f.window.happyDOM.waitUntilComplete();
  const search = f.root.querySelector<HTMLInputElement>('input[type=search]')!;
  search.value = 'no such session';
  search.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  assert.equal(f.root.querySelector('[data-session-id]'), null);
  assert.equal(decisions().length, 1);
  decisions()[0].click();
  assert.equal(socket.sent.filter(frame => frame.t === 'term.open' && frame.sid === work.sid).length, 1);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [work], removes: [] });
  assert.equal(decisions().length, 0);
  assert.equal(f.root.querySelector('[role=separator]'), null);
  assert.doesNotMatch(f.root.textContent!, /Decisions unavailable|Tracking unavailable/);
});

test('opens the only answerable session in observe mode and restores an exact selection only within the tenant', async t => {
  const f = browserFixture();
  const app = mountRemote(f.root, f);
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const other = { ...work, sid: 'second', name: 'Second' };
  function list(waiting: boolean) {
    const socket = f.sockets.at(-1)!;
    socket.ready();
    socket.emit(snapshotPart(1, 'desk', 'a', [waiting ? { ...work, workStatus: 'waiting' } : work, other]));
    assert.equal(socket.sent.some(frame => frame.t === 'term.open'), false);
    socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: 2 });
    return socket.sent.filter(frame => frame.t === 'term.open').map(frame => [frame.sid, frame.mode]);
  }
  assert.deepEqual(list(true), [[work.sid, 'observe']]);
  assert.ok(!f.sockets[0].sent.some(frame => frame.t === 'term.ctl'));
  openConversation(f.root, 'Second').click();
  app.reconnect();
  assert.deepEqual(list(false), [[other.sid, 'observe']]);
  app.switchTenant();
  assert.deepEqual(list(false), []);
  assert.ok(f.root.querySelector('.remote-select:not([hidden])'));
});
