import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminal } from './fixtures/broker/scenario.ts';
import { button } from './fixtures/ui/browser.ts';
import { joined } from './fixtures/ui/joined.ts';

// The real page on the real broker asks for control, and each answer of the site lets it ask again.

const timeout = 5_000;
/** The button that asks for control, whatever it says: « Take control », or « … again » after a loss. */
const take = (root: HTMLElement) => [...root.querySelectorAll('button')].find((item) => ['Take control', 'Resume'].includes(item.getAttribute('aria-label') ?? ''))!;

/** The page of `joined`, which gave control back, asks for it again. */
async function asking(t: Parameters<typeof joined>[0]) {
  const j = await joined(t);
  button(j.f.root, 'Release control').click();
  j.pump();
  button(j.f.root, 'Take control').click();
  j.pump();
  const asked = () => j.node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  assert.equal(asked(), 2, 'the request reaches the workstation');
  assert.equal(button(j.f.root, 'Take control').disabled, true, 'the page waits for the answer');
  return { ...j, asked };
}

test('a grant that the site no longer accepts answers the page, and the page can ask again', { timeout }, async (t) => {
  const j = await asking(t);
  // Every grant goes while the workstation is asked, as on a kill or a write the site cannot make.
  j.s.service.invalidateAuthorizations('audit-unavailable');
  j.node.receive({ t: 'term.ctl.state', ch: j.node.socket.last('term.open').ch, ...terminal, state: 'granted', epoch: 8 });
  j.pump();
  assert.deepEqual([j.node.socket.last('term.ctl').action, j.node.socket.last('term.ctl').epoch], ['release', 8]);
  assert.equal(button(j.f.root, 'Take control').disabled, false, 'the page is answered');
  button(j.f.root, 'Take control').click();
  j.pump();
  assert.equal(j.asked(), 3);
});

// Server need 1: the lease of the page stays with its former connection until the workstation
// answers the sync of the new one. Until then, a press could only be lost.
test('a page back on a new connection is told of its loss when the workstation answers, and its first press asks', { timeout }, async (t) => {
  for (const answer of ['refused', 'synced'] as const) {
    const j = await joined(t);
    const asked = () => j.node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
    j.pages[0].cut();
    j.retries.pop()!();
    await j.pages[1].open();
    const { ch } = j.node.socket.last('term.open');
    j.node.opened(ch, 7);
    j.pump();
    // A person presses as soon as the page lets them.
    take(j.f.root).click();
    j.pump();
    assert.equal(asked(), 1, `${answer}: nothing is asked before the answer`);
    if (answer === 'refused') j.node.receive({ t: 'err', ch, code: 'not-controller', retryable: false });
    else j.node.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false });
    j.pump();
    take(j.f.root).click();
    j.pump();
    assert.equal(asked(), 2, `${answer}: the first press after it asks`);
    j.node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 8 });
    j.pump();
    assert.equal(j.shown().status, 'You have control', answer);
  }
});

// RESULTS #15: a ping without its pong makes the workstation away for its pages at once. A grant
// that comes meanwhile would reach a page that reads none.
test('a grant that comes while the workstation is away goes back, and the page takes control when it returns', { timeout }, async (t) => {
  const j = await asking(t);
  const ch = j.node.socket.last('term.open').ch;
  j.node.quiet(true);
  j.pump();
  j.node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 8 });
  j.pump();
  // The pong comes late: the link ends, and the workstation, which may still hold epoch 8, dials again.
  j.node.quiet(false);
  const back = j.s.node();
  back.catalogue();
  j.pump();
  const again = back.socket.last('term.open').ch;
  back.opened(again, 8);
  if (back.socket.all('term.in.sync').length > 0) {
    back.receive({ t: 'term.in.synced', ch: again, sid: terminal.sid, epoch: 8, syncedThroughInSeq: 0, evicted: false });
  }
  j.pump();
  take(j.f.root).click();
  j.pump();
  assert.equal(back.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, 1, 'the press asks');
  back.receive({ t: 'term.ctl.state', ch: again, ...terminal, state: 'granted', epoch: 9 });
  j.pump();
  assert.equal(j.shown().status, 'You have control');
});
