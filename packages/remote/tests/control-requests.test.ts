import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// A request for control is judged over several waits: the health of the site, what must be
// written first, the passkey, then the workstation. Whatever happens during one of them, the
// request that was waiting does nothing more, even when the same page asks again meanwhile.

type Pages = ReturnType<typeof controlledPages>;
type Page = ReturnType<Pages['page']>;
type Node = ReturnType<Pages['workstation']>;
interface Scene { h: Pages; node: Node; page: Page; ch: number }

const asked = (node: Node) => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire');
/** The workstation was told that the epoch it granted is over: released, or its channel closed. */
const ended = (node: Node, ch: number, epoch: number) => node.socket.frames.some((frame) =>
  (frame.t === 'term.close' && frame.ch === ch) ||
  (frame.t === 'term.ctl' && frame.action === 'release' && frame.ch === ch && frame.epoch === epoch));

/** A page about to make its last click: it holds a grant already, or it has just used its passkey. */
async function ready(path: 'grant' | 'passkey') {
  const h = controlledPages();
  const page = h.page();
  const node = h.workstation();
  const ch = page.open(node);
  // A second terminal lets us distinguish a connection grant from a lease on the first.
  page.open(node, second, 3);
  await page.take();
  let { challenge } = page.confirm();
  let click = () => page.take(challenge);
  if (path === 'grant') {
    await click();
    h.granted(node, 1);
    page.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
    node.states(ch, 'released', 1);
    click = () => page.take();
  }
  return { h, node, page, ch, click };
}

const waits = {
  grant: ['health', 'term-ctl-intent'],
  passkey: ['health', 'step-up-consume-intent', 'proof', 'step-up-consumed', 'term-ctl-intent'],
} as const;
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
  logout: ({ h }) => h.broker.logout(h.session.siteSessionId),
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

