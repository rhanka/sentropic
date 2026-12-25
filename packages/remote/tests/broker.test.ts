import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockJumpLoss } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import {
  address, attachment, b64, controlled, forwarded, origin, output, scenario, terminal, typed,
} from './fixtures/broker/scenario.ts';

const timeout = 2_000;

test('should guard upgrades, multiplex catalogue and terminals, and bind one controller with multiple observers', { timeout }, async (t) => {
  const s = scenario(t);
  assert.deepEqual(s.mounted, ['/auth', '/ws/v1', '/trunk/v1']);
  for (const options of [
    { origin: origin + '.evil' }, { origin: 'null' }, { cookie: 'remote=valid' },
    { cookie: '__Host-remote=valid; __Host-remote=other' },
  ]) assert.equal((await s.dial(options)).accepted, undefined);
  assert.equal(s.loginChecks(), 0);
  assert.equal((await s.dial({ cookie: '__Host-remote=invalid' })).accepted, undefined);

  const { browser, node, ch } = await controlled(s);
  browser.credit(1);
  assert.deepEqual(browser.socket.all('cat.snapshot.part').map((record) => record.catSeq), [1]);
  assert.equal(browser.socket.last('cat.snapshot.end').catSeq, 2);
  // §2.4 step 0: `conn.state` travels first at connect, then the catalogue
  // slice and the granted control state.
  assert.deepEqual(browser.socket.frames.map((record) => record.s), [1, 2, 3, 4, 5]);
  const observers = [await s.browser(), await s.browser(), browser];
  const observerMappings: number[] = [];
  for (const [index, peer] of observers.entries()) {
    const browserCh = index === 2 ? 3 : 2;
    peer.open(browserCh);
    const trunkCh = node.socket.last('term.open').ch;
    observerMappings.push(trunkCh);
    assert.notEqual(trunkCh, ch);
    node.opened(trunkCh, 7);
    peer.credit(browserCh);
    peer.acquire(browserCh);
    assert.equal(peer.socket.last('term.ctl.state').state, 'refused-held');
    node.receive({
      t: 'term.out', ch: trunkCh, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq: 1, lastSeq: 2, seg: 0, segLast: true, dataB64: b64(output),
    });
    assert.equal(peer.socket.last('term.out').ch, browserCh);
  }
  observers[0].type(7, 1);
  assert.equal(observers[0].socket.last('term.in.ack').reason, 'stale-epoch');
  assert.equal(node.socket.all('term.in').length, 0);
  observers[0].socket.rejectOutput = true;
  node.receive({
    t: 'term.out', ch: observerMappings[0], sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 3, lastSeq: 3, seg: 0, segLast: true, dataB64: b64(output),
  });
  assert.equal(observers[0].socket.closed, 'disconnected');
  assert.equal(node.socket.closed, undefined);
  browser.type(7, 1);
  assert.equal(node.socket.last('term.in').dataB64, b64(typed));
  for (let seq = 2; seq <= 5; seq++) browser.type(7, seq, 0, 'x'.repeat(4096));
  assert.equal(node.socket.last('term.in').inSeq, 4);
  assert.equal(browser.socket.last('term.in.ack').reason, 'log-full');
});

test('should reopen mid-segment at the last delivered per-browser cursor and sync after opened', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.type(7, 1);
  node.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  browser.type(7, 2, 1);
  node.receive({ t: 'term.in.ack', ch, inSeq: 2, result: 'uncertain' });
  browser.credit();
  const codemark = Buffer.from('é');
  const seg0 = Buffer.concat([Buffer.alloc(16_383, 65), codemark.subarray(0, 1)]);
  const seg1 = codemark.subarray(1);
  const send = (target: typeof node, channel: number, firstSeq: number, lastSeq: number, seg: number, segLast: boolean,
    bytes = Buffer.from(output)) => {
    target.receive({
      t: 'term.out', ch: channel, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq, lastSeq, seg, segLast, dataB64: bytes.toString('base64'),
    });
  };
  send(node, ch, 1, 2, 0, true);
  send(node, ch, 3, 3, 0, false, seg0);
  node.drop();
  send(node, ch, 3, 3, 1, true, seg1);
  assert.equal(browser.socket.all('term.out').length, 2);
  const replacement = s.node();
  const reopen = replacement.socket.last('term.open');
  assert.equal(reopen.afterSeq, 2);
  assert.equal(reopen.receivedSegBytes, 16_384);
  assert.equal(replacement.socket.all('term.in.sync').length, 0);
  replacement.opened(reopen.ch, 7);
  assert.equal(replacement.socket.last('term.in.sync').lastAckedInSeq, 1);
  browser.type(7, 3, 1);
  assert.equal(replacement.socket.all('term.in').length, 0);
  replacement.receive({ t: 'term.in.ack', ch: reopen.ch, inSeq: 2, result: 'uncertain' });
  replacement.receive({
    t: 'term.in.synced', ch: reopen.ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 2, evicted: false,
  });
  browser.type(7, 2, 1);
  assert.equal(replacement.socket.all('term.in').length, 0);
  browser.type(7, 3, 2);
  assert.equal(replacement.socket.last('term.in').inSeq, 3);
  send(replacement, reopen.ch, 3, 3, 0, false, seg0);
  send(replacement, reopen.ch, 3, 3, 1, true, seg1);
  assert.deepEqual(browser.socket.all('term.out').map(f => [f.firstSeq, f.seg]), [[1, 0], [3, 0], [3, 1]]);
  assert.equal(browser.socket.last('term.out').segLast, true);
  replacement.drop();
  const next = s.node().socket.last('term.open');
  assert.equal(next.afterSeq, 3);
  assert.equal(next.receivedSegBytes, 0);
});

