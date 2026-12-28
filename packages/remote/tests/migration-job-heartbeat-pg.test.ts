import { seedWorkspace } from './fixtures/identity-pg.ts';
import { tab, workstation } from './fixtures/live/peers.ts';
import { liveRuntime, siteKeys } from './fixtures/live/runtime.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { systemClock, type BrowserFrame, type BrowserRecord } from '../src/broker/protocol.ts';
import { WebSocket } from 'ws';
import { once } from 'node:events';
import pg from 'pg';
import { RemoteBroker, type ChatMutation } from '../src/broker/broker.ts';
import { brokerClaimSql, brokerHeartbeatSql, createBrokerGeneration, type BrokerGenerationPool } from '../src/server/broker-generation.ts';
import { createLinuxQualifiedClock } from '../src/server/qualified-clock.ts';
import { computeKeyFingerprint, controlStatePermitSql, controlStateRestrictSql, controlStateSelectSql, PgControlStateStore } from '../src/server/control-state-store.ts';
import type { LiveRuntime } from './fixtures/live/runtime.ts';
import {
  blockedBackend, eventually, health, migrationJobFixture, observingPage, orderId, recover, skip, take,
} from './fixtures/migration-job-pg.ts';

const {
  admin, app, asMigration, asRole, blockHeartbeat, connect, controlledSite, inspect, setup, silence,
  site, teardown, timedSite, url, writer,
} = migrationJobFixture('mjh');
after(teardown);

test('at 5900 ms the lease cuts keys, output, approvals, answers and stop until confirmation', { skip }, async t => {
  const views = t.mock.method(RemoteBroker.prototype, 'resolveChatView');
  const { live, clock, desk, phone, epoch, ready } = await controlledSite(t);
  const headers = { 'X-Remote-View': String(phone.opened.chatViewRef), 'X-Remote-Epoch': String(epoch),
    'X-Remote-Revision': '1', 'Content-Type': 'application/json' };
  const chat = '/api/v1/chat/sessions/s1/';
  assert.equal((await live.request(chat + 'bootstrap', { headers })).status, 200);
  // v1 issues no HTTP approval handles. Also exercise the actual mutation
  // gate with the authenticated session and view captured at bootstrap.
  const { this: broker, arguments: [session], result: view } = views.mock.calls[0];
  assert.ok(view);
  const submit = (payload: ChatMutation['payload']) => (broker as RemoteBroker).mutateChat(session, view, {
    epoch, payload, byteCount: 180, current: () => true,
    dispatch: () => () => assert.fail('lost command'),
  });
  const commands = [
    { t: 'sx.permission', requestId: 'request', decision: 'allow', argsDigest: 'a'.repeat(64) },
    { t: 'sx.input', inputId: epoch + ':abcdefghijklmnop', text: 'yes' },
  ] as const;
  for (const command of commands) {
    assert.equal(await submit(command), 202);
    await desk.next(command.t);
  }
  phone.stop();
  await desk.next('term.stop');
  await blockHeartbeat(clock, async () => {
    // Deliver the first timeout late. The retry is now outstanding across
    // the deadline, before the watchdog has had a chance to close the link.
    clock.advance(3_899);
    assert.equal(await ready(), 200);
    phone.type(epoch, 1);
    await desk.next('term.in');
    desk.output('before');
    await phone.received.next('term.out');
    clock.advance(1);
    assert.equal(await ready(), 503);
    for (const command of commands) assert.equal(await submit(command), 409);
    for (const [path, body] of [
      ['/api/v1/chat/messages/turn/approvals/choice', { decision: 'allow-once', argsDigest: 'a'.repeat(64) }],
      [chat + 'messages', { content: 'yes' }],
    ] as const) {
      const response = await live.request(path, { method: 'POST', body: JSON.stringify(body),
        headers: { ...headers, 'Idempotency-Key': epoch + ':abcdefghijklmnop' } });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { reason: 'view' });
    }
    desk.output('secret');
    await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
    phone.type(epoch, 2);
    phone.stop();
    for (let i = 0; i < 2; i++) {
      const denied = await phone.received.next('err');
      assert.deepEqual([denied.code, denied.retryable, denied.resuming], ['broker-generation-unconfirmed', true, true]);
    }
    assert.deepEqual(phone.received.all('term.exit'), []);
    clock.advance(1_100);
    assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
    phone.type(epoch, 3);
    assert.equal((await phone.received.next('err')).code, 'broker-generation-unconfirmed');
    assert.equal(await ready(), 503);
  });
  await eventually(async () => await ready() === 200, 'the same boot should resume');
  assert.equal(desk.typed(), 'a');
  for (const type of ['term.stop', 'sx.permission', 'sx.input']) assert.equal(desk.all(type).length, 1, type);
  assert.equal(phone.received.all('term.out').length, 1);
});

for (const outcome of ['live link', 'redial', 'withdrawal', 'owner stop', 'cursor marker', 'gap flag'] as const) {
  test(`output during two failed heartbeats: ${outcome}`, { skip }, async t => {
    const { live, clock, phone, desk, ready, beat, epoch } = await controlledSite(t);
    const lines = ['before\n', 'during one\n', 'during two\n', 'after\n'];
    const output = () => phone.received.all('term.out').map(frame =>
      [frame.ch, frame.firstSeq, Buffer.from(String(frame.dataB64), 'base64').toString()]);
    desk.output(lines[0]);
    await phone.received.next('term.out');
    const prefix = [[2, 1, lines[0]]];
    if (outcome === 'cursor marker' || outcome === 'gap flag') desk.onResume(outcome);
    let stop: Promise<Response> | undefined;
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      const credit = desk.all('credit').filter(frame => frame.ch === 2);
      const states = phone.received.all('conn.state').length;
      desk.output(lines[1]);
      desk.output(lines[2]);
      await eventually(async () => phone.received.all('conn.state').length > states ||
        phone.received.all('term.exit').length > 0, 'no waiting state');
      assert.deepEqual(phone.received.all('term.exit'), []);
      const waiting = await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.equal(waiting.mode, 'restricted');
      assert.deepEqual(output(), prefix);
      assert.deepEqual(desk.all('credit').filter(frame => frame.ch === 2), credit);
      assert.deepEqual(desk.all('term.close'), []);
      if (outcome === 'withdrawal') {
        desk.withdraw('s1');
        const exit = await phone.received.next('term.exit');
        assert.deepEqual([exit.ch, exit.reason], [2, 'not-opted-in']);
      } else if (outcome === 'owner stop') {
        stop = live.request('/api/v1/kill', { method: 'POST' });
        await eventually(async () => phone.closed(), 'owner kill must end the browser before the lock is released');
        assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'restrictive-pending']]);
        await desk.closed;
        assert.deepEqual(desk.all('kill'), []);
      } else if (outcome === 'redial') {
        clock.advance(2_000);
        assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
      }
    });
    if (stop) {
      clock.advance(2_000);
      assert.equal((await stop).status, 200);
      assert.equal(live.controlState.snapshot().killed, true);
      assert.deepEqual(output(), prefix);
      return;
    }
    if (outcome === 'redial') await eventually(async () => await ready() === 200, 'no recovery after the cut');
    else await beat(500);
    if (outcome === 'withdrawal') {
      await desk.next('authority.renew');
      assert.equal(desk.all('term.open').length, 1);
      assert.equal(phone.received.all('term.exit').length, 1);
      assert.deepEqual(output(), prefix);
      return;
    }
    const next = outcome === 'redial'
      ? await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch) : desk;
    const request = await next.opening();
    assert.deepEqual([request.afterSeq, request.receivedSegBytes], [1, 0]);
    next.keep('s1', lines.slice(0, 3));
    next.replay(3);
    next.output(lines[3]);
    await phone.received.next('term.out', frame => frame.lastSeq === 4);
    assert.deepEqual(output(), lines.map((text, i) => [2, i + 1, text]));
    for (const type of ['term.exit', 'term.gap', 'err']) assert.deepEqual(phone.received.all(type), []);
    assert.deepEqual(phone.received.all('term.opened').map(f => f.gap), [false, false]);
  });
}

