import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

// Two tabs share one sealed cookie (one sign-in). Each takes control of its
// own terminal on that session, in any order, with no ceremony to replace
// or refuse: the broker issues one connection-bound grant per tab.
test('two tabs take control at the same time on the same sign-in', async (t) => {
  const live = await liveRuntime(t);
  const node = await workstation(t, live, ['sess-1', 'sess-2']);
  const first = await tab(t, live, 'sess-1');
  const second = await tab(t, live, 'sess-2');
  first.acquire();
  second.acquire();
  assert.equal((await first.received.next('term.ctl.state')).state, 'granted');
  assert.equal((await second.received.next('term.ctl.state')).state, 'granted');
  assert.equal((await node.next('term.ctl')).sid, 'sess-1', 'the first tab reaches the workstation');
  assert.equal((await node.next('term.ctl')).sid, 'sess-2', 'the second tab reaches the workstation');
  assert.equal(first.received.all('conn.state').at(-1)?.controlFromSiteSession, true);
  assert.equal(second.received.all('conn.state').at(-1)?.controlFromSiteSession, true);
});