test('should close a channel when the terminal incarnation changes and require a fresh open', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node: former } = await controlled(s);
  former.drop();
  const node = s.node();
  const incarnation = 'host-2';
  function opened(ch: number) {
    node.receive({
      t: 'term.opened', ch, ...terminal, incarnation, status: 'running', latestSeq: 0,
      gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    });
  }

  const retired = node.socket.last('term.open').ch;
  opened(retired);
  assert.equal(browser.socket.last('term.exit').ch, 2);
  assert.equal(node.socket.last('term.close').ch, retired);
  assert.equal(node.socket.all('term.open').length, 1);
  assert.equal(node.socket.all('term.in.sync').length, 0);

  // MAJOR-1: the rebooted incarnation is a different terminal until the
  // workstation publishes it — the broker captures the fresh catalogue
  // identity at open time and the workstation must match it exactly.
  node.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'snapshot-2', part: 0, rows: [{
      sid: terminal.sid, operable: true, workStatus: 'working',
      generation: terminal.generation, incarnation,
    }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'snapshot-2', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);

  browser.open();
  const fresh = node.socket.last('term.open');
  assert.notEqual(fresh.ch, retired);
  assert.equal(fresh.afterSeq, null);
  // MAJOR-1: the fresh forward carries the captured catalogue identity.
  const freshIdentity = fresh as unknown as Record<string, unknown>;
  assert.equal(freshIdentity.generation, terminal.generation);
  assert.equal(freshIdentity.incarnation, incarnation);
  opened(fresh.ch);
  assert.equal(browser.socket.last('term.opened').incarnation, incarnation);
  assert.deepEqual(browser.socket.all('err'), []);
});

test('should replace the offline catalogue slice and allow opens after re-enrolment', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node: former } = await controlled(s);
  browser.credit(1);
  former.drop();
  assert.equal(browser.socket.last('cat.snapshot.end').totalRows, 0);

  const node = s.node({ scope: { ...attachment, enrolmentRef: 're-enrolled' } });
  node.catalogue();
  assert.equal(browser.socket.last('cat.snapshot.end').totalRows, 1);
  browser.credit(1);
  assert.deepEqual(browser.socket.all('cat.snapshot.end').map(({ nodeId, totalRows }) => [nodeId, totalRows]), [
    [attachment.nodeId, 1], [attachment.nodeId, 0], [attachment.nodeId, 1],
  ]);

  assert.equal(browser.socket.last('term.exit').ch, 2);
  browser.open();
  assert.equal(node.socket.last('term.open').sid, terminal.sid);
  node.opened();
  assert.equal(browser.socket.all('term.opened').length, 2);
  assert.deepEqual(browser.socket.all('err'), []);
});

test('should keep control for the original browser during 30 seconds of grace and release at expiry', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  const stranger = await s.browser();
  stranger.open();
  node.opened(node.socket.last('term.open').ch, 7);
  stranger.acquire();
  assert.equal(stranger.socket.last('term.ctl.state').state, 'refused-held');
  browser.drop();

  s.clock.advance(29_999);
  const restored = await s.browser(browser.id);
  restored.type(7, 1);
  assert.equal(restored.socket.last('term.in.ack').reason, 'not-controller');
  assert.equal(node.socket.all('term.in').length, 0);
  restored.resume(7);
  const replacementCh = node.socket.last('term.open').ch;
  node.opened(replacementCh, 7);
  assert.equal(node.socket.last('term.in.sync').epoch, 7);
  node.receive({
    t: 'term.in.synced', ch: replacementCh, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false,
  });
  assert.notEqual(replacementCh, ch);
  restored.type(7, 1);
  assert.equal(node.socket.last('term.in').inSeq, 1);
  restored.drop();
  s.clock.advance(29_999);
  assert.equal(node.socket.all('term.ctl').filter((record) => record.action === 'release').length, 0);
  s.clock.advance(1);
  assert.equal(node.socket.last('term.ctl').action, 'release');
  assert.equal(node.socket.last('term.ctl').ch, ch);
  assert.deepEqual(node.socket.all('term.close').map((record) => record.ch), [ch, replacementCh]);
  const late = await s.browser();
  late.resume(7);
  node.opened(node.socket.last('term.open').ch);
  assert.equal(late.socket.last('term.ctl.state').state, 'lost-link');
  late.type(7, 2);
  assert.equal(late.socket.last('term.in.ack').reason, 'stale-epoch');
});