for (const path of ['grant', 'passkey'] as const) {
  for (const point of waits[path]) {
    test(`${path}: nothing interrupted during « ${point} » reaches the workstation`, async (t) => {
      for (const [name, interrupt] of Object.entries({ ...interruptions, ...retirements })) await t.test(name, async () => {
        const { h, node, page, ch, click } = await ready(path);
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

  test(`${path}: a lease granted to a request that is over is given back`, async (t) => {
    for (const [name, interrupt] of Object.entries(interruptions)) await t.test(name, async () => {
      const { h, node, page, ch, click } = await ready(path);
      await click();
      const epoch = path === 'grant' ? 2 : 1;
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
  for (const path of ['grant', 'passkey'] as const) for (const point of waits[path]) {
    const { h, node, page, click } = await ready(path);
    const before = asked(node).length;
    const first = h.hold(point);
    await click();
    h.broker.revokeShare(second.sid);
    // The grant is gone: the second request needs a passkey, and is still being judged.
    await page.take();
    assert.equal(page.state().state, 'refused-step-up-required', `${path} ${point}`);
    const again = h.hold('step-up-consume-intent');
    await page.take(page.confirm().challenge);
    await first.go();
    assert.equal(asked(node).length, before, `${path} ${point}: the first request was revoked`);
    await again.go();
    assert.equal(asked(node).length, before + 1, `${path} ${point}: the second one is authorized`);
  }
});

// M1: the health of the site, a write of the audit or the read of the proof can fail during its wait.
test('a wait that fails ends the request there: nothing is asked, and the page is told', async () => {
  for (const path of ['grant', 'passkey'] as const) for (const point of waits[path]) {
    const { h, node, page, click } = await ready(path);
    const before = asked(node).length;
    const told = page.socket.all('term.ctl.state').length;
    const failing = h.hold(point);
    await click();
    await failing.fail();
    assert.equal(asked(node).length, before, `${path} ${point}`);
    assert.equal(page.socket.all('term.ctl.state').length, told + 1, `${path} ${point}: one answer`);
    const { state, reason } = page.state() as { state: string; reason?: string };
    assert.deepEqual([state, reason], ['refused-step-up-required',
      point === 'proof' ? 'step-up-store-unavailable' : 'audit-unavailable'], `${path} ${point}`);
  }
});

// M1: the site can stop being healthy between its first read and the last checks of a request.
test('a site that is not healthy any more once the intent is written asks nothing, and the page is told', async () => {
  for (const path of ['grant', 'passkey'] as const) {
    const { h, node, page, click } = await ready(path);
    const before = asked(node).length;
    const intent = h.hold('term-ctl-intent');
    await click();
    h.site.healthy = false;
    await intent.go();
    assert.equal(asked(node).length, before, path);
    const { state, reason } = page.state() as { state: string; reason?: string };
    assert.deepEqual([state, reason], ['refused-step-up-required', 'audit-unavailable'], path);
    const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
    assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId && receipt.event === 'term-ctl-outcome')
      .map(({ outcome, reason: why }) => [outcome, why]), [['refused', 'audit-unavailable']], path);
  }
});

// M4 (r3): a challenge is for the share it was given under. The share changes and the page opens
// the terminal again: the old challenge proves nothing, and its passkey is not spent.
test('a challenge, also one given again after a failed passkey, holds only for the share it was given under', async () => {
  for (const how of ['after a failed passkey', 'for a share with no revision'] as const) {
    const h = controlledPages();
    const page = h.page();
    const node = h.workstation(how === 'for a share with no revision'
      ? [h.row(terminal, { shareRevision: undefined }), h.row(second)] : undefined);
    page.open(node);
    await page.take();
    if (how === 'after a failed passkey') {
      // A proof of another person: the step fails, and the page is given a new challenge.
      await page.take(page.confirm({ userId: 'someone-else' }).challenge);
      assert.equal((page.state() as { reason?: string }).reason, 'step-up-target-mismatch');
    }
    node.changes({ upserts: [h.row(terminal, { shareRevision: 'revision-2' })] });
    page.send({ t: 'term.close', ch: 2, sid: terminal.sid });
    page.open(node);
    const before = asked(node).length;
    const { challenge, proof } = page.confirm();
    await page.take(challenge);
    assert.equal(asked(node).length, before, `${how}: nothing is asked under the old share`);
    assert.equal(h.spent.has(proof.jti), false, `${how}: the passkey is not spent`);
    assert.equal((page.state() as { reason?: string }).reason, 'step-up-target-mismatch', how);
    await page.take(page.confirm().challenge);
    assert.equal(asked(node).length, before + 1, `${how}: the challenge of the share it has now holds`);
  }
});

for (const wait of ['step-up-consume-intent', 'proof', 'step-up-consumed']) {
  test(`a changed share during ${wait} cannot give the connection a grant`, async () => {
    for (const change of [
      { shareRevision: 'revision-2' }, { shareRevision: undefined }, { generation: 'new' },
      { incarnation: 'another' }, { operable: false },
    ]) {
      const { h, node, page, click } = await ready('passkey');
      const original = page.state();
      assert.ok(original.state === 'refused-step-up-required' && original.acquireChallengeId);
      const gate = h.hold(wait);
      const before = page.socket.all('term.ctl.state').length;
      await click();
      node.changes({ upserts: [h.row(terminal, change)] });
      await gate.go();
      if (wait === 'step-up-consume-intent') assert.equal(h.spent.size, 0);
      assert.equal(page.socket.all('conn.state').some(({ controlGrant }) => controlGrant), false);
      assert.deepEqual(page.socket.all('term.ctl.state').slice(before).map(({ state }) => state), ['refused-step-up-required']);
      page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
      await settle();
      assert.equal(asked(node).length, 0);
      const next = page.state();
      assert.equal(next.ch, 3);
      assert.ok(next.state === 'refused-step-up-required' && next.startTicket);
      assert.notEqual(next.acquireChallengeId, original.acquireChallengeId);
      assert.equal(h.broker.redeemStartTicket(next.startTicket).ok, true);
      page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire', acquireChallengeId: page.confirm().challenge });
      await settle();
      assert.deepEqual(asked(node).map(({ sid }) => sid), [second.sid]);
    }
  });
}
