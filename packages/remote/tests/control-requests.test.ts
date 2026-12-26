import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// A request for control is judged over several waits: the health of the site, then what must
// be written first, then the workstation. Whatever happens during one of them, the request
// that was waiting does nothing more, even when the same page asks again meanwhile.

type Pages = ReturnType<typeof controlledPages>;
type Page = ReturnType<Pages['page']>;
type Node = ReturnType<Pages['workstation']>;
interface Scene { h: Pages; node: Node; page: Page; ch: number }

const asked = (node: Node) => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire');
/** The workstation was told that the epoch it granted is over: released, or its channel closed. */
const ended = (node: Node, ch: number, epoch: number) => node.socket.frames.some((frame) =>
  (frame.t === 'term.close' && frame.ch === ch) ||
  (frame.t === 'term.ctl' && frame.action === 'release' && frame.ch === ch && frame.epoch === epoch));

/** A page about to make its last click: it already holds the sign-in grant. */
async function ready() {
  const h = controlledPages();
  const page = h.page();
  const node = h.workstation();
  const ch = page.open(node);
  // A second terminal lets us distinguish a connection grant from a lease on the first.
  page.open(node, second, 3);
  await page.take();
  h.granted(node, 1);
  page.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
  node.states(ch, 'released', 1);
  const click = () => page.take();
  return { h, node, page, ch, click };
}

const waits = ['health', 'term-ctl-intent'] as const;
const interruptions: Record<string, (scene: Scene) => void> = {
  'the page is gone': ({ page }) => page.drop(),
  'the page closes the terminal': ({ page }) => page.send({ t: 'term.close', ch: 2, sid: terminal.sid }),
  'emergency stop': ({ h }) => h.broker.killAll(),
  revocation: ({ h }) => h.broker.invalidateAuthorizations('key-revoked'),
  'sharing of this terminal ends': ({ h }) => h.broker.revokeShare(terminal.sid),
  'sharing of another terminal ends': ({ h }) => h.broker.revokeShare(second.sid),
  'the terminal leaves the list': ({ node }) => node.changes({ removes: [terminal.sid] }),
  'the terminal cannot be operated': ({ h, node }) => node.changes({ upserts: [h.row(terminal, { operable: false })] }),
  'the terminal is shared anew': ({ h, node }) => node.changes({ upserts: [h.row(terminal, { shareRevision: 'revision-2' })] }),
  'the link may not be operated': ({ h }) => { h.site.mayOperate = false; },
  logout: ({ h }) => h.broker.logout(h.session.siteSessionId, h.session.expiresAt),
  'the session ends': ({ h }) => h.clock.advance(h.session.expiresAt - h.clock.now()),
  'the session is too short for a lease': ({ h }) => h.clock.advance(h.session.expiresAt - h.clock.now() - 1_000),
  'another site takes over': ({ h }) => h.broker.closeTrunk(),
  'a new link of the workstation replaces this one': ({ h }) => { h.workstation(); },
};
/** B2: the workstation retires the channel of the request itself, so no grant can follow on it. */
const retirements: Record<string, (scene: Scene) => void> = {
  'the terminal ends at the workstation': ({ node, ch }) => node.receive({ t: 'term.exit', ch, sid: terminal.sid }),
  'the workstation withdraws the terminal on its channel': ({ node, ch }) =>
    node.receive({ t: 'err', ch, code: 'excluded', retryable: false }),
  'the workstation says that the terminal is shared no more': ({ node, ch }) =>
    node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' }),
};

for (const point of waits) {
  {
    test(`nothing interrupted during « ${point} » reaches the workstation`, async (t) => {
      for (const [name, interrupt] of Object.entries({ ...interruptions, ...retirements })) await t.test(name, async () => {
        const { h, node, page, ch, click } = await ready();
        const before = asked(node).length;
        const first = h.hold(point);
        await click();
        interrupt({ h, node, page, ch });
        await first.go();
        assert.equal(asked(node).length, before);
        assert.notEqual(page.socket.all('term.ctl.state').at(-1)?.state, 'granted');
      });
    });
  }

  test('a lease granted to a request that is over is given back', async (t) => {
    for (const [name, interrupt] of Object.entries(interruptions)) await t.test(name, async () => {
      const { h, node, page, ch, click } = await ready();
      await click();
      const epoch = 2;
      interrupt({ h, node, page, ch });
      if (node.socket.closed === undefined) {
        const seen = page.socket.all('term.ctl.state').length;
        node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch });
        assert.equal(node.socket.closed, undefined, 'the link is kept');
        // FL8: a channel of a session that left the list closes later, as the workstation retires it too.
        h.clock.advance(5_000);
        assert.ok(ended(node, ch, epoch), 'the workstation is told');
        // The page has no epoch yet: an answer that named one would leave it waiting.
        const answers = page.socket.all('term.ctl.state').slice(seen) as { state: string; epoch?: number }[];
        assert.ok(answers.length <= 1 && answers.every(({ state, epoch }) => state !== 'granted' && epoch === undefined),
          JSON.stringify(answers));
      }
      if (page.socket.closed === undefined) await page.type(epoch);
      assert.equal(h.typed(node), 0);
    });
  });
}

