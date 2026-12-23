import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

test('a refusal or a loss that names only the channel reaches the page, and cuts nothing', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  const ch = owner.open(node);
  await owner.take();
  await owner.take(owner.confirm().challenge);
  node.states(ch, 'refused-recent-human');
  const { state, generation, incarnation } = owner.state();
  assert.deepEqual([state, generation, incarnation], ['refused-recent-human', terminal.generation, terminal.incarnation]);
  h.clock.advance(60_000);
  assert.equal(node.socket.closed, undefined);

  await owner.take();
  h.granted(node, 1);
  node.states(ch, 'taken-back', 1);
  assert.deepEqual([owner.state().state, owner.state().epoch], ['taken-back', 1]);
  await owner.type(1);
  assert.equal(h.typed(node), 0);

  // An instance that is named has to be the right one.
  await owner.take();
  node.receive({ t: 'term.ctl.state', ch, ...terminal, incarnation: 'host-0', state: 'refused-recent-human' });
  assert.equal(owner.state().state, 'taken-back');
});
