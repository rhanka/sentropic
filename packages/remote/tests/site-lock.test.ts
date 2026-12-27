import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, TrunkFrame } from '../src/broker/protocol.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import type { RecoveryOp } from '../src/ports/remote.ts';
import { mountWithTerminal } from './fixtures/ui/standalone.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { attachment, b64, Clock, Socket, terminal } from './fixtures/broker/scenario.ts';
import { browserFixture, button, openConversation } from './fixtures/ui/browser.ts';

const en = (key: MessageKey, name = '') => messages[key].en.replace('{name}', name);
const session = { ...attachment, siteSessionId: 'session', expiresAt: 8 * 60 * 60_000 };
const row = { ...terminal, operable: true, workStatus: 'working' } as const;
const NAME = 'Unnamed session';

/** One start of the real site. Its workstation joins it when it likes. */
function start() {
  const clock = new Clock();
  clock.advance(1_000);
  const state = new InMemoryControlStateStore({ now: clock.now });
  const audit = new BrokerAudit({ log() {}, metric() {}, audit: { isReady: () => true, append: async () => {} } });
  let replaced = false;
  let answers = true;
  const broker = new RemoteBroker(clock, audit, { controlState: state, isSuperseded: () => replaced, isGenerationConfirmed: () => answers });
  return {
    /** What it does every two seconds: it says its state again, and once it serves it opens again what it holds. */
    beat() {
      broker.refreshConnState();
      if (answers) broker.reconfirmObservations();
    },
    /** Its database says nothing: it holds everything, until an answer comes. */
    silence() {
      answers = false;
      broker.invalidateAuthorizations('authority-expired');
      broker.releaseAllLeases();
    },
    answer() { answers = true; },
    /** Another server takes its place. */
    replace() {
      replaced = true;
      broker.invalidateAuthorizations('superseded');
      broker.releaseAllLeases();
    },
    async quarantine() {
      await state.restrict('quarantined');
      broker.invalidateAuthorizations('quarantined');
    },
    /** A person stops everything: the site ends its pages first, then writes the stop. */
    async stop() {
      broker.killAll();
      await state.restrict('killed');
    },
    async lift(op: RecoveryOp) { assert.equal((await state.permit(op, state.snapshot().stateGeneration, 'key')).ok, true); },
    join: (socket: Socket<BrowserFrame>) => broker.connectBrowser(session, socket)!,
    /** Its workstation comes, with the sessions that it shares. */
    workstation(...shared: (typeof row & { shareRevision?: string })[]) {
      const socket = new Socket<TrunkFrame>();
      const link = broker.connectTrunk(attachment, socket, () => true)!;
      let s = 0;
      const names = (rows: typeof shared) => {
        const list = { v: 1, ch: 1, nodeId: attachment.nodeId, snapId: 'list-' + s } as const;
        if (rows.length) link.receive({ ...list, s: ++s, catSeq: s, t: 'cat.snapshot.part', part: 0, rows }, 300);
        link.receive({ ...list, s: ++s, catSeq: s, t: 'cat.snapshot.end', partCount: rows.length ? 1 : 0, totalRows: rows.length, truncatedRows: 0 }, 180);
      };
      names(shared);
      return {
        names,
        /** The openings that the site asked it for: the last record that the page has. */
        asked: () => socket.all('term.open').map(({ afterSeq }) => afterSeq),
        keys: () => socket.all('term.in').length,
        /** The program of the terminal that the site asked for ends. */
        exits() { link.receive({ t: 'term.exit', ch: socket.last('term.open').ch, ...terminal }); },
        /** It opens the terminal that the site asked for, and its program writes. */
        writes(text: string, seq = 1) {
          const { ch } = socket.last('term.open');
          link.receive({ t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: seq - 1, gap: false, modePrefix: '',
            controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 } });
          link.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation, firstSeq: seq, lastSeq: seq,
            seg: 0, segLast: true, dataB64: b64(text) });
        },
      };
    },
  };
}

/** The real page. `now.site` is the one that answers its next link, and `now.asked` the openings that it asked for on this one. */
function page(t: TestContext, site: ReturnType<typeof start>) {
  const f = browserFixture();
  const queue: (() => void)[] = [];
  const retries: (() => void)[] = [];
  const now = { site, cut() {}, asked: [] as string[] };
  const app = mountWithTerminal(f.root, {
    terminal: f.terminal, autoReconnect: true, fetchImpl: async () => new Response(null, { status: 404 }),
    schedule(_delay, retry) { retries.push(retry); return () => { retries.length = 0; }; },
    connect(handlers) {
      const socket = new Socket<BrowserFrame>();
      queue.push(() => handlers.open());
      socket.write = (frame) => { queue.push(() => handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame)))); return true; };
      const link = now.site.join(socket);
      now.cut = () => { link.disconnect(); handlers.close(); };
      const asked: string[] = now.asked = [];
      return {
        send(record) {
          if (record.t === 'term.open' || record.t === 'resume') asked.push(record.t);
          link.receive(record);
          return true;
        },
        close: () => link.disconnect(),
      };
    },
  });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const pump = () => { for (let next = queue.shift(); next; next = queue.shift()) next(); };
  const bar = () => f.root.querySelector<HTMLElement>('#terminal-panel')!;
  return {
    ...f, now, pump,
    opens() { openConversation(f.root, NAME).click(); pump(); },
    retry() { retries.pop()!(); pump(); },
    /** The line of the list, above the rows that the site does not confirm. */
    list: () => f.root.querySelector<HTMLElement>('[slot=side-pane] [role=status]')?.textContent ?? '',
    shown: () => ({
      status: bar().querySelector('[role=status]')!.textContent!.split(' · ')[0],
      text: Buffer.concat(f.surfaces.at(-1)!.chunks).toString(),
      open: [...bar().querySelectorAll<HTMLButtonElement>('section > header button, section > button, section > .st-filterBar button')]
        .filter((node) => !node.closest('[hidden]') && !node.disabled).map((node) => node.textContent),
    }),
  };
}

