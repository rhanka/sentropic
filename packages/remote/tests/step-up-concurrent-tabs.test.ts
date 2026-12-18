import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime } from './fixtures/live/runtime.ts';

// One browser holds one step-up ceremony at a time: a single sealed cookie
// names it, and a second tab that starts its own replaces the first. The shipped
// composition must refuse the replaced tab without granting it anything, leave
// the other tab alone, and let the refused one start over.
for (const order of ['the replaced tab answers first', 'the current tab answers first'] as const) {
  test(`two tabs confirm at the same time: ${order}`, async (t) => {
    const live = await liveRuntime(t);
    const node = await workstation(t, live, ['sess-1', 'sess-2']);
    const replaced = await tab(t, live, 'sess-1');
    const current = await tab(t, live, 'sess-2');
    const first = await replaced.startCeremony();
    const second = await current.startCeremony();
    const answer = (location: string) => live.request(live.provider.approve(location, live.clock.now()));

    const refuse = async () => {
      const refused = await answer(first.location);
      assert.equal(refused.status, 400);
      assert.match(await refused.text(), /state_mismatch/u);
      assert.equal((await replaced.retry(first.id)).state, 'step-up-pending', 'the replaced ceremony proves nothing');
    };
    const grant = async () => {
      assert.equal((await answer(second.location)).status, 303);
      assert.equal((await current.retry(second.id)).state, 'granted');
      assert.equal((await node.next('term.ctl')).sid, 'sess-2', 'only the proven tab reaches the workstation');
    };
    for (const step of order.startsWith('the replaced') ? [refuse, grant] : [grant, refuse]) await step();
    assert.equal(node.count('term.ctl'), 0, 'the refused tab asked the workstation for nothing');

    // Recovery: a fresh ceremony in the refused tab, with the other still in control.
    const again = await replaced.startCeremony();
    assert.notEqual(again.id, first.id, 'a fresh challenge');
    assert.equal((await answer(again.location)).status, 303);
    assert.equal((await replaced.retry(again.id)).state, 'granted');
    assert.equal((await node.next('term.ctl')).sid, 'sess-1');
  });
}