async function cut(site: Awaited<ReturnType<typeof controlledSite>>, change?: (actor: pg.Client) => Promise<void>,
  writing = false, forgetLinkFirst = false) {
  const { clock, phone, desk, ready } = site;
  await blockHeartbeat(clock, async actor => {
    if (writing) {
      clock.advance(3_900);
      desk.output('withheld');
      await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.deepEqual(phone.received.all('term.exit'), []);
    }
    clock.advance(writing ? 1_100 : 5_000);
    await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
    assert.equal((await desk.next('err')).code, 'broker-generation-unconfirmed');
    assert.equal(await ready(), 503);
    await change?.(actor);
  }, forgetLinkFirst);
}

for (const [change, refusal, latches, workerCode] of [
  ['owner stop', 'killed', ['killed'], 'handshake_busy'],
  ['owner removal with quarantine', 'killed', ['killed', 'quarantined'], 'public-key-revoked'],
  ['quarantine', 'node-quarantined', ['quarantined'], 'node-quarantined'],
  ['pinned key revocation', 'public-key-revoked', [], 'public-key-revoked'],
] as const) {
  test(`the first returning heartbeat enforces an external ${change} before any output`, { skip }, async t => {
    const site = await controlledSite(t);
    const { live, desk, phone, ready, status } = site;
    const before = live.controlState.snapshot();
    const stop = refusal === 'killed';
    const removal = change === 'owner removal with quarantine';
    const quarantine = removal || change === 'quarantine';
    const history = stop ? { reason: 'owner-kill', at: site.clock.now() } : null;
    const pinned = computeKeyFingerprint(live.config.publicKey);
    // A nonempty ban list on a stop removes all registered links, including the pinned one.
    const revoked = change === 'owner stop' ? [] : quarantine ? ['other-key'] : [pinned];
    const states = phone.received.all('conn.state').length;
    await cut(site, async actor => {
      // The other writer holds the row lock. Its commit lets the waiting
      // heartbeat proceed. No refresh, second heartbeat or permit can intervene.
      const changed = await actor.query(controlStateRestrictSql, [stop, quarantine, orderId, quarantine, revoked, new Date(), history]);
      assert.equal(Number(changed.rows[0].state_generation), before.stateGeneration + 1);
      assert.equal(live.controlState.snapshot().stateGeneration, before.stateGeneration);
    }, true);
    await eventually(async () => (await status()).brokerGenerationConfirmedAgeMs === 0, 'no returning heartbeat');
    const snap = live.controlState.snapshot();
    assert.equal(snap.bootId, before.bootId);
    assert.equal(snap.brokerGeneration, before.brokerGeneration);
    assert.equal(snap.stateGeneration, before.stateGeneration + 1);
    assert.deepEqual([snap.killed, snap.quarantined, snap.overlapObserved], [stop, quarantine, quarantine]);
    assert.deepEqual(snap.revokedNodeFingerprints, removal ? [pinned, ...revoked] : revoked);
    assert.deepEqual(snap.lastStop ?? null, history);
    assert.equal(await ready(), 503);
    const first = await phone.received.next('conn.state', frame => !frame.brokerFencePending);
    assert.equal(first.stateGeneration, String(snap.stateGeneration));
    assert.deepEqual(first.latches, latches);
    if (stop) assert.deepEqual([first.persisted, first.orderId], [true, orderId]);
    assert.ok(phone.received.all('conn.state').slice(states).every(frame => !frame.controlGrant && (!latches.length || frame.mode === 'restricted')));
    phone.observe(3);
    assert.equal((await phone.received.next('err', frame => frame.ch === 3)).code, latches.length ? refusal : 'not-available');
    assert.deepEqual(phone.received.all('term.exit').map(frame => [frame.ch, frame.reason]),
      [[2, removal ? 'public-key-revoked' : refusal]]);
    const rejected = await workstation(t, live, ['s1'], 'err');
    // The page sees the durable stop. The paired worker must keep retrying.
    assert.equal(rejected.first.code, workerCode);
    if (workerCode === 'handshake_busy') assert.deepEqual([rejected.first.retryable, rejected.first.retryAfterMs], [true, 5000]);
    else assert.equal(rejected.first.retryable, false);
    assert.deepEqual(rejected.all('ready'), []);
    assert.deepEqual(rejected.all('state.active'), []);
    assert.deepEqual(rejected.all('term.open'), []);
    assert.deepEqual(phone.received.all('term.out'), []);
    assert.equal(desk.typed(), '');
  });
}

