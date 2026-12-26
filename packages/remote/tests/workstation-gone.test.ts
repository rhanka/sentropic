import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { GONE_MS } from '../src/ui/catalogue/absence.ts';
import type { SiteConnection } from '../src/ui/catalogue/empty.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

const fr = (key: MessageKey) => messages[key].fr;
const share = "h2a remote on 'SESSION_NAME' --confirm on";
const site: SiteConnection = { endpoint: 'wss://remote.example/trunk/v1', meshId: 'site-test', tenantId: 'tenant-test', enrolmentRef: 'enrol-test' };
const restart = [
  "export H2A_REMOTE_MESH_ID='site-test'\nexport H2A_REMOTE_TENANT_ID='tenant-test'\nexport H2A_REMOTE_ENDPOINT='wss://remote.example/trunk/v1'\n" +
    "export H2A_REMOTE_ENROLMENT_REF='enrol-test'",
  'h2a remote down', 'h2a remote up --confirm up',
];
const nothing = { partCount: 0, totalRows: 0 };
const state = (more: object = {}) => ({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: false, latches: [],
  brokerFencePending: false, persisted: true, stateGeneration: '1', ...more }) as never;
const holds = state({ mode: 'restricted', reason: 'broker-generation-unconfirmed', brokerFencePending: true });

/** A page in French, with no session open, whose clock is held by the test. */
function visit(t: TestContext, values: Partial<SiteConnection> = site) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const f = browserFixture();
  f.window.document.documentElement.lang = 'fr';
  const retries: (() => void)[] = [];
  const app = mountRemote(f.root, { ...f, autoReconnect: true, schedule: (_delay, retry) => { retries.push(retry); return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const panel = f.root.querySelector<HTMLElement>('.st-empty-state')!;
  const counts = new Map<object, number>();
  const link = () => f.sockets.at(-1)!;
  const next = () => { counts.set(link(), (counts.get(link()) ?? 0) + 1); return counts.get(link())!; };
  link().ready();
  app.setSiteConnection(values);
  return {
    ...f, app, panel, link,
    /** The workstation says that it shares these sessions. */
    shares(...rows: (typeof work)[]) {
      if (rows.length) link().emit(snapshotPart(next(), 'desk', 'a', rows));
      link().emit({ ...snapshotEnd(next(), 'desk', 'a'), partCount: rows.length ? 1 : 0, totalRows: rows.length });
    },
    leaves() { link().emit({ ...snapshotEnd(next(), 'desk', 'cut'), ...nothing, offline: true } as never); },
    reconnects() { link().handlers.close(); retries.pop()!(); link().ready(); },
    /** Its session is open, and has written. */
    opens() {
      this.shares(work);
      openConversation(f.root, work.name!).click();
      link().emit(opened);
      link().emit({ ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('hello') });
    },
    /** The state of the open session, and the commands that can unfold under it. */
    beside() {
      const guide = f.root.querySelector('details')!;
      return [f.root.querySelector('[slot=header-actions] [role=status]')!.textContent, !guide.hidden && [...guide.querySelectorAll('pre')].map((block) => block.textContent)];
    },
    /** Every text and every command of the empty page, from top to bottom. */
    shown: () => panel.hidden ? [] : [...panel.querySelectorAll('h2, p, code')].map((node) => node.textContent).filter(Boolean),
  };
}

const gone = [fr('empty.none'), fr('workstation.gone')];
const late = [fr('empty.none'), fr('workstation.late')];

test('the page waits two minutes for a workstation that is gone, then says what to run there: Remote first, then the sessions', (t) => {
  const page = visit(t);
  page.shares(work);
  page.leaves();
  assert.deepEqual(page.shown(), gone);
  assert.equal(gone[1], 'Ton poste n’est plus relié. On attend son retour.');
  t.mock.timers.tick(GONE_MS - 1);
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(1);
  assert.deepEqual(page.shown(), [...late, fr('empty.lines'), restart[0] + '\n', restart[1] + '\n', restart[2], fr('empty.redo'), fr('empty.shareAgain'), share]);
  assert.equal(late[1], 'Ton poste n’est pas revenu. Sur ton poste, lance la commande de reprise de Remote.');
  assert.equal(fr('empty.redo'), 'Si le poste n’est pas revenu au bout d’une minute, refais les lignes 2 et 3.');
  assert.match(page.root.querySelector('aside')!.textContent!, /Build review.*poste absent/s);

  // One block to copy for the first three steps. Sharing is apart: it waits for the workstation.
  const blocks = [...page.panel.querySelectorAll('pre')];
  assert.deepEqual(blocks.map((block) => block.textContent), [restart.join('\n'), share]);
  assert.equal(page.panel.querySelectorAll('button').length, 1);

  // It comes back, and shares nothing any more. The next absence is another one.
  page.shares();
  assert.deepEqual(page.shown(), [fr('empty.waiting'), fr('empty.share'), share]);
  assert.ok(page.root.querySelector('[data-zone=tree]')!.textContent!.trim().endsWith(`${fr('sessions.lost')} ${fr('sessions.none')}`));
  page.leaves();
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.shown().slice(0, 2), late);
});

test('the three steps are copied as one block, and stay as they are while nothing changes', async (t) => {
  const page = visit(t);
  t.mock.timers.tick(GONE_MS);
  const copied: string[] = [];
  page.window.navigator.clipboard.writeText = async (text) => { copied.push(text); };
  const [block] = page.panel.querySelectorAll('pre');
  button(page.panel, 'Copier').click();
  await new Promise(setImmediate);
  assert.deepEqual([copied, page.panel.querySelector('[role=status]')!.textContent], [[restart.join('\n')], fr('empty.copied')]);
  // Someone reads them, or selects them: nothing that the site says again takes them away.
  page.link().emit(state());
  page.leaves();
  t.mock.timers.tick(60 * 60_000);
  same(page.panel.querySelector('pre'), block);
  assert.equal(page.panel.querySelector('[role=status]')!.textContent, fr('empty.copied'));
  // Another command never keeps the word on the one before it.
  page.shares();
  assert.equal(page.panel.querySelector('[role=status]')!.textContent, '');
});

test('a page counts from when it first saw the workstation gone, a cut of its own link included, and starts over once the site held', (t) => {
  const page = visit(t);
  assert.deepEqual(page.shown(), gone, 'it opens while the workstation is already gone');
  t.mock.timers.tick(GONE_MS - 20_000);
  page.reconnects();
  assert.deepEqual(page.shown(), [], 'the site has not said yet who is there');
  page.leaves();
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(20_000);
  assert.deepEqual(page.shown().slice(0, 2), late);

  // A site that holds has cut its workstations itself.
  page.link().emit(holds);
  assert.deepEqual(page.shown(), [fr('terminal.resuming'), fr('empty.resuming')]);
  t.mock.timers.tick(GONE_MS);
  page.link().emit(state());
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.shown().slice(0, 2), late);
});

