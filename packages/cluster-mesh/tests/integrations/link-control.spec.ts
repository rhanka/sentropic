import { expect, it, onTestFinished, vi } from 'vitest';
import { attachment, b64, output, scenario } from '../../../remote/tests/fixtures/broker/scenario.ts';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { controls, identity, settle } from '../workstation/fixtures/control-link.js';

vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

async function terminal() {
  const site = scenario({ after: onTestFinished } as unknown as Parameters<typeof scenario>[0]);
  const node = site.node();
  const page = await site.browser();
  node.catalogue();
  page.open();
  node.opened();
  function command() {
    const ctl = node.socket.last('term.ctl');
    if (typeof ctl.generation !== 'string') throw new Error('expected a canonical generation');
    return { ...ctl, generation: ctl.generation, v: 1 as const, s: 1 };
  }
  const codec = createStaticTrunkContractProvider();
  function reply(frame: Record<string, unknown>) {
    const sent = { ...frame, v: 1, s: 1 };
    const decoded = codec.decodeFrame(codec.encodeFrame(sent));
    if (!decoded.ok) throw new Error(decoded.code);
    const record = decoded.record;
    expect(record).toEqual(sent);
    if (record.t === 'err') return node.receive(record);
    if (record.t !== 'term.ctl.state' || !record.generation || !record.incarnation) throw new Error('missing control identity');
    node.receive(record as Extract<Parameters<typeof node.receive>[0], { t: 'term.ctl.state' }>);
  }
  return { site, node, page, command, reply };
}

it('delivers a native refusal to the page and keeps the trunk past the unanswered acquire deadline', async () => {
  const { site, node, page, command, reply } = await terminal();
  page.acquire();
  const { send, frames } = controls({
    async acquire() { return { granted: false, reason: 'recent-human', controllerEpoch: 9 }; },
  });
  send(command());
  await settle();
  reply(frames[0]);
  site.clock.advance(30_001);
  expect.soft(page.socket.all('term.ctl.state')).toMatchObject([{ ...identity, state: 'refused-recent-human' }]);
  expect(node.socket.closed).toBeUndefined();
  page.acquire();
  expect(node.socket.all('term.ctl')).toHaveLength(2);
});

it('answers a stale command with the attached identity and keeps code-only errors readable', async () => {
  const { node, page, reply } = await terminal();
  const { acquire, frames } = controls();
  acquire(2, { ...identity, generation: 'wrong', incarnation: 'wrong' });
  const codec = createStaticTrunkContractProvider();
  const legacy = { v: 1, s: 1, ch: 2, t: 'err', code: 'stale-incarnation', retryable: false };
  expect(codec.decodeFrame(codec.encodeFrame(legacy))).toMatchObject({ ok: true, record: legacy });
  reply(frames[0]);
  // A definitive refusal ends this observation immediately, with its cause.
  expect(page.socket.all('term.exit')).toEqual([
    { v: 1, s: expect.any(Number), t: 'term.exit', ch: 2, sid: identity.sid, reason: legacy.code },
  ]);
  expect(page.socket.all('err')).toEqual([]);
  expect(node.socket.closed).toBeUndefined();
  expect(frames[0]).toEqual({ ...identity, ch: 2, t: 'err', code: legacy.code, retryable: false });
});

function expectObservationToResume(
  { site, node, page, reply }: Awaited<ReturnType<typeof terminal>>,
  refusal: Record<string, unknown>,
) {
  const first = node.socket.last('term.open');
  page.credit(1);
  page.credit();
  reply(refusal);
  node.receive({ t: 'term.close', ch: first.ch, sid: identity.sid });
  expect(page.socket.last('err')).toMatchObject({ ch: 2, code: 'not-available', retryable: true, resuming: true });

  // The fresh catalogue alone cannot reopen the channel. The locked heartbeat must also succeed.
  const share = { ...identity, operable: true, workStatus: 'idle' };
  const refresh = {
    v: 1, ch: 1, s: 3, catSeq: 3, t: 'cat.delta', nodeId: attachment.nodeId,
    upserts: [share], removes: [],
  } as const;
  node.receive(refresh, Buffer.byteLength(JSON.stringify(refresh)));
  expect(page.socket.last('cat.snapshot.part').rows).toMatchObject([share]);
  expect(node.socket.all('term.open')).toHaveLength(1);
  expect(site.service.needsReconfirmation()).toBe(true);

  site.service.reconfirmObservations();
  expect(site.service.needsReconfirmation()).toBe(false);
  const retry = node.socket.last('term.open');
  expect(retry.ch).not.toBe(first.ch);
  expect(retry).toMatchObject({ ...identity, mode: 'observe' });
  expect(page.socket.all('term.opened')).toHaveLength(1);
  node.opened(retry.ch);
  expect(page.socket.all('term.opened')).toHaveLength(2);
  expect(page.socket.last('term.opened')).toMatchObject({ ...identity, ch: 2, holderKind: 'none' });

  node.receive({
    t: 'term.out', ch: retry.ch, sid: identity.sid, incarnation: identity.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: b64(output),
  });
  expect(page.socket.all('term.out')).toMatchObject([{ ch: 2, sid: identity.sid, dataB64: b64(output) }]);
  expect(node.socket.all('term.open')).toHaveLength(2);
  expect(node.socket.all('term.ctl')).toMatchObject([{ ch: first.ch, action: 'acquire' }]);
  expect(node.socket.all('term.in.sync')).toEqual([]);
  expect(page.socket.all('term.exit')).toEqual([]);
  expect(page.socket.closed).toBeUndefined();
  expect(node.socket.closed).toBeUndefined();
}