for (const reason of ['broker-superseded', 'killed', 'public-key-revoked'] as const) {
  test(`held output closes on ${reason} before the first returning workstation record`, { skip }, async t => {
    const links = t.mock.method(RemoteBroker.prototype, 'connectTrunk');
    const { live, clock, phone, desk, status, ready } = await controlledSite(t);
    const oldLink = links.mock.calls[0].result!;
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      desk.output('withheld');
      await phone.received.next('conn.state', frame => frame.reason === 'broker-generation-unconfirmed');
      assert.deepEqual(phone.received.all('term.exit'), []);
      assert.equal((await status()).superseded, false);
      if (reason !== 'broker-superseded') {
        const keys = reason === 'public-key-revoked' ? [computeKeyFingerprint(live.config.publicKey)] : [];
        await actor.query(controlStateRestrictSql, [reason === 'killed', false, orderId, false, keys, new Date(), null]);
      }
    });
    const takeover = reason === 'broker-superseded';
    if (takeover) {
      const next = await timedSite(t);
      assert.equal(next.live.controlState.snapshot().brokerGeneration, live.controlState.snapshot().brokerGeneration + 1);
    }
    // The old socket is still live at 5 s. Return before the lease watchdog.
    clock.advance(500);
    await eventually(async () => {
      const state = await status();
      return takeover ? state.superseded : state.brokerGenerationConfirmedAgeMs === 0;
    }, 'the old heartbeat did not return');
    assert.equal((await status()).superseded, takeover);
    desk.output('after');
    // Also deliver an already decoded record even if the transport has closed.
    oldLink.receive({ t: 'term.out', ch: 2, sid: 's1', incarnation: 'inc-1',
      firstSeq: 2, lastSeq: 2, seg: 0, segLast: true, dataB64: 'YQ==' });
    if (takeover) {
      await eventually(async () => phone.closed(), 'supersession left the browser open');
      assert.deepEqual(phone.received.all('term.exit'), []);
      const retry = phone.received.all('err').at(-1);
      assert.deepEqual(retry, { v: 1, s: retry?.s, t: 'err', ch: 2, code: reason, retryable: true, resuming: true });
      assert.equal((links.mock.calls[0].this as RemoteBroker).needsReconfirmation(), false);
    } else {
      await phone.received.next('term.exit');
      assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, reason]]);
    }
    assert.deepEqual(phone.received.all('term.out'), []);
    assert.equal(desk.all('term.open').length, 1);
    assert.equal(await ready(), 503);
  });
}

test('broker-superseded reconnects the mounted terminal to its successor without a gesture with the same cookie and cursor', { skip }, async t => {
  // The database job starts in a clean package without the UI suite's compiled Svelte fixture.
  execFileSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url)), '--test-shell']);
  const { browserFixture, button } = await import('./fixtures/ui/browser.ts');
  const { mountRemote } = await import('../src/ui/catalogue/index.ts');
  await setup();
  const keys = siteKeys();
  const old = await timedSite(t, undefined, keys);
  await old.activate();
  const { tenantId, ownerUserId: userId } = old.live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const desk = await workstation(t, old.live, ['s1']);
  const page = browserFixture();
  const routes = [old.live];
  const received: BrowserFrame[][] = [];
  const sent: BrowserRecord[][] = [];
  const retries: (() => void)[] = [];
  const closed: number[] = [];
  const app = mountRemote(page.root, {
    terminal: page.terminal, autoReconnect: true, fetchImpl: async () => new Response(null, { status: 404 }),
    schedule(_ms, retry) { retries.push(retry); return () => {}; },
    connect(handlers) {
      const site = routes.shift()!;
      const socket = new WebSocket(`ws://127.0.0.1:${site.publicPort}/ws/v1`, { headers: old.live.headers() });
      const frames: BrowserFrame[] = [];
      const records: BrowserRecord[] = [];
      received.push(frames);
      sent.push(records);
      socket.on('open', handlers.open);
      socket.on('message', data => {
        const frame = JSON.parse(String(data)) as BrowserFrame;
        frames.push(frame);
        handlers.frame(frame, Buffer.byteLength(String(data)));
      });
      socket.on('close', code => { closed.push(code); handlers.close({ code }); });
      return {
        close() { socket.close(); },
        send(record) {
          records.push(record);
          socket.send(JSON.stringify({ v: 1, s: records.length, ...record }));
          return true;
        },
      };
    },
  });
  t.after(async () => { app.dispose(); await page.window.happyDOM.close(); });
  await eventually(async () => received[0].some(f => f.t === 'cat.snapshot.end'), 'missing initial catalogue');
  button(page.root, 'Work in s1').click();
  await desk.opening();
  desk.output('before');
  const screen = () => Buffer.concat(page.surfaces[0].chunks).toString();
  await eventually(async () => screen() === 'before', 'the first line was not painted');

  const next = await timedSite(t, undefined, keys);
  old.clock.advance(2_000);
  await eventually(async () => retries.length === 1, 'the old browser did not reconnect');
  assert.deepEqual(closed, [1001]);
  assert.equal((await old.status()).superseded, true);
  desk.output('old');
  assert.deepEqual(received[0].filter(f => f.t === 'term.exit' || f.t === 'term.out').map(f => f.t), ['term.out']);
  assert.deepEqual(received[0].filter(f => f.t === 'err').map(f => [f.code, f.retryable, f.resuming]),
    [['broker-superseded', true, true]]);
  routes.push(next.live);
  retries.shift()!();
  await eventually(async () => received[1].some(f => f.t === 'conn.state' && f.brokerFencePending), 'no successor hold');
  assert.deepEqual((await next.status()).latches, []);
  page.surfaces[0].callbacks.key('x');
  assert.deepEqual(sent[1].filter(r => r.ch !== 1), []);
  await next.activate();
  const back = await workstation(t, next.live, null);
  await back.next('credit', f => f.ch === 1);
  assert.deepEqual(back.all('term.open'), []);
  assert.equal(screen(), 'before');
  back.list(['s1']);
  const open = await back.opening();
  // « before » is still on screen: the page asks for what follows it, once.
  assert.deepEqual([open.sid, open.mode, open.afterSeq, open.receivedSegBytes], ['s1', 'observe', 1, 0]);
  back.keep('s1', ['before', 'after']);
  back.replay(2);
  await eventually(async () => screen() === 'beforeafter', 'the terminal did not come back');
  assert.equal(page.surfaces.length, 1);
  assert.deepEqual(received[1].filter(f => f.t === 'term.out').map(f => f.firstSeq), [2]);
  assert.deepEqual(sent[1].filter(r => r.t !== 'credit').map(r => r.t), ['resume']);
  assert.equal(back.typed(), '');
});