test('should idle-release after 15 minutes without input even while output or observer traffic continues', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  s.clock.advance(899_999);
  browser.credit();
  assert.equal(node.socket.last('term.ctl').action, 'acquire');
  s.clock.advance(1);
  assert.equal(browser.socket.last('term.ctl.state').state, 'idle-released');
  assert.equal(node.socket.last('term.ctl').action, 'release');
  browser.type(7, 1);
  assert.equal(node.socket.all('term.in').length, 0);
});

test('should fence a taken-back epoch and preserve observe while replaying uncertain outcomes', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.type(7, 1);
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'taken-back', epoch: 7 });
  browser.drop();
  const restored = await s.browser(browser.id);
  restored.resume(7);
  const next = node.socket.last('term.open').ch;
  node.opened(next);
  assert.equal(restored.socket.last('term.ctl.state').state, 'taken-back');
  assert.equal(node.socket.last('term.in.sync').epoch, 7);
  node.receive({ t: 'term.in.ack', ch: next, inSeq: 1, result: 'uncertain' });
  node.receive({ t: 'term.in.synced', ch: next, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 1, evicted: false });
  assert.equal(restored.socket.last('term.in.ack').result, 'uncertain');
  assert.equal(restored.socket.last('term.in.synced').syncedThroughInSeq, 1);
  restored.type(7, 1);
  assert.equal(node.socket.all('term.in').length, 1);
});

test('should refuse step-up-required while preserving observe and keeping telemetry free of payloads and network metadata', { timeout }, async (t) => {
  const s = scenario(t);
  const guard = { stepUp: true };
  const node = s.node(guard);
  const browser = await s.browser();
  node.catalogue();
  browser.open();
  const ch = node.socket.last('term.open').ch;
  node.opened();
  browser.acquire();
  assert.equal(browser.socket.last('term.ctl.state').state, 'refused-step-up-required');
  assert.equal(node.socket.all('term.ctl').length, 0);
  browser.credit();
  node.receive({
    t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: b64(output),
  });
  assert.equal(browser.socket.last('term.out').dataB64, b64(output));
  guard.stepUp = false;
  browser.acquire();
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 7 });
  browser.type(7, 1);
  assert.equal(node.socket.last('term.in').dataB64, b64(typed));
  await s.observers.flush();
  for (const sink of [s.logs, s.metrics, s.audit]) {
    assert.ok(sink.length);
    const serialized = JSON.stringify(sink);
    // The network-metadata needles are quoted so a random base64url
    // connection/challenge identifier cannot collide by substring (`asn`
    // and `ZZ` are short enough to appear inside those ids).
    for (const needle of [output, typed, b64(output), b64(typed), address, forwarded, '"asn"', '"country"', '"AS64500"', '"ZZ"']) {
      assert.equal(serialized.includes(needle), false, needle);
    }
  }
});

test('should reopen observe-only after restart even when the host still reports the old controller epoch', { timeout }, async (t) => {
  const first = scenario(t);
  const { browser, node: former } = await controlled(first);
  browser.type(7, 1);
  former.drop();
  browser.drop();
  const restarted = scenario(t);
  const node = restarted.node();
  const next = await restarted.browser(browser.id);
  node.catalogue();
  next.resume(7, 0, 11);
  const open = node.socket.last('term.open');
  assert.equal(open.mode, 'observe');
  assert.equal(open.afterSeq, 11);
  node.opened(open.ch, 7);
  assert.equal(next.socket.last('term.opened').holderKind, 'remote');
  assert.equal(node.socket.last('term.in.sync').epoch, 7);
  node.receive({ t: 'term.in.ack', ch: open.ch, inSeq: 1, result: 'uncertain' });
  node.receive({ t: 'term.in.synced', ch: open.ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 1, evicted: false });
  next.type(7, 2);
  assert.equal(next.socket.last('term.in.ack').reason, 'stale-epoch');
  assert.equal(node.socket.all('term.in').length, 0);
  next.acquire();
  node.receive({ t: 'term.ctl.state', ch: open.ch, ...terminal, state: 'granted', epoch: 9 });
  next.type(9, 1);
  assert.equal(node.socket.last('term.in').epoch, 9);
});

