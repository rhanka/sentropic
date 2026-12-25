import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, TrunkFrame } from '../src/broker/protocol.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { attachment, b64, Clock, Socket, terminal } from './fixtures/broker/scenario.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';

const en = (key: MessageKey) => messages[key].en;
const session = { ...attachment, siteSessionId: 'session', expiresAt: 8 * 60 * 60_000 };

/** One start of the real site. Its workstation joins it when it likes. */
function start(recoveryRequired = false) {
  const clock = new Clock();
  const state = new InMemoryControlStateStore({ now: clock.now, initial: { recoveryRequired } });
  const audit = new BrokerAudit({ log() {}, metric() {}, audit: { isReady: () => true, append: async () => {} } });
  let replaced = false;
  const broker = new RemoteBroker(clock, audit, { controlState: state, isSuperseded: () => replaced });
  return {
    broker, state,
    /** What it does every two seconds: it says its lock again, and without one it opens again what it holds. */
    beat() {
      broker.refreshConnState();
      broker.reconfirmObservations();
    },
    /** Another server takes its place. */
    replace() {
      replaced = true;
      broker.invalidateAuthorizations('superseded');
      broker.releaseAllLeases();
    },
    workstation() {
      const socket = new Socket<TrunkFrame>();
      const link = broker.connectTrunk(attachment, socket, () => true)!;
      link.receive({ v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId: 'list', part: 0,
        rows: [{ ...terminal, operable: true, workStatus: 'working' }] }, 300);
      link.receive({ v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId: 'list',
        partCount: 1, totalRows: 1, truncatedRows: 0 }, 180);
      return {
        /** The openings that the site asked it for: the last record that the page has. */
        asked: () => socket.all('term.open').map(({ afterSeq }) => afterSeq),
        /** It opens the terminal that the site asked for, and its program writes. */
        writes(text: string) {
          const { ch } = socket.last('term.open');
          link.receive({ t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: 0, gap: false, modePrefix: '',
            controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 } });
          link.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation, firstSeq: 1, lastSeq: 1,
            seg: 0, segLast: true, dataB64: b64(text) });
        },
      };
    },
  };
}

/** The real page. `site` is the one that answers its next link. */
function page(t: TestContext, site: ReturnType<typeof start>) {
  const f = browserFixture();
  const queue: (() => void)[] = [];
  const retries: (() => void)[] = [];
  const now = { site, cut() {} };
  const app = mountRemote(f.root, {
    terminal: f.terminal, autoReconnect: true, fetchImpl: async () => new Response(null, { status: 404 }),
    schedule(_delay, retry) { retries.push(retry); return () => { retries.length = 0; }; },
    connect(handlers) {
      const socket = new Socket<BrowserFrame>();
      queue.push(() => handlers.open());
      socket.write = (frame) => { queue.push(() => handlers.frame(frame, Buffer.byteLength(JSON.stringify(frame)))); return true; };
      const link = now.site.broker.connectBrowser(session, socket)!;
      now.cut = () => { link.disconnect(); handlers.close(); };
      return { send(record) { link.receive(record); return true; }, close: () => link.disconnect() };
    },
  });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  return {
    ...f, now,
    pump() { for (let next = queue.shift(); next; next = queue.shift()) next(); },
    retry: () => retries.pop()!(),
    shown: () => ({
      status: f.root.querySelector('[slot=header-actions] [role=status]')!.textContent!.split(' · ')[0],
      text: Buffer.concat(f.surfaces.at(-1)!.chunks).toString(),
      open: [...f.root.querySelectorAll<HTMLButtonElement>('[slot=header-actions] > .st-filterBar button')]
        .filter((node) => !node.closest('[hidden]') && !node.disabled).map((node) => node.textContent),
    }),
  };
}

const ways = ['stops, and starts again locked', 'gives its place to another server, which starts locked', 'locks while it runs', 'puts its workstation in quarantine'];
for (const way of ways) {
  test(`a terminal comes back by itself when its site ${way}, once a person lifts the lock and its workstation is there`, async (t) => {
    let site = start();
    const p = page(t, site);
    const before = site.workstation();
    p.pump();
    button(p.root, 'Unnamed session').click();
    p.pump();
    before.writes('before');
    p.pump();
    assert.deepEqual([p.shown().status, p.shown().text], ['Viewing only', 'before']);

    const quarantine = way.startsWith('puts');
    if (quarantine) {
      await site.state.restrict('quarantined');
      site.broker.invalidateAuthorizations('quarantined');
    } else if (way.startsWith('locks')) {
      await site.state.restrict('recovery_required');
      site.beat();
    } else {
      if (way.startsWith('gives')) {
        site.replace();
        p.pump();
        assert.deepEqual([p.shown().status, p.shown().text], [en('terminal.resuming'), 'before']);
      }
      site = start(true);
      p.now.cut();
      p.now.site = site;
      p.retry();
    }
    for (let time = 0; time < 4; time++) {
      p.pump();
      assert.deepEqual(p.shown(), { status: en(quarantine ? 'refused.node-quarantined' : 'refused.recovery-required'), text: '', open: ['Back to the list', 'Try again'] });
      site.beat();
    }

    assert.equal((await site.state.permit(quarantine ? 'unquarantine' : 'resume-after-unclean', site.state.snapshot().stateGeneration, 'key')).ok, true);
    site.beat();
    p.pump();
    assert.equal(p.shown().status, en('terminal.cut'));
    // Then the workstation comes back with its first list.
    const back = site.workstation();
    site.beat();
    p.pump();
    back.writes('before, and after');
    p.pump();
    site.beat();
    assert.deepEqual([p.shown().status, p.shown().text, back.asked()], ['Viewing only', 'before, and after', [null]], 'asked for once, with all of its lines');
    assert.ok(p.shown().open.includes('Take control'));
  });
}

test('a terminal that a person stopped tells the stop until it is lifted, then opens again on one tap', async (t) => {
  const site = start();
  const p = page(t, site);
  const before = site.workstation();
  p.pump();
  button(p.root, 'Unnamed session').click();
  p.pump();
  before.writes('before');
  p.pump();

  // The site ends its pages first, then writes the stop.
  site.broker.killAll();
  await site.state.restrict('killed');
  p.pump();
  p.now.cut();
  p.retry();
  for (let time = 0; time < 3; time++) {
    p.pump();
    assert.deepEqual(p.shown(), { status: en('lock.killed'), text: '', open: ['Back to the list'] });
    site.beat();
  }

  assert.equal((await site.state.permit('reactivate', site.state.snapshot().stateGeneration, 'key')).ok, true);
  site.beat();
  p.pump();
  assert.deepEqual(p.shown(), { status: en('terminal.closedByStop'), text: '', open: ['Back to the list', 'Open again'] });
  // Its workstation is not there yet: the page says that it waits for it.
  button(p.root, 'Open again').click();
  p.pump();
  assert.equal(p.shown().status, en('terminal.cut'));
  const back = site.workstation();
  site.beat();
  p.pump();
  back.writes('before, and after');
  p.pump();
  site.beat();
  assert.deepEqual([p.shown().status, p.shown().text, back.asked()], ['Viewing only', 'before, and after', [null]]);
});