for (const shared of [true, false]) {
  test(`a first open during silence waits for the locked heartbeat and a ${shared ? 'matching' : 'withdrawn'} share`, { skip }, async t => {
    await setup();
    const { live, activate, clock, ready } = await timedSite(t);
    await activate();
    const { tenantId, ownerUserId: userId, nodeId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    const desk = await workstation(t, live, ['s1']);
    const { send, frames } = await observingPage(t, live);
    const credit = { t: 'credit', receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 } as const;
    send({ ...credit, ch: 1 });
    await eventually(async () => frames.some(f => f.t === 'cat.snapshot.part' && f.rows.some(r => r.sid === 's1')), 'no shared row');
    const open = { t: 'term.open', ch: 2, sid: 's1', nodeId, mode: 'control',
      afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 } as const;
    const key = { t: 'term.in', ch: 2, sid: 's1', generation: 1, incarnation: 'inc-1', epoch: 1,
      inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' } as const;
    const release = t.mock.method(RemoteBroker.prototype, 'reconfirmObservations');
    await blockHeartbeat(clock, async (actor, first) => {
      clock.advance(1_500);
      await blockedBackend(actor, first);
      clock.advance(1_500);
      assert.equal(await ready(), 503);
      send(open);
      send({ ...credit, ch: 2 });
      send(key);
      await eventually(async () => frames.some(f => f.t === 'err'), 'no hold');
      const hint = frames.find(f => f.t === 'err');
      assert.deepEqual([hint?.code, hint?.retryable, hint?.resuming], ['broker-generation-unconfirmed', true, true]);
      assert.equal(release.mock.callCount(), 0);
      clock.advance(2_000);
      await desk.next('err');
      assert.deepEqual(desk.all('term.open'), []);
      assert.deepEqual(desk.all('credit').filter(f => f.ch !== 1), []);
    });
    await eventually(async () => await ready() === 200, 'no locked renewal');
    assert.equal(release.mock.callCount(), 1);
    const next = await workstation(t, live, null);
    await next.next('credit', f => f.ch === 1);
    send(open);
    send(key);
    clock.advance(2_000);
    await next.next('authority.renew');
    assert.deepEqual(next.all('term.open'), []);
    assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
    assert.equal(frames.some(f => f.t === 'term.opened' || f.t === 'term.exit' || f.t === 'term.out'), false);
    next.list(shared ? ['s1'] : []);
    if (shared) {
      const request = await next.opening();
      assert.deepEqual([request.mode, request.afterSeq, request.receivedSegBytes], ['observe', null, 0]);
      next.output('first');
      await eventually(async () => frames.some(f => f.t === 'term.out'), 'no output');
      assert.deepEqual(frames.filter(f => f.t === 'term.opened').map(f => f.ch), [2]);
    } else {
      await eventually(async () => frames.some(f => f.t === 'term.exit'), 'no notification of withdrawal');
      assert.deepEqual(frames.filter(f => f.t === 'term.exit').map(f => f.reason), ['not-opted-in']);
      assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
    }
    assert.equal(next.all('term.open').length, Number(shared));
    assert.equal(frames.filter(f => f.t === 'term.out').length, Number(shared));
    for (const action of ['term.in', 'term.ctl']) assert.deepEqual([...desk.all(action), ...next.all(action)], []);
  });
}

test('a held open inside a valid lease waits for the locked heartbeat even when readiness is green', { skip }, async t => {
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const { live, phone, desk, clock, ready } = await controlledSite(t, pool);
  desk.refuse('host-unavailable');
  phone.observe(3);
  const waiting = await phone.received.next('err', frame => frame.ch === 3);
  assert.deepEqual([waiting.retryable, waiting.resuming], [true, true]);
  desk.refuse();
  const client = await pool.connect();
  const query = client.query.bind(client);
  const release = Promise.withResolvers<void>();
  let locked = false;
  t.mock.method(client, 'query', async (sql: string, args?: unknown[]) => {
    const answer = await query(sql, args);
    if (sql.endsWith('for share')) {
      locked = true;
      await release.promise;
    }
    return answer;
  });
  client.release();
  try {
    clock.advance(2_000);
    await eventually(async () => locked, 'the held open did not require a locked read');
    await asRole(app, actor => assert.rejects(actor.query('select * from remote.v1_control_state for update nowait'),
      { code: '55P03' }));
    assert.equal((await health(live, 'readyz')).status, 200);
    assert.equal(await ready(), 200);
    assert.equal(desk.all('term.open').length, 2);
    assert.equal(phone.received.all('term.opened').length, 1);
  } finally { release.resolve(); }
  await phone.received.next('term.opened', frame => frame.ch === 3);
  assert.equal(desk.all('term.open').length, 3);
});

test('a close write failing in the locked heartbeat leaves the next link waiting for its list', { skip }, async t => {
  const links = t.mock.method(RemoteBroker.prototype, 'connectTrunk');
  const { live, clock, phone, desk, beat, epoch } = await controlledSite(t);
  const socket = links.mock.calls[0].arguments[1];
  const write = socket.write;
  let failed = false;
  socket.write = frame => {
    if (frame.t !== 'term.close') return write(frame);
    failed = true;
    return false;
  };
  await blockHeartbeat(clock, async (actor, first) => {
    clock.advance(1_500);
    await blockedBackend(actor, first);
    clock.advance(1_500);
    desk.output('withheld');
    await phone.received.next('conn.state', f => f.reason === 'broker-generation-unconfirmed');
  });
  await beat(500);
  assert.equal(failed, true);
  const next = await workstation(t, live, null, 'state.active', undefined, undefined, undefined, epoch);
  await next.next('credit', f => f.ch === 1);
  await beat();
  await next.next('authority.renew');
  assert.deepEqual(next.all('term.open'), []);
  assert.deepEqual(next.all('credit').filter(f => f.ch !== 1), []);
  assert.deepEqual(phone.received.all('term.out'), []);
  next.list(['s1']);
  assert.equal((await next.opening()).afterSeq, null);
  assert.equal(next.all('term.open').length, 1);
});

test('the locked heartbeat closes a session expiring before its timer runs', { skip }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { live, clock, desk } = await controlledSite(t);
  const connect = RemoteBroker.prototype.connectBrowser;
  t.mock.method(RemoteBroker.prototype, 'connectBrowser', function (this: RemoteBroker, ...args: Parameters<typeof connect>) {
    args[0] = { ...args[0], expiresAt: clock.now() + 2_001 };
    return connect.apply(this, args);
  });
  const page = await observingPage(t, live);
  desk.refuse('host-unavailable');
  page.send({ t: 'term.open', ch: 2, sid: 's1', nodeId: live.config.nodeId, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  await eventually(async () => page.frames.some(f => f.t === 'err' && f.resuming), 'no held open');
  const releases = t.mock.method(RemoteBroker.prototype, 'reconfirmObservations');
  clock.advance(2_000);
  // PostgreSQL answers a millisecond later, ahead of the event loop's expiry timer.
  const now = clock.now;
  clock.now = () => now() + 1;
  await desk.next('authority.renew');
  assert.equal(releases.mock.callCount(), 1);
  assert.equal((releases.mock.calls[0].this as RemoteBroker).needsReconfirmation(), false);
  await eventually(async () => page.frames.some(f => f.t === 'term.exit'), 'no expiry at release');
  assert.deepEqual(page.frames.filter(f => f.t === 'term.exit').map(f => f.reason), ['session-expired']);
  assert.equal(page.frames.some(f => f.t === 'term.out'), false);
});

test('a pending restriction ends a held observation before PostgreSQL unlocks', { skip }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { live, phone } = await controlledSite(t);
  await asRole(app, async actor => {
    await actor.query('begin');
    await actor.query('select * from remote.v1_control_state for update');
    const pending = live.controlState.restrict('killed', { revokeAdditionalKeys: ['other-key'] });
    try {
      assert.equal(live.controlState.snapshot().persisted, false);
      t.mock.timers.tick(1_000);
      phone.observe(3);
      await phone.received.next('err', f => f.ch === 3);
      assert.deepEqual(phone.received.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'restrictive-pending']]);
      assert.deepEqual(phone.received.all('term.out'), []);
    } finally {
      await actor.query('commit');
    }
    assert.equal((await pending).persisted, true);
  });
});

