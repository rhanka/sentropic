import { createIdentity, Workstation } from './interop-gate/h2a-workstation.ts';
import { seedWorkspace } from './fixtures/identity-pg.ts';
import { liveRuntime, siteKeys } from './fixtures/live/runtime.ts';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPublicKey } from 'node:crypto';
import { systemClock, type BrowserFrame } from '../src/broker/protocol.ts';
import { eventually, health, migrationJobFixture, observingPage, skip } from './fixtures/migration-job-pg.ts';

/**
 * The published workstations against the shipped site's link question and its
 * real database. Each case waits out the real 47 s resume hold-off on the
 * legacy paths, so the cases live in their own file under the 480 s file limit.
 */

const { app, asMigration, setup, teardown, url, writer } = migrationJobFixture('mjl');
after(teardown);

async function until(ms: number, check: () => boolean | Promise<boolean>, message: string) {
  for (const deadline = Date.now() + ms; !await check(); await sleep(100)) assert.ok(Date.now() < deadline, message);
}

// The published workstations against the shipped site and its real database: the
// production one (0.48.5, no link question) and the first that asks (0.51.0).
for (const [meshVersion, linkQuery] of [['0.48.5', 'on'], ['0.51.0', 'on'], ['0.51.0', 'off']] as const) {
  test(`published workstation ${meshVersion} takes control, is cut and comes back (link question ${linkQuery})`, { skip }, async t => {
    await setup();
    const identity = await createIdentity(meshVersion);
    assert.equal(identity.version, meshVersion);
    const keys = { ...siteKeys(), publicKey: createPublicKey(identity.publicKeyPem) };
    const live = await liveRuntime(t, { REMOTE_PINNED_NODE_ID: identity.nodeId, ...(linkQuery === 'off' ? { REMOTE_TRUNK_LINK_QUERY: 'off' } : {}) },
      { app: url(app), writer: url(writer) },
      { clock: systemClock, qualifiedClock: undefined, brokerGeneration: undefined, controlStateStore: undefined }, keys);
    const { tenantId, ownerUserId: userId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'no real lease');
    const machine = await Workstation.start({
      origin: live.config.base.publicOrigin, meshId: live.config.base.meshId, tenantId: live.config.tenantId,
    }, { terminal: 'available', clockErrorMs: 100, meshVersion, socketUrl: `ws://127.0.0.1:${live.publicPort}/trunk/v1` });
    t.after(() => machine.stop());
    const { tap, terminal } = machine;
    const asks = meshVersion === '0.51.0' && linkQuery === 'on';
    let held = false;
    async function control(text: string): Promise<{ page: { frames: BrowserFrame[] }; type: (typed: string) => Promise<void> }> {
      await until(15_000, () => machine.status().state === 'ready', 'no active trunk');
      const page = await observingPage(t, live);
      page.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await eventually(async () => page.frames.some(f => f.t === 'cat.snapshot.part' && f.rows.length > 0), 'no catalogue');
      const sid = page.frames.findLast(f => f.t === 'cat.snapshot.part')!.rows[0].sid;
      page.send({ t: 'term.open', ch: 2, sid, nodeId: identity.nodeId, mode: 'observe',
        afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
      await eventually(async () => page.frames.some(f => f.t === 'term.opened'), 'no terminal');
      const { generation, incarnation } = page.frames.findLast(f => f.t === 'term.opened')!;
      page.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      const states = () => page.frames.filter(f => f.t === 'term.ctl.state' && f.ch === 2);
      const ask = async (fields: Record<string, unknown>) => {
        const before = states().length;
        page.send({ t: 'term.ctl', ch: 2, sid, generation, incarnation, action: 'acquire', ...fields } as never);
        await eventually(async () => states().length > before, 'no control answer');
        return states().at(-1)!;
      };
      const challenge = await ask({});
      if (held) {
        // Another page still holds the terminal: it kept its control across the cut.
        assert.equal(challenge.state, 'refused-held');
        return { page, type: async () => {} };
      }
      assert.equal(challenge.state, 'refused-step-up-required');
      const start = await live.request('/auth/step-up/start', { method: 'POST', body: new URLSearchParams({ startTicket: String(challenge.startTicket) }) });
      assert.equal(start.status, 303);
      assert.equal((await live.request(live.provider.approve(start.headers.get('location')!, Date.now()))).status, 303);
      const grant = await ask({ acquireChallengeId: challenge.acquireChallengeId });
      assert.equal(grant.state, 'granted', JSON.stringify(grant));
      let inSeq = 0;
      const type = async (typed: string) => {
        const written = terminal.writes.length;
        const sent = ++inSeq;
        page.send({ t: 'term.in', ch: 2, sid, generation, incarnation, epoch: grant.epoch, inSeq: sent, ackThrough: sent - 1,
          origin: 'user', dataB64: Buffer.from(typed).toString('base64') } as never);
        const from = page.frames.length;
        await until(12_000, () => page.frames.some(f => f.t === 'term.in.ack' && f.ch === 2 && f.inSeq === sent && f.result === 'applied'),
          'input not applied: ' + JSON.stringify(page.frames.slice(from - 12).filter(f => f.ch === 2 || f.t === 'conn.state' || f.t === 'err')));
        assert.deepEqual(terminal.writes.slice(written), [typed]);
      };
      await type(text);
      return { page, type };
    }
    await until(15_000, () => machine.status().state === 'ready', 'no first trunk');
    const hello = tap.last('broker', 'hello')!;
    assert.equal(hello.linkQuery, linkQuery === 'on' ? 1 : undefined);
    const first = await control('before the cut');
    assert.deepEqual(tap.onLink(0, 'h2a').slice(0, 1).map(r => r.t), [asks ? 'link.query' : 'auth']);
    const cut = Date.now();
    const before = first.page.frames.length;
    tap.cut();
    await until(60_000, () => tap.count('broker', 'ready') === 2 && machine.status().state === 'ready', 'the workstation never came back');
    const back = Date.now() - cut;
    const links = tap.count('broker', 'hello');
    const last = tap.onLink(links - 1, 'h2a').map(r => r.t);
    assert.equal(last[0], asks ? 'link.query' : 'auth');
    if (asks) assert.equal(tap.onLink(links - 1, 'broker').find(r => r.t === 'link.state')?.state, 'clear');
    assert.equal(tap.events.some(e => e.from === 'h2a' && e.record.t === 'link.query'), asks);
    // Back within the workstation's 30 s control grace, the page that held control
    // keeps it with no new passkey, and another page is told the terminal is held.
    // Back after it (the legacy 47 s), control was let go and is taken again.
    held = back < 25_000;
    if (asks) assert.ok(held, `back after ${back} ms`);
    else assert.ok(back > 25_000, `the legacy path waits: back after ${back} ms`);
    if (held) {
      // The site reopens the page's terminal on the new link and resumes its lease first.
      await until(12_000, () => first.page.frames.slice(before).some(f => f.t === 'term.in.synced' && f.ch === 2), 'no lease resume');
      await first.type('kept across the cut');
    }
    await control('after the cut');
    const controlled = Date.now() - cut;
    const snapshot = live.controlState.snapshot();
    assert.deepEqual([snapshot.killed, snapshot.quarantined, snapshot.revokedNodeFingerprints], [false, false, []]);
    assert.equal(machine.killed(), false);
    t.diagnostic(`back after ${back} ms on dial ${links}, control ${held ? 'kept' : 'taken again'} after ${controlled} ms`);
  });
}
