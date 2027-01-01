import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placementOf } from '../src/catalogue/placement.ts';
import { CatalogueReadModel, type CatalogueRow } from '../src/catalogue/read-model.ts';
import { mountShell } from '#remote-shell';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { nodeA, row, snapshot, trunkFixture } from './fixtures/catalogue/trunk.ts';
import { browserFixture, button, openConversation, snapshotEnd, snapshotPart } from './fixtures/ui/browser.ts';

const sid = 'n-' + 'a'.repeat(32);
const portfolio = { portfolioId: '01JGAAAAAAAAAAAAAAAAAAAAAA', portfolioName: 'Garden tools', portfolioOrder: 0 };
const repo = { repoId: '01JGBBBBBBBBBBBBBBBBBBBBBB', repoOrder: 999 };
const good = { ...portfolio, ...repo, role: 'conductor', parentSid: 'p-' + 'b'.repeat(32),
  canSend: true, canAnswer: false, canRead: true };
/** What stays without these fields. */
const without = (...fields: (keyof typeof good)[]) =>
  Object.fromEntries(Object.entries(good).filter(([key]) => !(fields as string[]).includes(key)));

test('keeps every good field, a row without any, and names at their limit', () => {
  assert.deepEqual(placementOf({ sid, ...good }), good);
  assert.deepEqual(placementOf({ sid }), {});
  assert.deepEqual(placementOf({ sid, ...good, unknown: 'dropped' } as { sid: string }), good);
  for (const portfolioName of ['x'.repeat(64), 'é'.repeat(32), '"'.repeat(32)]) {
    assert.equal(placementOf({ sid, ...good, portfolioName }).portfolioName, portfolioName);
  }
  assert.equal(placementOf({ sid, role: 'r'.repeat(40) }).role, 'r'.repeat(40));
  const { portfolioOrder: _, ...unordered } = portfolio;
  assert.deepEqual(placementOf({ sid, ...unordered }), unordered);
});

test('a bad value removes its field alone, or the three portfolio fields together', () => {
  const all = ['portfolioId', 'portfolioName', 'portfolioOrder'] as const;
  const words = ['', '  ', 'two\nlines', 'bell\u0007', 'turned\u202Eback', 'zero\u200Bwidth', 'cut\u2028here',
    'half\uD800', 7, null, {}, ['a']];
  const ids = ['', '01jgaaaaaaaaaaaaaaaaaaaaaa', '81JGAAAAAAAAAAAAAAAAAAAAAA', portfolio.portfolioId + 'A',
    portfolio.portfolioId + '\n', '/home/example', 1, null];
  const orders = [-1, 1000, 1.5, NaN, '1', null];
  const cases: [keyof typeof good, unknown[], (keyof typeof good)[]][] = [
    ['portfolioId', [...ids, undefined], [...all]],
    ['portfolioName', [...words, undefined, 'x'.repeat(65), 'é'.repeat(33), '"'.repeat(33)], [...all]],
    ['portfolioOrder', orders, [...all]],
    ['repoId', [...ids, undefined], ['repoId', 'repoOrder']],
    ['repoOrder', orders, ['repoOrder']],
    ['role', [...words, 'r'.repeat(41)], ['role']],
    ['parentSid', [sid, 'session-1', 'n-' + 'A'.repeat(32), 'x-' + 'a'.repeat(32), 3, null], ['parentSid']],
    ...(['canSend', 'canAnswer', 'canRead'] as const).map((key): [keyof typeof good, unknown[], (keyof typeof good)[]] =>
      [key, ['true', 1, 0, null, {}], [key]]),
  ];
  for (const [key, values, lost] of cases) {
    for (const value of values) {
      assert.deepEqual(placementOf({ sid, ...good, [key]: value }), without(...lost), `${key}: ${JSON.stringify(value)}`);
    }
  }
});

test('a snapshot and a change carry the fields to the page, and a false value costs no session', async t => {
  const model = new CatalogueReadModel();
  const trunk = trunkFixture();
  model.installTrunk(trunk.port);
  const link = trunk.connect(nodeA);
  const wrong = { portfolioId: 4, repoId: '/home/example', role: 'a\nb', canSend: 'yes' } as unknown as Partial<CatalogueRow>;
  const first = row(1, { name: 'Water the plants', ...good });
  for (const record of snapshot([first, row(2, { name: 'Sharpen', ...wrong })])) {
    assert.notEqual(link.send(record).kind, 'protocol-error');
  }
  const [placed, plain] = model.read(nodeA)!.rows;
  assert.deepEqual(placementOf(placed!), good);
  assert.deepEqual([plain!.name, placementOf(plain!), 'portfolioId' in plain!], ['Sharpen', {}, false]);

  assert.equal(link.send({ t: 'cat.delta', upserts: [{ ...first, portfolioName: 'Orchard' }], removes: [] }).kind, 'published');
  const rows = JSON.parse(JSON.stringify(model.read(nodeA)!.rows)) as CatalogueRow[];
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', rows));
  socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: rows.length });
  assert.ok(button(fixture.root, 'Orchard'));
  assert.match(button(fixture.root, 'Water the plants').getAttribute('aria-label')!, /^Water the plants · /);
  assert.ok(button(fixture.root, 'Sharpen'));
});