test('the same browser resumes read-only and needs fresh control from the sign-in', { skip }, async t => {
  const site = await controlledSite(t);
  const { live, phone, epoch, acquire } = site;
  const owner = live.controlState.snapshot();
  assert.equal(phone.received.all('conn.state').at(-1)?.controlGrant, true);
  await cut(site);
  const resumed = await phone.received.next('conn.state', frame => frame.mode === 'full');
  assert.equal(resumed.controlGrant, false);
  assert.equal(resumed.controlFromSiteSession, true);
  assert.equal(resumed.grantExpiresAtMs, undefined);
  assert.equal(live.controlState.snapshot().bootId, owner.bootId);
  assert.equal(live.controlState.snapshot().brokerGeneration, owner.brokerGeneration);
  const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch);
  await next.opening();
  next.output('read only');
  const output = await phone.received.next('term.out');
  assert.equal(Buffer.from(String(output.dataB64), 'base64').toString(), 'read only');
  phone.type(epoch, 1);
  assert.equal((await phone.received.next('term.in.ack')).reason, 'stale-epoch');
  assert.deepEqual(next.all('term.ctl'), []);
  assert.equal(next.typed(), '');
  const fresh = await acquire(); // This same socket takes control again on the sign-in, no ceremony.
  assert.ok(fresh > epoch);
  assert.equal(next.all('term.ctl').length, 1);
  phone.type(fresh, 1);
  assert.equal((await next.next('term.in')).epoch, fresh);
  assert.equal(next.typed(), 'a');
});

test('a continuous but wrong UTC offset cannot renew until a fresh database time proof', { skip }, async t => {
  await setup();
  let offset = 60_000;
  const clock = { ...systemClock, now: () => Date.now() + offset };
  const live = await liveRuntime(t, {}, { app: url(app), writer: url(writer) }, {
    clock, brokerGeneration: undefined, controlStateStore: undefined,
    qualifiedClock: createLinuxQualifiedClock({ verifiedUtcErrorBoundMs: 100, now: clock.now }),
  });
  const ready = async () => (await health(live, 'readyz/control')).status;
  await sleep(8_500);
  assert.equal(await ready(), 503);
  assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
  offset = 0;
  await eventually(async () => await ready() === 200, 'no verified renewal');
  await workstation(t, live, []);
  assert.deepEqual((await (await health(live, 'healthz/control')).json()).latches, []);
});

for (const fault of ['a boot clock jump during retry', 'a boot clock jump before retry', 'host sleep', '20 s host sleep without a DB stall'] as const) {
  test(`${fault} holds until a locked heartbeat without a gesture`, { skip }, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    await exercise(t, false);
    if (fault === 'a boot clock jump before retry') await exercise(t, true);
  });

  async function exercise(t: TestContext, forgetLinkFirst: boolean) {
    const site = await controlledSite(t);
    const { live, status, ready, phone, desk, epoch } = site;
    desk.output('before');
    await phone.received.next('term.out');
    t.mock.timers.tick(1_000); // Establish continuity before the machine sleeps.
    const states = phone.received.all('conn.state').length;
    if (fault === '20 s host sleep without a DB stall') {
      // UTC and BOOTTIME move ahead together. No callbacks run and
      // CLOCK_MONOTONIC does not advance while the host is asleep.
      const awake = site.clock.now;
      site.clock.now = () => awake() + 20_000;
      site.suspend(20_000);
      await site.beat();
    } else {
      if (fault === 'a boot clock jump before retry') site.jump(10_000);
      await cut(site, async () => {
        if (fault === 'a boot clock jump during retry') site.jump(10_000);
        if (fault === 'host sleep') site.suspend(7_000);
      }, false, forgetLinkFirst);
    }
    await eventually(async () => (await status()).brokerGenerationConfirmedAgeMs === 0, 'no returning heartbeat');
    // The socket can run before the overdue one-second sweep.
    assert.equal(await ready(), 503);
    assert.deepEqual((await status()).latches, []);
    t.mock.timers.tick(1_000);
    assert.equal(await ready(), 503);
    assert.ok(phone.received.all('conn.state').slice(states).every(frame => frame.mode === 'restricted'));
    await eventually(async () => inspect(async client => {
      const row = (await client.query(`select recovery_required, exists(select from audit.events
        where event = 'clock-uncertain' and payload->>'reason' = 'clock') as logged from remote.v1_control_state`)).rows[0];
      assert.equal(row.recovery_required, false);
      return row.logged;
    }), 'the clock loss must be audited without a latch');
    assert.equal((await workstation(t, live, [], 'err')).first.code, 'broker-generation-unconfirmed');
    assert.deepEqual(phone.received.all('term.exit'), []);
    const errors = phone.received.all('err').length;
    phone.type(epoch, 1);
    phone.stop();
    const response = await live.request('/api/v1/chat/messages/turn/approvals/choice', {
      method: 'POST', body: JSON.stringify({ decision: 'allow-once', argsDigest: 'a'.repeat(64) }),
      headers: { 'X-Remote-View': String(phone.opened.chatViewRef), 'X-Remote-Epoch': String(epoch),
        'X-Remote-Revision': '1', 'Content-Type': 'application/json', 'Idempotency-Key': epoch + ':abcdefghijklmnop' },
    });
    assert.equal(response.status, 403);
    await eventually(async () => phone.received.all('err').length >= errors + 2, 'no refusal for input and stop');
    assert.ok(phone.received.all('err').every(f => f.code === 'broker-generation-unconfirmed' && f.retryable && f.resuming));
    assert.equal(phone.received.all('term.out').length, 1);
    await site.beat();
    assert.equal(await ready(), 200);
    const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, epoch);
    const request = await next.opening();
    assert.deepEqual([request.mode, request.afterSeq, request.receivedSegBytes], ['observe', 1, 0]);
    next.keep('s1', ['before', 'during']);
    next.replay(2);
    await phone.received.next('term.out', frame => frame.lastSeq === 2);
    assert.deepEqual(phone.received.all('term.out').map(f => [f.ch, f.firstSeq]), [[2, 1], [2, 2]]);
    assert.deepEqual(phone.received.all('term.exit'), []);
    for (const action of ['term.in', 'term.stop', 'sx.permission']) assert.deepEqual([...desk.all(action), ...next.all(action)], []);
    assert.deepEqual(next.all('term.ctl'), []);
    if (fault === 'a boot clock jump before retry' && !forgetLinkFirst) {
      const stopping = live.stop();
      site.clock.advance(5_000);
      await stopping;
    }
  }
}