test('should stop admission and input, release leases, and close both hops by the drain deadline', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  node.socket.blockFlush = true;
  const drained = s.service.drain();
  assert.equal(s.service.isAccepting(), false);
  assert.equal(s.service.drain(), drained);
  assert.equal((await s.dial()).accepted, undefined);
  const incoming = s.dialTrunk();
  assert.equal(incoming.link, undefined);
  assert.equal(incoming.socket.closed, 'draining');
  browser.type(7, 1);
  assert.equal(node.socket.all('term.in').length, 0);
  assert.equal(node.socket.last('term.ctl').action, 'release');
  assert.equal(node.socket.closed, undefined);
  s.clock.advance(5_000);
  await drained;
  assert.equal(node.socket.closed, 'draining');
  assert.equal(browser.socket.closed, 'draining');
});

test('r4 §2.4 step 0 conn.state wire shape and §4.3.4 shareRevision on every forwarded session op', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const publish = (snapId: string, catSeq: number, shareRevision: string) => {
    node.receive({
      v: 1, ch: 1, s: catSeq, catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
      snapId, part: 0, rows: [{
        sid: terminal.sid, operable: true, workStatus: 'working',
        generation: terminal.generation, incarnation: terminal.incarnation, shareRevision,
      }],
    }, 300);
    node.receive({
      v: 1, ch: 1, s: catSeq + 1, catSeq: catSeq + 1, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
      snapId, partCount: 1, totalRows: 1, truncatedRows: 0,
    }, 180);
  };
  const browser = await s.browser();
  publish('s1', 1, 'rev-1');

  // §2.4 step 0: conn.state travels first at connect with the complete r4 shape.
  const connState = browser.socket.frames[0];
  assert.equal(connState.t, 'conn.state');
  assert.equal(connState.mode, 'full');
  assert.equal(connState.control, 'active');
  assert.deepEqual(connState.latches, []);
  assert.equal(connState.controlGrant, false);
  assert.equal(connState.persisted, true);
  assert.ok(connState.stateGeneration === null || typeof connState.stateGeneration === 'string',
    'stateGeneration is a decimal string or null, never a JSON number');
  assert.equal(connState.brokerFencePending, false);
  assert.equal(connState.recoveryAvailable, false);

  browser.open();
  const ch = node.socket.last('term.open').ch;
  node.opened(ch);
  browser.acquire();
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 7 });
  assert.equal(browser.socket.last('term.ctl.state').state, 'granted');
  assert.equal(node.socket.last('term.ctl').shareRevision, 'rev-1',
    'the forwarded acquire carries the captured current share revision');
  browser.type(7, 1);
  assert.equal(node.socket.last('term.in').shareRevision, 'rev-1',
    'the forwarded input carries the captured current share revision');

  // Off/on of the same incarnation publishes a FRESH share revision (never reused).
  publish('s2', 3, 'rev-2');
  // The old channel identity (rev-1) is stale now: mutation is refused `excluded`, zero bytes forwarded.
  browser.type(7, 2);
  assert.equal(browser.socket.last('term.in.ack').reason, 'excluded');
  assert.equal(node.socket.all('term.in').length, 1, 'no frame with the stale share revision reaches the trunk');

  // A fresh open re-captures the current revision and forwards again.
  browser.open(3);
  const ch2 = node.socket.last('term.open').ch;
  node.opened(ch2);
  browser.acquire(3);
  node.receive({ t: 'term.ctl.state', ch: ch2, ...terminal, state: 'granted', epoch: 8 });
  assert.equal(browser.socket.last('term.ctl.state').state, 'granted');
  assert.equal(node.socket.last('term.ctl').shareRevision, 'rev-2');
  browser.send({
    t: 'term.in', ch: 3, ...terminal, epoch: 8, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: b64(typed),
  });
  assert.equal(node.socket.last('term.in').shareRevision, 'rev-2');
  assert.equal(node.socket.all('term.in').length, 2);
});

