import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminal } from './fixtures/broker/scenario.ts';
import { button } from './fixtures/ui/browser.ts';
import { joined } from './fixtures/ui/joined.ts';

// The real page on the real broker asks for control, and each answer of the site lets it ask again.

const timeout = 5_000;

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
