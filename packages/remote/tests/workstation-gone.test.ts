import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { GONE_MS } from '../src/ui/catalogue/absence.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { address, browserFixture, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

const fr = (key: MessageKey) => messages[key].fr;
const nothing = { partCount: 0, totalRows: 0 };
const state = (more: object = {}) => ({ t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: false, latches: [],
  brokerFencePending: false, persisted: true, stateGeneration: '1', ...more }) as never;
const holds = state({ mode: 'restricted', reason: 'broker-generation-unconfirmed', brokerFencePending: true });

/** A page in French, with no session open, whose clock is held by the test. */
function visit(t: TestContext) {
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
  app.siteAnswered();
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
    /** What is said of the open session. */
    beside: () => f.surfaces[0].panel.querySelector('[role=status]')!.textContent,
    /** Every text and every button of the empty page, from top to bottom. */
    shown: () => panel.hidden ? [] : [...panel.querySelectorAll('h2, p, pre, button')].map((node) => node.textContent).filter(Boolean),
  };
}

const gone = [fr('empty.none'), fr('workstation.gone')];
const late = [fr('empty.none'), fr('workstation.late')];

test('the page waits two minutes for a workstation that is gone, then says to resume Remote there, without a recipe', (t) => {
  const page = visit(t);
  page.shares(work);
  page.leaves();
  assert.deepEqual(page.shown(), gone);
  assert.equal(gone[1], 'Ton poste n’est plus relié. On attend son retour.');
  t.mock.timers.tick(GONE_MS - 1);
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(1);
  assert.deepEqual(page.shown(), late);
  assert.equal(late[1], 'Ton poste n’est pas revenu. Sur ton poste, lance la commande de reprise de Remote.');
  assert.match(page.root.querySelector('aside')!.textContent!, /Build review.*poste absent/s);

  // It comes back, and shares nothing any more. The next absence is another one.
  page.shares();
  assert.deepEqual(page.shown(), [fr('empty.waiting')]);
  assert.ok(page.root.querySelector('[data-zone=tree]')!.textContent!.trim().endsWith(`${fr('sessions.lost')} ${fr('sessions.none')}`));
  page.leaves();
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.shown(), late);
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
  assert.deepEqual(page.shown(), late);

  // A site that holds has cut its workstations itself.
  page.link().emit(holds);
  assert.deepEqual(page.shown(), [fr('terminal.resuming'), fr('empty.resuming')]);
  t.mock.timers.tick(GONE_MS);
  page.link().emit(state());
  assert.deepEqual(page.shown(), gone);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(page.shown(), late);
});

test('beside an open session, or one that a stop closed, the line under it says what became of its workstation', (t) => {
  const page = visit(t);
  page.opens();
  page.leaves();
  assert.equal(page.beside(), fr('workstation.gone'));
  t.mock.timers.tick(GONE_MS);
  assert.equal(page.beside(), fr('workstation.late'));
  assert.equal(page.root.querySelector('details, pre'), null, 'no recipe beside a session');
  assert.equal(Buffer.concat(page.surfaces[0].chunks).toString(), 'hello', 'the screen stays');
  page.shares(work);

  // A stop closes it, and the site cuts its workstation. Once it is lifted, this absence is like any other.
  page.link().emit(state({ mode: 'restricted', control: 'killed', latches: ['killed'] }));
  page.leaves();
  t.mock.timers.tick(GONE_MS);
  assert.equal(page.beside(), fr('terminal.closedByStop'));
  page.link().emit(state({ stateGeneration: '2' }));
  t.mock.timers.tick(GONE_MS);
  assert.equal(page.beside(), `${fr('terminal.closedByStop')} ${fr('workstation.late')}`);
  // Without its own link, the page knows nothing of the workstation.
  page.link().handlers.close();
  assert.equal(page.beside(), fr('terminal.closedByStop'));
});

test('a session that resumes says so, until the two minutes of the page are over', (t) => {
  const page = visit(t);
  page.opens();
  page.leaves();
  t.mock.timers.tick(GONE_MS - 20_000);
  page.reconnects();
  page.leaves();
  page.link().emit(state());
  assert.equal(page.beside(), fr('terminal.resuming'));
  t.mock.timers.tick(20_000);
  assert.equal(page.beside(), fr('workstation.late'), 'the same two minutes');
  page.reconnects();
  assert.equal(page.beside(), fr('terminal.resuming'), 'the site has not said yet who is there');
  page.leaves();
  assert.equal(page.beside(), fr('workstation.late'));

  // From then on it waits with the page, which starts over once the site held.
  page.link().emit(holds);
  assert.equal(page.beside(), fr('workstation.gone'));
  t.mock.timers.tick(GONE_MS);
  page.link().emit(state());
  assert.equal(page.beside(), fr('workstation.gone'));
  t.mock.timers.tick(GONE_MS);
  assert.equal(page.beside(), fr('workstation.late'));
});

test('a session whose program has ended keeps its own sentence', (t) => {
  const page = visit(t);
  page.opens();
  page.link().emit({ ...address, t: 'term.exit' } as never);
  page.leaves();
  t.mock.timers.tick(GONE_MS);
  assert.equal(page.beside(), fr('terminal.ended'));
});