test('a refused request does not come back to life when the same page asks again', async () => {
  const { h, node, page, click } = await ready();
  const before = asked(node).length;
  const first = h.hold('health');
  await click();
  h.broker.revokeShare(second.sid);
  // The fence moved: the first request is over. The second is judged anew
  // from the sign-in session and is still being judged at the same wait.
  const again = h.hold('health');
  await page.take();
  await first.go();
  assert.equal(asked(node).length, before, 'the first request was revoked');
  await again.go();
  assert.equal(asked(node).length, before + 1, 'the second one is authorized');
});

// M1: the health of the site or a write of the audit can fail during its wait.
test('a wait that fails ends the request there: nothing is asked, and the page is told', async () => {
  for (const point of waits) {
    const { h, node, page, click } = await ready();
    const before = asked(node).length;
    const told = page.socket.all('term.ctl.state').length;
    const failing = h.hold(point);
    await click();
    await failing.fail();
    assert.equal(asked(node).length, before, point);
    assert.equal(page.socket.all('term.ctl.state').length, told + 1, `${point}: one answer`);
    const { state, reason } = page.state() as { state: string; reason?: string };
    assert.deepEqual([state, reason], ['refused-step-up-required', 'audit-unavailable'], point);
  }
});

// M1: the site can stop being healthy between its first read and the last checks of a request.
test('a site that is not healthy any more once the intent is written asks nothing, and the page is told', async () => {
  {
    const { h, node, page, click } = await ready();
    const before = asked(node).length;
    const intent = h.hold('term-ctl-intent');
    await click();
    h.site.healthy = false;
    await intent.go();
    assert.equal(asked(node).length, before);
    const { state, reason } = page.state() as { state: string; reason?: string };
    assert.deepEqual([state, reason], ['refused-step-up-required', 'audit-unavailable']);
    const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
    assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId && receipt.event === 'term-ctl-outcome')
      .map(({ outcome, reason: why }) => [outcome, why]), [['refused', 'audit-unavailable']]);
  }
});

// M4 (r3), routine form: an acquire is judged against the share published
// when it executes. The share changes and the page opens the terminal again:
// the fresh channel carries the new share and its acquire is asked at once.
test('an acquire after the share changed and the terminal reopened is asked under the new share', async () => {
  for (const how of ['plain', 'for a share with no revision'] as const) {
    const h = controlledPages();
    const page = h.page();
    const node = h.workstation(how === 'for a share with no revision'
      ? [h.row(terminal, { shareRevision: undefined }), h.row(second)] : undefined);
    page.open(node);
    node.changes({ upserts: [h.row(terminal, { shareRevision: 'revision-2' })] });
    page.send({ t: 'term.close', ch: 2, sid: terminal.sid });
    page.open(node);
    await page.take();
    assert.equal(asked(node).length, 1, `${how}: the share it has now holds`);
    assert.equal(h.proofReads.count, 0);
  }
});

for (const wait of ['health', 'term-ctl-intent']) {
  test(`a changed share during ${wait} asks nothing of the workstation`, async () => {
    for (const [change, reason] of [
      [{ shareRevision: 'revision-2' }, 'excluded'], [{ shareRevision: undefined }, 'excluded'],
      [{ generation: 'new' }, 'stale-incarnation'], [{ incarnation: 'another' }, 'stale-incarnation'],
      [{ operable: false }, 'excluded'],
    ] as const) {
      const h = controlledPages();
      const page = h.page();
      const node = h.workstation();
      page.open(node);
      page.open(node, second, 3);
      const gate = h.hold(wait);
      const before = page.socket.all('term.ctl.state').length;
      await page.take();
      node.changes({ upserts: [h.row(terminal, change)] });
      await gate.go();
      if (wait === 'health') {
        assert.equal(page.socket.all('conn.state').some(({ controlGrant }) => controlGrant), false,
          'no grant is issued under a share that is no longer published');
      }
      assert.equal(asked(node).length, 0);
      const answers = page.socket.all('term.ctl.state').slice(before) as { state: string; reason?: string }[];
      assert.deepEqual(answers.map(({ state }) => state), ['refused-step-up-required']);
      assert.equal(answers.at(-1)?.reason, reason);
      page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
      await settle();
      assert.deepEqual(asked(node).map(({ sid }) => sid), [second.sid], 'another terminal is unaffected');
    }
  });
}