for (const order of ['before the first successor heartbeat', 'after the first successor heartbeat',
  'with a delayed committed reply', 'with a discarded reply'] as const) {
  test(`the old boot fences itself when it returns ${order}`, { skip }, async t => {
    const pool = new pg.Pool({ connectionString: url(app), max: 1 });
    const old = await controlledSite(t, pool);
    const owner = old.live.controlState.snapshot();
    const states = old.phone.received.all('conn.state').length;
    const delayResponse = order.startsWith('with');
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    let held = false;
    let reply: pg.QueryResult | undefined;
    // The first attempt is blocked in PG. Intercept only the fresh socket
    // that replaces it, either before the CAS or after the real commit.
    pool.once('connect', client => {
      const query = client.query.bind(client);
      t.mock.method(client, 'query', async (sql: string, args: unknown[]) => {
        assert.equal(sql, brokerHeartbeatSql);
        if (delayResponse) reply = await query(sql, args);
        held = true;
        await release.promise;
        reply ??= await query(sql, args);
        return reply;
      }, { times: 1 });
    });
    await cut(old);
    await eventually(async () => held, 'the retry did not reach the new connection');
    if (delayResponse) assert.equal(reply?.rows[0].boot_id, owner.bootId);
    const successor = await timedSite(t);
    const next = successor.live.controlState.snapshot();
    assert.equal(next.brokerGeneration, owner.brokerGeneration + 1);
    assert.notEqual(next.bootId, owner.bootId);
    assert.equal(next.mode, 'active');
    assert.equal(await successor.ready(), 503);
    if (order === 'after the first successor heartbeat') await successor.beat();
    if (order === 'with a discarded reply') {
      old.clock.advance(1_500);
      await eventually(async () => pool.totalCount === 0, 'the late connection was not discarded');
    }
    assert.equal(await old.ready(), 503);
    release.resolve();
    if (order === 'with a discarded reply') {
      assert.equal(await old.ready(), 503);
      old.clock.advance(500);
    }
    await eventually(async () => {
      assert.equal(await old.ready(), 503, 'a stale reply reopened the old site');
      return (await old.status()).superseded;
    }, 'the old broker did not fence itself');
    assert.equal(reply?.rowCount, delayResponse ? 1 : 0);
    await old.phone.received.next('conn.state', frame => frame.reason === 'broker-superseded');
    assert.ok(old.phone.received.all('conn.state').slice(states).every(frame => frame.mode === 'restricted'));
    if (order !== 'after the first successor heartbeat') await successor.beat();
    old.clock.advance(10_000);
    assert.equal((await old.status()).superseded, true);
    assert.equal(await old.ready(), 503);
    assert.equal((await workstation(t, old.live, [], 'err')).first.code, 'broker-generation-unconfirmed');
    await assertLeaseCause('superseded');
  });
}

test('the resume read excludes a competing writer only within the original heartbeat budget', { skip }, async t => {
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const old = await controlledSite(t, pool);
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let locked = false;
  pool.once('connect', client => {
    const query = client.query.bind(client);
    t.mock.method(client, 'query', async (sql: string, args?: unknown[]) => {
      const result = await query(sql, args);
      if (sql === brokerHeartbeatSql) old.clock.advance(900);
      if (sql.endsWith('for share')) {
        assert.equal(result.rowCount, 1);
        locked = true;
        await release.promise;
      }
      return result;
    });
  });
  await cut(old);
  await eventually(async () => locked, 'no confirmation read');
  old.clock.advance(599);
  assert.equal(await old.ready(), 503);
  const compete = 'select 1 from remote.v1_control_state for update nowait';
  await asRole(app, client => assert.rejects(client.query(compete), { code: '55P03' }));
  old.clock.advance(1);
  await eventually(async () => pool.totalCount === 0, 'the 1500 ms deadline did not discard the socket');
  const successor = await timedSite(t);
  assert.equal(successor.live.controlState.snapshot().mode, 'active');
  release.resolve();
  assert.equal(await old.ready(), 503);
  old.clock.advance(500);
  await eventually(async () => (await old.status()).superseded, 'the successor must fence the old boot');
  assert.equal(await old.ready(), 503);
});

test('one silent heartbeat backend for 10 seconds preserves the original grant', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const live = await site(t, pool);
  const { tenantId, ownerUserId: userId } = live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const desk = await workstation(t, live, ['s1']);
  const key = await take(t, live);
  const pid = (await pool.query('select pg_backend_pid() as pid')).rows[0].pid;
  await inspect(async client => {
    // Block only this PID, before UPDATE takes a row lock. The discarded
    // backend can finish its statement only after this session disconnects.
    await client.query('select pg_advisory_lock($1)', [pid]);
    await client.query(`create function remote.hold_heartbeat() returns trigger language plpgsql as $$
      begin
        if pg_backend_pid() = ${pid} then perform pg_advisory_xact_lock(${pid}); end if;
        return null;
      end $$;
      create trigger hold_heartbeat before update of heartbeat_at on remote.v1_control_state
        for each statement execute function remote.hold_heartbeat()`);
    const waiting = async () => (await client.query(
      "select 1 from pg_locks where pid = $1 and locktype = 'advisory' and not granted", [pid])).rowCount === 1;
    await eventually(waiting, 'the original heartbeat must be waiting on its own backend');
    const start = Date.now();
    for (const offset of [2_000, 6_000, 10_000]) {
      await sleep(Math.max(0, start + offset - Date.now()));
      assert.ok(await waiting());
      assert.equal((await health(live, 'readyz/control')).status, 200);
      key();
      await desk.next('term.in');
    }
    assert.equal(desk.typed(), 'aaa');
    assert.notEqual((await pool.query('select pg_backend_pid() as pid')).rows[0].pid, pid);
  });
  assert.deepEqual((await (await health(live, 'healthz/control')).json()).latches, []);
});

test('a discarded heartbeat result cannot merge its PostgreSQL row after the retry', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app), max: 1 });
  const release = Promise.withResolvers<void>();
  const merged: unknown[] = [];
  const discarded: pg.Client[] = [];
  pool.on('remove', client => discarded.push(client));
  const generation = createBrokerGeneration({ pool, hooks: {
    onHeartbeatRow: row => merged.push(row.heartbeat_at),
    onGenerationLost: () => assert.fail('unexpected loss'),
    onSuperseded: () => assert.fail('unexpected takeover'),
  } });
  t.after(async () => { release.resolve(); await generation.close(); });
  assert.equal((await generation.claim()).kind, 'claimed');
  const first = await pool.connect();
  const query = first.query.bind(first);
  // Hold delivery after the real CAS committed, even across release(true).
  const held = t.mock.method(first, 'query', async (sql: string, values: unknown[],
    callback?: (error: null, result: pg.QueryResult) => void) => {
    const reply = await query(sql, values);
    assert.equal(sql, brokerHeartbeatSql);
    await release.promise;
    callback?.(null, reply);
    return reply;
  }, { times: 1 });
  first.release();
  generation.start();
  await eventually(async () => held.mock.callCount() === 1, 'the heartbeat was not sent');
  await sleep(1_750);
  assert.ok(discarded.includes(first));
  assert.equal(merged.length, 2, 'the claim and immediate retry must both have committed');
  const deadline = generation.state().authorityExpiresAtMs;
  release.resolve();
  const old = await held.mock.calls[0].result;
  await sleep(20);
  assert.ok(!merged.includes(old.rows[0].heartbeat_at));
  assert.equal(generation.state().authorityExpiresAtMs, deadline);
});