test('beside an open session, or one that a stop closed, the same commands unfold under what is said of its workstation', (t) => {
  const page = visit(t);
  const guide = page.root.querySelector('details')!;
  const commands = [restart.join('\n'), share];
  page.opens();
  page.leaves();
  assert.deepEqual(page.beside(), [fr('workstation.gone'), false]);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual([page.beside(), guide.open], [[fr('workstation.late'), commands], false]);
  assert.equal(Buffer.concat(page.surfaces[0].chunks).toString(), 'hello', 'the screen stays');
  guide.open = true;
  page.leaves();
  assert.equal(guide.open, true, 'nothing that the site says again folds them');
  page.app.setSiteConnection({ ...site, enrolmentRef: undefined });
  assert.deepEqual(page.beside(), [fr('workstation.late'), false]);
  page.app.setSiteConnection(site);
  page.shares(work);
  assert.deepEqual([page.beside()[1], guide.open], [false, false]);

  // A stop closes it, and the site cuts its workstation. Once it is lifted, this absence is like any other.
  page.link().emit(state({ mode: 'restricted', control: 'killed', latches: ['killed'] }));
  page.leaves();
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.beside(), [fr('terminal.closedByStop'), false]);
  page.link().emit(state({ stateGeneration: '2' }));
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.beside(), [`${fr('terminal.closedByStop')} ${fr('workstation.late')}`, commands]);
  // Without its own link, the page knows nothing of the workstation.
  page.link().handlers.close();
  assert.deepEqual(page.beside(), [fr('terminal.closedByStop'), false]);
});

test('a session that resumes gives no command, until the two minutes of the page are over', (t) => {
  const page = visit(t);
  const commands = [restart.join('\n'), share];
  page.opens();
  page.leaves();
  t.mock.timers.tick(GONE_MS - 20_000);
  page.reconnects();
  page.leaves();
  page.link().emit(state());
  assert.deepEqual(page.beside(), [fr('terminal.resuming'), false]);
  t.mock.timers.tick(20_000);
  assert.deepEqual(page.beside(), [fr('workstation.late'), commands], 'the same two minutes');
  page.reconnects();
  assert.deepEqual(page.beside(), [fr('terminal.resuming'), false], 'the site has not said yet who is there');
  page.leaves();
  assert.deepEqual(page.beside(), [fr('workstation.late'), commands]);

  // From then on it waits with the page, which starts over once the site held.
  page.link().emit(holds);
  assert.deepEqual(page.beside(), [fr('workstation.gone'), false]);
  t.mock.timers.tick(GONE_MS);
  page.link().emit(state());
  assert.deepEqual(page.beside(), [fr('workstation.gone'), false]);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.beside(), [fr('workstation.late'), commands]);
});

test('a session whose program has ended keeps its own sentence, without a command', (t) => {
  const page = visit(t);
  page.opens();
  page.link().emit({ ...address, t: 'term.exit' } as never);
  page.leaves();
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.beside(), [fr('terminal.ended'), false]);
});

test('without every value of the site the page shows no command at all: only what to do on the workstation', (t) => {
  const page = visit(t, {});
  t.mock.timers.tick(GONE_MS);
  // Production gives no reference. A value that no shell can read is a missing one.
  for (const [key, value] of [['enrolmentRef', undefined], ['meshId', undefined], ['tenantId', ''], ['endpoint', 'wss://x/\nbad']] as const) {
    page.app.setSiteConnection({ ...site, [key]: value });
    assert.deepEqual(page.shown(), late, key);
    assert.deepEqual([page.panel.querySelectorAll('button, pre').length, /h2a|H2A/.test(page.root.outerHTML)], [0, false], key);
  }
  // They come late: the commands come with them.
  page.app.setSiteConnection(site);
  assert.equal(page.panel.querySelector('pre')!.textContent, restart.join('\n'));
  page.app.setSiteConnection({});
  assert.deepEqual(page.shown(), late);
});