/** The terminal is open, and its program has written. */
async function reading(t: TestContext) {
  const site = start();
  const p = page(t, site);
  const before = site.workstation(row);
  p.pump();
  p.opens();
  before.writes('before');
  p.pump();
  assert.deepEqual([p.shown().status, p.shown().text], [en('control.released'), 'before']);
  return { site, p, before };
}

type Site = ReturnType<typeof start>;
const ways: Record<string, (site: Site, p: ReturnType<typeof page>) => Site> = {
  'starts again': (_site, p) => {
    p.now.cut();
    return start();
  },
  'gives its place to another server': (site, p) => {
    site.replace();
    p.pump();
    assert.deepEqual([p.shown().status, p.shown().text], [en('terminal.resuming'), 'before']);
    p.now.cut();
    return start();
  },
  'has a silent database': (site) => { site.silence(); return site; },
  'starts again with a silent database': (_site, p) => {
    p.now.cut();
    const next = start();
    next.silence();
    return next;
  },
};
for (const [way, happens] of Object.entries(ways)) {
  test(`a terminal comes back by itself, at the right place and without a word more, when its site ${way}`, async (t) => {
    const { site: first, p } = await reading(t);
    const site = happens(first, p);
    if (site !== first) {
      p.now.site = site;
      p.retry();
    }
    for (let time = 0; time < 4; time++) {
      site.beat();
      p.pump();
      assert.deepEqual([p.shown().status, p.shown().text], [en('terminal.resuming'), 'before']);
      p.surfaces[0].callbacks.key('x');
    }
    site.answer();
    site.beat();
    p.pump();
    assert.deepEqual([p.shown().status, p.shown().text], [en('terminal.resuming'), 'before'], 'nobody has to do anything');

    // Then the workstation comes back with its first list.
    const back = site.workstation(row);
    site.beat();
    p.pump();
    back.writes(', and after', 2);
    p.pump();
    site.beat();
    p.pump();
    assert.deepEqual([p.shown().status, p.shown().text, back.asked(), back.keys()], [en('control.released'), 'before, and after', [1], 0]);
    assert.equal(p.shown().open.includes('Take control'), false, 'the legacy broker has projected no site-session control');
  });
}

test('a session opened while its site holds says that it resumes, then opens by itself, once and with all of its lines', async (t) => {
  const site = start();
  const p = page(t, site);
  site.workstation(row);
  p.pump();
  // The person taps before the page hears of it.
  site.silence();
  p.opens();
  for (let time = 0; time < 4; time++) {
    site.beat();
    p.pump();
    assert.deepEqual(p.shown(), { status: en('terminal.resuming'), text: '', open: ['Close terminal'] });
  }
  site.answer();
  site.beat();
  p.pump();
  const back = site.workstation(row);
  site.beat();
  p.pump();
  back.writes('all of it');
  p.pump();
  site.beat();
  p.pump();
  assert.deepEqual([p.shown().status, p.shown().text, back.asked(), back.keys()], [en('control.released'), 'all of it', [null], 0]);
});

test('a quarantine takes the terminal away until a person lifts it, then it comes back by itself with all of its lines', async (t) => {
  const { site, p } = await reading(t);
  await site.quarantine();
  for (let time = 0; time < 4; time++) {
    site.beat();
    p.pump();
    assert.deepEqual(p.shown(), { status: en('refused.node-quarantined'), text: '', open: ['Back to the list', 'Try again'] });
  }
  await site.lift('unquarantine');
  site.beat();
  p.pump();
  assert.equal(p.shown().status, en('workstation.gone'));
  const back = site.workstation(row);
  site.beat();
  p.pump();
  back.writes('before, and after');
  p.pump();
  assert.deepEqual([p.shown().status, p.shown().text, back.asked()], [en('control.released'), 'before, and after', [null]]);
});