async function assertLeaseCause(reason: string) {
  const receipts = await inspect(client => client.query(`select event, payload->>'reason' as cause from audit.events
    where event in ('broker-authority-expired', 'broker-generation-unconfirmed', 'broker-superseded', 'audit-probe')`));
  assert.ok(receipts.rows.some(row => row.cause === reason), JSON.stringify(receipts.rows));
}

test('a server refused new PostgreSQL connections can resume only its own boot', { skip }, async t => {
  await setup();
  const live = await site(t, new pg.Pool({ connectionString: url(app), max: 1, maxUses: 1 }));
  const desk = await workstation(t, live, []);
  await admin(client => client.query(`alter role ${app} nologin`));
  try {
    await assert.rejects(connect(url(app)), { code: '28000' });
    await sleep(8_000);
    assert.equal((await health(live, 'readyz/control')).status, 503);
    assert.equal((await health(live, 'livez')).status, 200);
    assert.equal((await desk.next('err')).retryable, true);
  } finally { await admin(client => client.query(`alter role ${app} login`)); }
  await eventually(async () => (await health(live, 'readyz/control')).ok, 'the same boot should resume');
  await assertLeaseCause('no-answer');
  await workstation(t, live, []);
});

test('a server taking the lease under the lock permanently fences the old server and resumes alone', { skip }, async t => {
  await setup();
  const old = await site(t);
  await workstation(t, old, []);
  const lock = await connect(url(app));
  t.after(() => lock.end());
  await lock.query('begin');
  await lock.query('lock table remote.v1_control_state in access exclusive mode');
  await sleep(8_000);
  // The contender performs its real claim while the old heartbeat is blocked.
  const successor = await site(t, {
    query: (async (sql: string, args: unknown[]) => {
      const result = await lock.query(sql, args);
      if (sql === brokerClaimSql) await lock.query('commit');
      return result;
    }) as BrokerGenerationPool['query'],
  });
  const status = async () => (await health(old, 'healthz/control')).json();
  assert.equal((await status()).superseded, true);
  await assertLeaseCause('superseded');
  assert.equal((await health(successor, 'readyz/control')).status, 200);
  assert.equal((await health(successor, 'readyz')).status, 200);
  assert.deepEqual((await (await health(successor, 'healthz/control')).json()).latches, []);
  assert.equal((await health(old, 'readyz/control')).status, 503);
  assert.equal((await status()).superseded, true);
  assert.equal((await workstation(t, old, [], 'err')).first.code, 'broker-generation-unconfirmed');
});

test('two successive rollouts each verify the original pairing without a latch', { skip }, async t => {
  await setup();
  const keys = siteKeys();
  let previous: Awaited<ReturnType<typeof timedSite>> | undefined;
  for (let generation = 1; generation <= 3; generation++) {
    const next = await timedSite(t, undefined, keys);
    const { live, status, activate } = next;
    if (previous) {
      previous.clock.advance(8_000);
      await eventually(async () => (await previous!.status()).superseded, 'previous owner still serving');
      await previous.live.stop();
    }
    assert.deepEqual((await status()).latches, []);
    assert.equal((await status()).brokerGeneration, String(generation));
    await activate();
    await workstation(t, live, []);
    previous = next;
  }
});

test('an owner stop during an audit outage needs a durable probe then a passkey', { skip }, async t => {
  await setup();
  const live = await site(t);
  await inspect(client => client.query(`revoke insert on audit.events from ${writer}`));
  try {
    assert.equal((await live.request('/api/v1/kill', { method: 'POST' })).status, 200);
    await eventually(async () => !(await (await health(live, 'healthz/control')).json()).audit, 'the audit gate must close');
  } finally { await inspect(client => client.query(`grant insert on audit.events to ${writer}`)); }
  await eventually(async () => inspect(async client =>
    (await client.query("select 1 from audit.events where event = 'audit-probe'")).rowCount! > 1),
  'the writer must recover without a startup probe or an acquire');
  assert.equal((await health(live, 'readyz/control')).status, 503);
  const state = await recover(t, live, 'reactivate');
  assert.equal(state.lastStop.reason, 'owner-kill');
  assert.ok(Number.isSafeInteger(state.lastStop.at));
  const stored = await inspect(client => client.query('select last_stop from remote.v1_control_state'));
  assert.deepEqual(stored.rows[0].last_stop, state.lastStop, 'the successful permit did not change the time of the stop');
  await inspect(async client => {
    await client.query(`revoke update on remote.v1_control_state from ${app}`);
    try { await live.stop(); }
    finally { await client.query(`grant update on remote.v1_control_state to ${app}`); }
    assert.equal((await client.query('select run_state from remote.v1_control_state')).rows[0].run_state, 'running');
    const receipts = await client.query("select payload from audit.events where event = 'clean-stop'");
    assert.equal(receipts.rowCount, 1);
    assert.equal(receipts.rows[0].payload.reason, 'marker-unconfirmed');
    assert.equal(receipts.rows[0].payload.outcome, 'uncertain');
  });
});

test('a silent enrollment read during entry permits a retry, a missing enrollment refuses it', { skip }, async t => {
  await setup();
  const live = await site(t);
  await silence(5, async () => {
    const { first } = await workstation(t, live, [], 'err');
    assert.equal(first.code, 'broker-generation-unconfirmed');
    assert.equal(first.retryable, true);
  }, true);
  const desk = await workstation(t, live, []);
  await inspect(client => client.query('delete from remote.cme_enrolments'));
  const revoked = await desk.next('err');
  assert.equal(revoked.code, 'public-key-revoked');
  assert.equal(revoked.retryable, false);
});