test('the phone panel names and addresses the workstation of the open session', async t => {
  const fixture = browserFixture(), targets: (string | null)[] = [];
  const app = mountRemote(fixture.root, {
    ...fixture,
    async fetchImpl(url, init) {
      if (url !== '/api/v1/phone') return new Response(null, { status: 404 });
      targets.push(new Headers(init?.headers).get('X-Remote-Node'));
      return Response.json({ value: { allowed: true, fingerprint: 'a'.repeat(16) } }, { headers: { 'Sentropic-Phone': '1' } });
    },
  });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets, first = '1'.repeat(32), second = '2'.repeat(32);
  socket.ready();
  socket.emit({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true, latches: [],
    brokerFencePending: false, persisted: true, stateGeneration: '1', recoveryAvailable: false, phone: 'conn_' + 'A'.repeat(22) });
  socket.emit(snapshotPart(1, first, 'a', [row(1, { name: 'First session', workStatus: 'idle' })]));
  const east = { ...snapshotEnd(2, first, 'a'), workstationName: 'East office' };
  socket.emit(east);
  await new Promise(setImmediate);
  socket.emit(snapshotPart(3, second, 'b', [row(2, { name: 'Second session', workStatus: 'idle' })]));
  const west = { ...snapshotEnd(4, second, 'b'), workstationName: 'West office' };
  socket.emit(west);
  const station = () => fixture.root.querySelector('.remote-phone-station')?.textContent;
  assert.equal(station(), 'East office');
  openConversation(fixture.root, 'Second session').click();
  await new Promise(setImmediate);
  assert.equal(station(), 'West office');
  assert.deepEqual(targets, [first, second]);
});

const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate); };

test('at 390 px, the phone panel stays alone with non-openable rows, and the menu opens and closes the pane', async t => {
  const fixture = browserFixture();
  const shell = mountShell(fixture.root);
  let navigation: Parameters<typeof shell.navigate>[0] | undefined;
  const app = mountRemote(fixture.root, {
    ...fixture,
    shell: { ...shell, navigate(next) { navigation = next; shell.navigate(next); } },
    async fetchImpl(url) {
      if (url !== '/api/v1/phone') return new Response(null, { status: 404 });
      return Response.json({ value: { allowed: true, fingerprint: 'a'.repeat(16) } }, { headers: { 'Sentropic-Phone': '1' } });
    },
  });
  t.after(async () => { app.dispose(); shell.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets, first = '1'.repeat(32);
  socket.ready();
  socket.emit({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true, latches: [],
    brokerFencePending: false, persisted: true, stateGeneration: '1', recoveryAvailable: false, phone: 'conn_' + 'A'.repeat(22) });
  socket.emit(snapshotPart(1, first, 'a', [row(1, { name: 'Private', excluded: true, workStatus: 'idle' })]));
  socket.emit(snapshotEnd(2, first, 'a'));
  await settled();
  const pane = fixture.root.querySelector<HTMLElement>('aside[aria-labelledby=session-list-heading]')!;
  const panel = fixture.root.querySelector<HTMLElement>('.remote-phone')!;
  assert.ok(panel.closest('[slot=empty]'));
  assert.equal(pane.hidden, true);
  navigation!.show('portfolios');
  assert.equal(pane.hidden, false);
  navigation!.close();
  assert.equal(pane.hidden, true);
  assert.ok(panel.closest('[slot=empty]'));
});

test('when the open session workstation disconnects, the phone panel switches to another connected workstation without Stop sharing', async t => {
  const fixture = browserFixture(), targets: (string | null)[] = [];
  const app = mountRemote(fixture.root, {
    ...fixture,
    async fetchImpl(url, init) {
      if (url !== '/api/v1/phone') return new Response(null, { status: 404 });
      targets.push(new Headers(init?.headers).get('X-Remote-Node'));
      return Response.json({ value: { allowed: true, fingerprint: 'a'.repeat(16) } }, { headers: { 'Sentropic-Phone': '1' } });
    },
  });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets, first = '1'.repeat(32), second = '2'.repeat(32);
  socket.ready();
  socket.emit({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true, latches: [],
    brokerFencePending: false, persisted: true, stateGeneration: '1', recoveryAvailable: false, phone: 'conn_' + 'A'.repeat(22) });
  socket.emit(snapshotPart(1, first, 'a', [row(1, { name: 'First session', workStatus: 'idle' })]));
  const east = { ...snapshotEnd(2, first, 'a'), workstationName: 'East office' };
  socket.emit(east);
  await settled();
  socket.emit(snapshotPart(3, second, 'b', [row(2, { name: 'Second session', workStatus: 'idle',
    generation: 1, incarnation: 'inc-1', shareRevision: 'A'.repeat(22) })]));
  const west = { ...snapshotEnd(4, second, 'b'), workstationName: 'West office' };
  socket.emit(west);
  openConversation(fixture.root, 'Second session').click();
  await settled();
  const station = () => fixture.root.querySelector('.remote-phone-station')?.textContent;
  const stop = () => fixture.root.querySelector('.remote-withdrawal');
  assert.equal(station(), 'West office');
  assert.ok(stop());
  const away = { ...snapshotEnd(5, second, 'b'), partCount: 0, totalRows: 0, offline: true, workstationName: 'West office' };
  socket.emit(away);
  await settled();
  assert.equal(station(), 'East office');
  assert.equal(stop(), null);
  assert.deepEqual(targets, [first, second, first]);
});