test('after a stop and its lift nothing opens again by itself: the workstation shares its sessions again, and the list opens them', async (t) => {
  const { site, p } = await reading(t);
  // Three more pages: one still waits for its terminal, one sleeps through the stop and its lift, one comes after them.
  const [late, asleep] = [page(t, site), page(t, site)];
  for (const other of [late, asleep]) {
    other.pump();
    other.opens();
  }
  asleep.now.cut();
  await site.stop();
  for (const other of [p, late]) {
    other.pump();
    other.now.cut();
    other.retry();
  }
  const stopped = { status: en('terminal.closedByStop'), text: '', open: ['Back to the list'] };
  for (let time = 0; time < 3; time++) {
    for (const other of [p, late]) assert.deepEqual([other.shown(), other.list()], [stopped, '']);
    site.beat();
    for (const other of [p, late]) other.pump();
  }

  await site.lift('reactivate');
  site.beat();
  asleep.retry();
  const fresh = page(t, site);
  const all = [p, late, asleep];
  for (const other of [...all, fresh]) other.pump();
  // Until its workstation is back, no button opens anything: the page waits for it like after any other absence.
  const waits = { ...stopped, status: `${stopped.status} ${en('workstation.gone')}` };
  for (const other of all) assert.deepEqual([other.shown(), other.list()], [waits, '']);

  // A person has started it again there meanwhile: its shares are gone, then come back one by one, as new ones.
  const back = site.workstation();
  site.beat();
  for (const other of [...all, fresh]) other.pump();
  for (const other of all) assert.deepEqual([other.list(), other.root.querySelectorAll('#terminal-panel > section').length], [en('sessions.gone', NAME), 0]);
  back.names([{ ...row, shareRevision: 'again' }]);
  site.beat();
  for (const other of [...all, fresh]) other.pump();
  assert.deepEqual(back.asked(), [], 'nothing opens by itself');
  p.opens();
  back.writes('all of it');
  p.pump();
  assert.deepEqual([p.shown().status, p.shown().text, back.asked()], [en('control.released'), 'all of it', [null]]);
});

/** The page sleeps through a stop and its lift. `ended`: the program of its terminal had ended before. */
async function slept(t: TestContext, ended = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { site, p, before } = await reading(t);
  if (ended) before.exits();
  p.pump();
  p.now.cut();
  await site.stop();
  await site.lift('reactivate');
  site.beat();
  // The page of the lift stays open: for it, the site reads the list of the workstation as soon as this one is back.
  page(t, site).pump();
  return {
    site, p,
    /** Every wait of the page ends before it reads what the site has said meanwhile. */
    late() { t.mock.timers.tick(5 * 60_000); p.pump(); },
    /** The workstation slept through both too: its program goes on, with what it shared. Then the page wakes. */
    ends(wakes: () => void) {
      const back = site.workstation(row);
      wakes();
      assert.deepEqual([p.now.asked, back.asked()], [[], []], 'the stop ended this terminal: nothing is left for it');
      assert.deepEqual(p.shown(), { status: en('terminal.closedByStop'), text: '', open: ['Back to the list', 'Open again'] });
      button(p.root, 'Open again').click();
      p.pump();
      back.writes('all of it');
      p.pump();
      assert.deepEqual([p.shown().status, p.shown().text, back.asked()], [en('control.released'), 'all of it', [null]]);
    },
  };
}

test('a page that slept through a stop and its lift asks for nothing by itself: the site tells it of the stop first', async (t) => {
  const { p, ends } = await slept(t);
  ends(p.retry);
});

test('nor does it while the site holds, and cannot tell its last stop yet, whatever the person tries', async (t) => {
  const { site, p, late, ends } = await slept(t);
  site.silence();
  p.retry();
  for (let time = 0; time < 3; time++) {
    const waits = { status: en('terminal.resuming'), text: 'before', open: ['Close terminal'] };
    assert.deepEqual(p.shown(), waits);
    late();
    assert.deepEqual([p.shown(), p.now.asked], [{ ...waits, open: ['Close terminal', 'Try again'] }, []]);
    button(p.root, 'Try again').click();
  }
  site.answer();
  site.beat();
  ends(late);
});

test('nor does it for a session that had ended, when the person taps its row in the list before the site serves', async (t) => {
  const { site, p, late, ends } = await slept(t, true);
  site.silence();
  p.retry();
  assert.equal(p.shown().status, en('terminal.ended'));
  p.opens();
  late();
  assert.deepEqual([p.shown().open, p.now.asked], [['Close terminal'], []]);
  site.answer();
  site.beat();
  ends(late);
});

test('nor does it during a quarantine, or once it is lifted while the site holds', async (t) => {
  const { site, p, late, ends } = await slept(t);
  await site.quarantine();
  p.retry();
  const locked = { status: en('refused.node-quarantined'), text: '', open: ['Back to the list', 'Try again'] };
  assert.deepEqual(p.shown(), locked);
  // The next word of the site answers the person, on the link where somebody can be lifting the quarantine.
  const { cut } = p.now;
  button(p.root, 'Try again').click();
  assert.deepEqual(p.shown(), { status: en('terminal.resuming'), text: '', open: ['Close terminal'] });
  site.beat();
  p.pump();
  assert.deepEqual([p.shown(), p.now.cut === cut], [locked, true]);
  site.silence();
  await site.lift('unquarantine');
  site.beat();
  p.pump();
  late();
  assert.deepEqual([p.shown().status, p.now.asked], [en('terminal.resuming'), []]);
  site.answer();
  site.beat();
  ends(late);
});