// Rows 10-11 (R2 B1, amendment 4): h2a mints the terminal generation as an opaque
// string (`randomUUID()`), so the broker carries it verbatim on every terminal
// record. A legacy browser page that still addresses the terminal with its decimal
// is normalized at ingress; a single-digit round trip must never reach the trunk.
test('should carry the workstation opaque string generation verbatim on every terminal record', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const generation = '7a1f4d2e-4b2c-4c66-9e0f-3d5a6b7c8d90';
  const incarnation = 'host-uuid';
  const sid = 'uuid-1';
  const browser = await s.browser();
  browser.credit(1);
  node.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'uuid', part: 0, rows: [{ sid, operable: true, workStatus: 'working', generation, incarnation }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'uuid', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  browser.open(2, { sid, generation, incarnation });
  const open = node.socket.last('term.open') as unknown as Record<string, unknown>;
  assert.equal(open.sid, sid);
  assert.equal(open.generation, generation, 'the captured catalogue generation is forwarded verbatim');
  node.receive({
    t: 'term.opened', ch: open.ch as number, sid, generation, incarnation, status: 'running',
    latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  assert.equal(browser.socket.last('term.opened').generation, generation);
  browser.send({ t: 'term.ctl', ch: 2, sid, generation, incarnation, action: 'acquire' });
  assert.equal(node.socket.last('term.ctl').generation, generation);
  node.receive({ t: 'term.ctl.state', ch: open.ch as number, sid, generation, incarnation, state: 'granted', epoch: 7 });
  // A resume re-captures the same opaque identity from the catalogue row.
  browser.drop();
  const restored = await s.browser(browser.id);
  restored.resume(7, 0, null, 0, { sid, generation, incarnation });
  assert.equal(node.socket.last('term.open').generation, generation);
});

test('should normalize a legacy decimal browser generation instead of forwarding it', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const generation = '42';
  const incarnation = 'host-legacy';
  const sid = 'legacy-1';
  const browser = await s.browser();
  browser.credit(1);
  node.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'legacy', part: 0, rows: [{ sid, operable: true, workStatus: 'idle', generation, incarnation }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'legacy', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  browser.send({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const ch = node.socket.last('term.open').ch;
  node.receive({
    t: 'term.opened', ch, sid, generation, incarnation, status: 'idle',
    latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  // A page that still sends the old JSON number is answered on the same channel.
  browser.send({ t: 'term.ctl', ch: 2, sid, generation: 42, incarnation, action: 'acquire' });
  assert.equal(node.socket.last('term.ctl').generation, '42', 'the trunk never receives the number');
  assert.deepEqual(browser.socket.all('err'), []);
});

// Amendment 4, both ends: the channel's identity is the canonical string. The
// browser may hold a pre-cutover decimal, so it is normalized; the workstation
// mints the generation, but the broker still normalizes what it stamps rather
// than publishing a second identity for the channel. Only a value that cannot be
// a generation at all is refused: the broker answers `stale-incarnation`, frees
// the channel, keeps the trunk, and never relays that value to the page.
test('should refuse a workstation generation that cannot be a canonical string', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const sid = 'legacy-host';
  const browser = await s.browser();
  browser.credit(1);
  node.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'legacy', part: 0, rows: [{ sid, operable: true, workStatus: 'idle', generation: '1', incarnation: 'host-legacy' }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'legacy', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  browser.send({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const ch = node.socket.last('term.open').ch;
  node.receive({
    t: 'term.opened', ch, sid, generation: '' as never, incarnation: 'host-legacy', status: 'idle',
    latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  assert.equal(browser.socket.last('err').code, 'stale-incarnation');
  assert.deepEqual(browser.socket.all('term.opened'), [], 'the page never sees the unusable generation');
  assert.equal(node.socket.closed, undefined, 'the trunk survives');
  browser.type(7, 1);
  assert.equal(node.socket.all('term.in').length, 0, 'the released channel forwards nothing');
});

// Row 12 (R2 B1, amendment 5): the workstation reports a producer-side failure of
// the whole catalogue on `ch: 1` (`catalogue-too-large`). Dropping the trunk there
// makes a bounded display defect look like a transport fault; keeping the stale
// slice authoritative is fail-open for identity capture. The broker keeps the
// trunk, clears the slice, audits, and refuses opens until a fresh snapshot lands.
test('should invalidate the catalogue on a channel-1 error instead of dropping the trunk', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  browser.credit(1);
  browser.open(3);
  const bystander = node.socket.last('term.open').ch;
  browser.send({ t: 'term.close', ch: 3, sid: terminal.sid });

  node.receive({ t: 'err', ch: 1, code: 'catalogue-too-large', retryable: false });
  assert.equal(node.socket.closed, undefined, 'a channel-level error never drops the trunk');
  // The durable sink appends on a microtask, so let it settle before reading it.
  await Promise.resolve();
  const events = s.audit.map(({ event }) => event);
  assert.ok(events.includes('catalogue-invalidated'), 'the invalidation is audited');
  // The installed slice stopped being authoritative: the browser is answered an
  // empty catalogue, never the rows the failed producer left behind.
  assert.equal(browser.socket.all('cat.snapshot.end').at(-1)?.totalRows, 0);

  // A fresh open has no capturable identity while the catalogue is invalid.
  const fresh = await s.browser();
  fresh.open();
  assert.equal(fresh.socket.last('err').code, 'not-available');
  assert.equal(node.socket.all('term.open').at(-1)?.ch, bystander);

  // A fresh snapshot restores service on the same link; `catSeq` keeps counting.
  node.receive({
    v: 1, ch: 1, s: 3, catSeq: 3, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'after-error', part: 0, rows: [{
      sid: terminal.sid, operable: true, workStatus: 'working',
      generation: terminal.generation, incarnation: terminal.incarnation,
    }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 4, catSeq: 4, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'after-error', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  assert.equal(node.socket.closed, undefined, 'a fresh snapshot installs on the same trunk');
  fresh.credit(1);
  fresh.open(3);
  node.opened(node.socket.last('term.open').ch);
  assert.equal(fresh.socket.all('term.opened').length, 1);
  assert.equal(node.socket.closed, undefined);
});

// Rows 12-13 (R2 B1): a workstation `err` on a terminal channel is a refusal of
// that mapping only. A retryable refusal before or after `term.opened` keeps
// both the browser subscription and the trunk.
test('should relay a workstation terminal error on the same browser channel and keep the trunk', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  browser.open(3);
  const refused = node.socket.last('term.open').ch;
  node.receive({ t: 'err', ch: refused, code: 'not-available', retryable: true });
  assert.deepEqual(node.socket.all('term.close'), [], 'the workstation has already freed the refused channel');
  assert.equal(browser.socket.last('err').ch, 3, 'the refusal is answered on the browser channel');
  assert.equal(browser.socket.last('err').code, 'not-available');
  assert.equal(browser.socket.last('err').resuming, true);
  assert.equal(node.socket.closed, undefined);

  // The other channel of the same trunk is untouched.
  browser.type(7, 1);
  assert.equal(node.socket.last('term.in').ch, 2);

  // The broker retries the first open without a second browser request.
  s.service.sweep();
  assert.equal(node.socket.last('term.open').ch, refused);
  s.service.reconfirmObservations();
  const failed = node.socket.last('term.open').ch;
  assert.notEqual(failed, refused);
  node.opened(failed);
  assert.equal(browser.socket.last('term.opened').ch, 3);
  node.receive({ t: 'err', ch: failed, code: 'audit-unavailable', retryable: false });
  assert.deepEqual(node.socket.all('term.close'), []);
  assert.equal(browser.socket.last('err').code, 'audit-unavailable');
  assert.equal(node.socket.closed, undefined);
});

// Row 13 (R2 B1): `term.close` from the workstation after `term.opened` closes the
// browser subscription with a `term.exit`, instead of vanishing silently.
test('should close the browser channel when the workstation sends term.close', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node } = await controlled(s);
  browser.open(3);
  const closed = node.socket.last('term.open').ch;
  node.opened(closed);
  // `term.close` names the terminal it closes: the sid scopes it to that channel.
  node.receive({ t: 'term.close', ch: closed, sid: terminal.sid });
  assert.deepEqual(node.socket.all('term.close'), [], 'never echo a close to a retired channel');
  assert.equal(browser.socket.last('term.exit').ch, 3);
  assert.equal(node.socket.closed, undefined);
  // Only that channel is gone: the controller keeps its own.
  browser.type(7, 1);
  assert.equal(node.socket.last('term.in').ch, 2);
});

// Row 16 (R2 B1): the workstation releases a live lease when its own clock jumped.
// `clock-jump` is a wire-only loss value, exactly like `leaseExpiredLoss`, so the
// broker must not answer it with `protocol-error` and the UI needs its own copy.
test('should release the leased epoch when the workstation reports a clock jump', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  assert.equal(browser.socket.last('term.ctl.state').state, 'granted');
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: clockJumpLoss, epoch: 7 });
  assert.equal(browser.socket.last('term.ctl.state').state, 'clock-jump');
  // The lease is gone: the next write is refused and never reaches the trunk.
  browser.type(7, 1);
  assert.equal(browser.socket.last('term.in.ack').result, 'refused');
  assert.equal(node.socket.all('term.in').length, 0);
  assert.equal(node.socket.closed, undefined);
  assert.equal(messages['control.clock-jump'].en, 'Control released: the workstation clock jumped');
});

// Each end must be the first record on a still-parked mapping. Both channels
// address the same terminal, but only the new channel may end the subscription.
for (const end of ['err', 'term.close'] as const) test(`should keep the resumed lease on parked ${end}`, { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.drop();
  const restored = await s.browser(browser.id);
  restored.resume(7);
  const live = node.socket.last('term.open').ch;
  assert.notEqual(live, ch, 'the resume opens its own trunk channel');
  node.opened(live, 7);
  node.receive({ t: 'term.in.synced', ch: live, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false });

  if (end === 'err') node.receive({ t: 'err', ch, code: 'not-available', retryable: true });
  else node.receive({ t: 'term.close', ch, sid: terminal.sid });
  assert.deepEqual(restored.socket.all('err'), [], 'the parked failure is not answered on the resumed channel');
  assert.deepEqual(restored.socket.all('term.exit'), [], 'a parked close is not the resumed terminal exit');
  restored.type(7, 1);
  assert.equal(node.socket.last('term.in').ch, live, 'the resumed channel still carries input');
  restored.send({ t: 'term.ctl', action: 'release', ch: 2, ...terminal, epoch: 7 });
  assert.equal(node.socket.last('term.ctl').ch, live, 'release no longer addresses the retired mapping');
  assert.equal(node.socket.closed, undefined, 'the parked channel never costs the trunk');

  // The live channel is closed by its own sid alone: a close naming another
  // terminal on the same channel is a corrupt record, not a free channel.
  node.receive({ t: 'term.close', ch: live, sid: 'another-sid' });
  assert.equal(node.socket.closed, 'protocol-error');
});

// Amendment 4 at the relay: the page compares `term.ctl.state` against the identity
// `term.opened` gave it, so a workstation state record that stamps a legacy JSON
// number still leaves the broker as the channel's canonical string.
test('should relay a workstation state record with the channel canonical generation', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const browser = await s.browser();
  browser.credit(1);
  const generation = '1';
  node.receive({
    v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
    snapId: 'legacy', part: 0, rows: [{ sid: terminal.sid, operable: true, workStatus: 'working', generation, incarnation: terminal.incarnation }],
  }, 300);
  node.receive({
    v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
    snapId: 'legacy', partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 180);
  browser.open();
  const ch = node.socket.last('term.open').ch;
  node.receive({
    t: 'term.opened', ch, ...terminal, generation, status: 'running', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  browser.send({ t: 'term.ctl', ch: 2, sid: terminal.sid, generation, incarnation: terminal.incarnation, action: 'acquire' });
  node.receive({ t: 'term.ctl.state', ch, sid: terminal.sid, generation: 1, incarnation: terminal.incarnation, state: 'granted', epoch: 7 });
  const state = browser.socket.last('term.ctl.state');
  assert.equal(state.generation, generation, 'the relayed state names the canonical string');
  assert.equal(state.generation, browser.socket.last('term.opened').generation, 'one identity for the channel');
});

// Amendment 4 at ingress: the generation is part of a terminal address. A
// terminal-addressed browser record that omits it, or names a value that cannot be
// a generation, is a protocol error on that connection before any channel lookup —
// never a downstream `stale-incarnation` against a channel the page never named.
test('should refuse a terminal-addressed browser record without a usable generation', { timeout }, async (t) => {
  const s = scenario(t);
  const addressed = [
    { t: 'term.ctl', ch: 2, sid: terminal.sid, incarnation: terminal.incarnation, action: 'acquire' },
    { t: 'term.in', ch: 2, sid: terminal.sid, incarnation: terminal.incarnation, epoch: 7, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: b64(typed) },
    { t: 'term.stop', ch: 2, sid: terminal.sid, incarnation: terminal.incarnation, confirm: 'terminate-cli' },
    { t: 'resume', ch: 2, nodeId: attachment.nodeId, sid: terminal.sid, incarnation: terminal.incarnation, epoch: null, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 },
  ];
  for (const record of addressed) {
    const browser = await s.browser();
    browser.send(record as never);
    assert.equal(browser.socket.closed, 'protocol-error', `${record.t} without a generation is an ingress protocol error`);
  }
  for (const generation of [0, -1, 1.5, '', null, true, { value: '1' }, ['1']]) {
    const browser = await s.browser();
    browser.send({ t: 'term.ctl', ch: 2, sid: terminal.sid, generation, incarnation: terminal.incarnation, action: 'acquire' } as never);
    assert.equal(browser.socket.closed, 'protocol-error', `generation ${JSON.stringify(generation)} is refused at ingress`);
  }
  // The ingress normalizes on a copy: the record the transport decoded is never rewritten.
  const browser = await s.browser();
  const legacy = { t: 'term.ctl', ch: 2, sid: terminal.sid, generation: 42, incarnation: terminal.incarnation, action: 'acquire' };
  browser.send(legacy as never);
  assert.equal(legacy.generation, 42, 'the decoded record is not mutated');
  assert.equal(browser.socket.closed, undefined, 'a legacy decimal is still served');
});

// The workstation answers an open of a terminal that already has output only once
// it holds credit, and drops its link on credit for a channel it has refused.
test('should relay one bounded credit right behind an open, also after a page cut or a new link', { timeout }, async (t) => {
  const s = scenario(t);
  const first = s.node();
  const cut = await s.browser();
  const browser = await s.browser();
  first.catalogue();
  const after = (node: typeof first) => {
    const at = node.socket.frames.findLastIndex((frame) => frame.t === 'term.open');
    return node.socket.frames.slice(at + 1).filter(({ ch }) => ch !== 1);
  };
  const window = (ch: number) => ({
    t: 'credit', ch, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 16_384,
  });
  cut.open();
  assert.deepEqual(after(first), [], 'no window from the page, no credit');
  cut.credit();
  const abandoned = first.socket.last('term.open').ch;
  assert.deepEqual(after(first), [window(abandoned)]);
  cut.drop();
  assert.equal(first.socket.last('term.close').ch, abandoned);

  browser.open();
  browser.credit();
  browser.credit();
  assert.deepEqual(after(first), [window(first.socket.last('term.open').ch)], 'one first credit');
  first.drop();
  const node = s.node();
  const { ch } = node.socket.last('term.open');
  assert.deepEqual(after(node), [window(ch)], 'the new link gets the window the page already gave');
  assert.deepEqual(browser.socket.all('term.out'), []);
  node.opened(ch);
  node.receive({ t: 'term.out', ch, ...terminal, firstSeq: 1, lastSeq: 78, seg: 0, segLast: true, dataB64: b64(output) });
  assert.equal(browser.socket.last('term.out').dataB64, b64(output));
  assert.equal(node.socket.closed, undefined);
});

test('should keep the page whose window arrives after its open was refused', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const browser = await s.browser();
  node.catalogue();
  browser.open();
  node.receive({ t: 'err', ch: node.socket.last('term.open').ch, code: 'excluded', retryable: false });
  assert.deepEqual(browser.socket.all('term.exit').map(({ ch, reason }) => [ch, reason]), [[2, 'opt-out']]);
  assert.deepEqual(browser.socket.all('err'), []);
  browser.credit();
  browser.open(3, { ...terminal, sid: 'absent' });
  browser.credit(3);
  assert.equal(browser.socket.last('err').ch, 3);
  assert.equal(browser.socket.closed, undefined);
  assert.deepEqual(node.socket.all('credit').filter(({ ch }) => ch !== 1), []);
});

// The workstation retires the channel itself when it says that a session ended or is no
// longer shared: a close sent back would cut its whole link, and every other session with it.
for (const opened of [false, true]) test(`should end one channel when the session ends ${opened ? 'after' : 'during'} its open`, { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const [kept, browser] = [await s.browser(), await s.browser()];
  node.catalogue();
  kept.open();
  node.opened();
  browser.open();
  browser.credit();
  const { ch } = node.socket.last('term.open');
  if (opened) node.opened(ch);
  node.receive({ t: 'term.exit', ch, sid: terminal.sid, incarnation: terminal.incarnation, exit: null });
  assert.equal(browser.socket.last('term.exit').ch, 2);
  assert.deepEqual(node.socket.all('term.close'), []);
  assert.equal(node.socket.closed, undefined);
  assert.deepEqual(kept.socket.all('term.exit'), []);
  browser.open(3);
  assert.notEqual(node.socket.last('term.open').ch, ch, 'the page can open again on the same link');
});

test('should say that a share was withdrawn during its open and keep the link', { timeout }, async (t) => {
  const s = scenario(t);
  const node = s.node();
  const browser = await s.browser();
  node.catalogue();
  browser.open();
  browser.credit();
  node.receive({ t: 'term.closed', ch: node.socket.last('term.open').ch, sid: terminal.sid, reason: 'opt-out' });
  assert.deepEqual(browser.socket.all('term.exit').map(({ ch, reason }) => [ch, reason]), [[2, 'opt-out']]);
  assert.deepEqual(node.socket.all('term.close'), []);
  assert.equal(node.socket.closed, undefined);
});

test('should show nothing before the checks of an open, although credit left with it', { timeout }, async (t) => {
  const s = scenario(t);
  const first = s.node();
  const browser = await s.browser();
  first.catalogue();
  browser.open();
  browser.credit();
  const content = { ...terminal, firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: b64(output) };
  first.receive({ t: 'term.out', ch: first.socket.last('term.open').ch, ...content });
  assert.ok(first.socket.closed, 'output before the answer is refused');

  const node = s.node();
  const { ch } = node.socket.last('term.open');
  node.receive({
    t: 'term.opened', ch, ...terminal, incarnation: 'another', status: 'running', latestSeq: 1, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  node.receive({ t: 'term.out', ch, ...content, incarnation: 'another' });
  assert.equal(browser.socket.last('term.exit').ch, 2);
  assert.deepEqual([browser.socket.all('term.opened'), browser.socket.all('term.out')], [[], []]);
  assert.equal(node.socket.closed, undefined);
});