test('30 seconds of idle PostgreSQL silence: the first list resumes one tab and ends only the withdrawn share', { skip }, async t => {
  await setup();
  const live = await site(t);
  const { tenantId, ownerUserId: userId } = live.config;
  await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
  const shared = ['s1', 's2'];
  const desk = await workstation(t, live, shared);
  const removed = await tab(t, live, 's2');
  removed.credit();
  await desk.opening();
  const kept = await tab(t, live, 's1');
  kept.credit();
  await desk.opening();
  desk.output('before');
  await kept.received.next('term.out');
  await silence(30, async client => {
    desk.recheck();
    await eventually(async () => {
      await client.query('select pg_stat_clear_snapshot()');
      return !!(await client.query(`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and query like '%cm_workspaces%'`)).rowCount;
    }, 'no workspace check blocked on PostgreSQL');
    await eventually(async () => (await health(live, 'readyz/control')).status === 503, 'authority was not fenced');
    await desk.next('err', frame => frame.code === 'broker-generation-unconfirmed');
    shared.pop(); // The disconnected workstation records an opt-out during the cut.
  });
  for (const page of [kept, removed]) {
    assert.deepEqual(page.received.all('term.exit'), []);
    assert.ok(page.received.all('conn.state').some(frame => frame.reason === 'broker-generation-unconfirmed'));
    assert.ok(page.received.all('err').some(frame => frame.ch === 2 && frame.retryable && frame.resuming));
  }
  await eventually(async () => (await health(live, 'readyz/control')).status === 200, 'no recovery after silence');
  const next = await workstation(t, live, null);
  await next.next('credit', frame => frame.ch === 1);
  await next.next('authority.renew');
  assert.deepEqual(next.all('term.open'), []);
  assert.deepEqual(next.all('credit').filter(frame => frame.ch !== 1), []);
  next.list(shared);
  const exit = await removed.received.next('term.exit');
  assert.deepEqual([exit.ch, exit.reason], [2, 'not-opted-in']);
  const request = await next.opening();
  assert.deepEqual([request.sid, request.afterSeq, request.receivedSegBytes], ['s1', 1, 0]);
  next.keep('s1', ['before', 'after']);
  next.replay(2);
  await kept.received.next('term.out', frame => frame.lastSeq === 2);
  assert.deepEqual(kept.received.all('term.exit'), []);
  assert.deepEqual(kept.received.all('term.out').map(frame => [frame.ch, frame.firstSeq]), [[2, 1], [2, 2]]);
  assert.deepEqual(next.all('term.open').map(frame => frame.sid), ['s1']);
  assert.deepEqual(removed.received.all('term.out'), []);
});

for (const seconds of [3, 5, 10]) {
  test(`a controlled workstation survives ${seconds} seconds of PostgreSQL silence without replaying input`, { skip }, async t => {
    await setup();
    const live = await site(t);
    const { tenantId, ownerUserId: userId } = live.config;
    await asMigration(client => seedWorkspace(client, { tenantId, userId, workspaceId: 'ws-live', name: 'Live' }));
    const desk = await workstation(t, live, ['s1']);
    const key = await take(t, live);
    await silence(seconds, async client => {
      const start = Date.now();
      await sleep(2_000);
      key();
      await sleep(700);
      const waiting = await client.query(`select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      assert.ok(waiting.rows[0].n > 0);
      assert.equal(desk.typed(), '');
      if (seconds === 10) {
        for (const offset of [6_000, 9_000]) {
          await sleep(Math.max(0, start + offset - Date.now()));
          key();
        }
        assert.equal((await health(live, 'readyz/control')).status, 503);
        assert.equal((await health(live, 'livez')).status, 200);
        assert.equal((await client.query("select 1 from audit.events where event = 'audit-probe'")).rowCount, 1);
      }
    });
    await eventually(async () => {
      const status = await (await health(live, 'healthz/control')).json();
      assert.deepEqual(status.latches, []);
      return status.audit && status.brokerGenerationConfirmedAgeMs < 2_000;
    }, 'the same boot did not regain authority and a working audit writer');
    if (seconds === 3) {
      // The original lease and the key's authorization can still be valid.
      await desk.next('term.in');
      assert.equal(desk.typed(), 'a');
      assert.equal((await health(live, 'readyz/control')).status, 200);
      return;
    }
    assert.equal(desk.typed(), '');
    if (seconds === 10) {
      const probes = await inspect(client => client.query("select 1 from audit.events where event = 'audit-probe'"));
      assert.ok(probes.rowCount! > 1, 'a fresh durable probe must precede the new passkey grant');
      await assertLeaseCause('timeout');
    }
    // Reconnect the same terminal. Its next grant must advance past the
    // lost epoch, which the broker quite deliberately refuses to reuse.
    const next = await workstation(t, live, ['s1'], 'state.active', undefined, undefined, undefined, 1);
    const freshKey = await take(t, live);
    assert.equal(next.typed(), '', 'no input from the old grant reaches the new lease');
    freshKey();
    await next.next('term.in');
    assert.equal(next.typed(), 'a');
    assert.equal((await health(live, 'readyz/control')).status, 200);
  });
}

const stopOrder = (live: LiveRuntime, id = orderId) =>
  live.request('/api/v1/kill', { method: 'POST', headers: { 'Idempotency-Key': id } });

test('first link during blocked passkey reload survives the next heartbeat', { skip }, async t => {
  await setup();
  const pool = new pg.Pool({ connectionString: url(app) });
  t.after(() => pool.end());
  let blocked = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let committed = false;
  const store = new PgControlStateStore({ pool: { query: (async (sql: string, args: unknown[]) => {
    const result = await pool.query(sql, args);
    if (sql === controlStatePermitSql('killed')) committed = true;
    else if (committed && sql === controlStateSelectSql) {
      committed = false;
      blocked.resolve();
      await release.promise;
    }
    return result;
  }) as typeof pool.query } });
  const { live, activate, beat } = await timedSite(t, undefined, undefined, undefined, store);
  await activate();
  assert.equal((await stopOrder(live)).status, 200);
  const expected = String(store.snapshot().stateGeneration + 1);
  const recovery = recover(t, live, 'reactivate', beat);
  try {
    await Promise.race([blocked.promise, recovery.then(() => assert.fail('reload not intercepted'))]);
    const desk = await workstation(t, live, []);
    const ready = desk.all('ready')[0];
    assert.equal(ready.stateGeneration, expected);
    await beat();
    const renew = await desk.next('authority.renew');
    for (const key of ['trunkId', 'bootId', 'brokerGeneration', 'stateGeneration']) assert.equal(renew[key], ready[key]);
    assert.equal(desk.all('authority.renew').length, 1);
    assert.deepEqual(desk.all('err'), []);
  } finally {
    release.resolve();
    await recovery;
  }

  // A later stop must still close a link admitted inside another reload.
  await store.restrict('killed');
  const snap = store.snapshot();
  blocked = Promise.withResolvers<void>();
  release = Promise.withResolvers<void>();
  const permit = store.permit('reactivate', snap.stateGeneration, 'other',
    { brokerGeneration: snap.brokerGeneration, bootId: snap.bootId! });
  await blocked.promise;
  try {
    const next = await workstation(t, live, []);
    await pool.query(controlStateRestrictSql, [true, false, 'second-stop', false, [], new Date(), null]);
    await store.refresh();
    await next.closed;
  } finally {
    release.resolve();
    await permit;
  }
  assert.equal(store.snapshot().stateGeneration, snap.stateGeneration + 2);
  assert.equal(store.snapshot().killed, true);
});