it('resumes the same share on broker reconfirmation after catalogue expiry without a second page open', async () => {
  const session = await terminal();
  const { send, frames, withShareAllowed, connect } = controls();
  session.page.acquire();
  withShareAllowed.mockReturnValueOnce({ allowed: false, reason: 'catalogue-stale' });
  send(session.command());
  await settle();
  expect(connect).not.toHaveBeenCalled();
  expect(frames).toEqual([{ ...identity, ch: 2, t: 'err', code: 'catalogue-stale', retryable: true }]);
  expectObservationToResume(session, frames[0]);
});

it('resumes observation without the old control lease when the catalogue expires during resize', async () => {
  const session = await terminal();
  const { node, page, command, reply } = session;
  const { send, frames, withShareAllowed } = controls();
  page.acquire();
  send(command());
  await settle();
  reply(frames[0]);
  expect(page.socket.last('term.ctl.state')).toMatchObject({ state: 'granted', epoch: 1 });

  withShareAllowed.mockReturnValueOnce({ allowed: false, reason: 'catalogue-stale' });
  page.send({ t: 'term.resize', ch: 2, sid: identity.sid, cols: 100, rows: 30 });
  send({ ...node.socket.last('term.resize'), v: 1, s: 2 });
  expect(frames[1]).toMatchObject({ t: 'err', code: 'catalogue-stale', retryable: true });
  expectObservationToResume(session, frames[1]);
  expect(page.socket.last('term.ctl.state')).toMatchObject({ state: 'released', epoch: 1 });
  expect(node.socket.all('term.resize')).toHaveLength(1);
  page.type(1, 1);
  expect(page.socket.last('term.in.ack')).toMatchObject({ result: 'refused', reason: 'stale-epoch' });
  expect(node.socket.all('term.in')).toEqual([]);
});

it('stamps the answering channel on refusals during and after another acquire', async () => {
  const { attach, acquire, frames } = controls();
  attach(3);
  acquire();
  acquire(3);
  await settle();
  acquire(3);
  expect(frames).toEqual([
    { ...identity, ch: 3, t: 'term.ctl.state', state: 'refused-held' },
    { ...identity, ch: 2, t: 'term.ctl.state', state: 'granted', epoch: 1 },
    { ...identity, ch: 3, t: 'term.ctl.state', state: 'refused-held' },
  ]);
});

it('relays an unconfirmed release as an epoch loss without disconnecting the page', async () => {
  const { node, page, command, reply } = await terminal();
  page.acquire();
  const { send, frames, release } = controls({ async release() { throw new Error('lost response'); } });
  send(command());
  await settle();
  reply(frames[0]);
  expect(page.socket.last('term.ctl.state').state).toBe('granted');
  release(1);
  await settle();
  reply(frames[1]);
  expect(page.socket.last('term.ctl.state')).toMatchObject({ ...identity, epoch: 1, state: 'lost-link' });
  expect(node.socket.closed).toBeUndefined();
  expect(page.socket.closed).toBeUndefined();
});

it('replays the loss of a release stuck behind input and distinguishes an evicted epoch', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { acquire, release, sync, frames, send } = controls({
    write: () => new Promise(() => {}), state: () => new Promise(() => {}),
  });
  for (let epoch = 1; epoch <= 5; ++epoch) {
    acquire();
    await settle();
    if (epoch === 5) {
      send({ ...identity, v: 1, s: 2, ch: 2, t: 'term.in', epoch, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
      await settle();
    }
    release(epoch);
    await vi.advanceTimersByTimeAsync(5000);
    expect(frames.at(-1)).toMatchObject({ ...identity, epoch, state: epoch === 5 ? 'lost-link' : 'released' });
  }
  for (const epoch of [5, 4, 1]) {
    sync(epoch);
    expect(frames.at(-2)).toMatchObject({ t: 'term.in.synced', evicted: epoch === 1 });
    expect(frames.at(-1)).toMatchObject({ ...identity, epoch, t: 'term.ctl.state', state: epoch === 4 ? 'released' : 'lost-link' });
  }
});
