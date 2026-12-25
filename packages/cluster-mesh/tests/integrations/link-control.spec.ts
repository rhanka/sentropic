import { expect, it, onTestFinished, vi } from 'vitest';
import { scenario } from '../../../remote/tests/fixtures/broker/scenario.ts';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { controls, identity, settle } from '../workstation/fixtures/control-link.js';

vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

it('delivers a native refusal to the page and keeps the trunk past the unanswered acquire deadline', async () => {
  const site = scenario({ after: onTestFinished } as Parameters<typeof scenario>[0]);
  const node = site.node();
  const page = await site.browser();
  node.catalogue();
  page.open();
  node.opened();
  page.acquire();
  const ctl = node.socket.last('term.ctl');
  const { send, frames } = controls({
    async acquire() { return { granted: false, reason: 'recent-human', controllerEpoch: 9 }; },
  });
  send({ ...ctl, v: 1, s: 1 });
  await settle();
  const codec = createStaticTrunkContractProvider();
  const reply = codec.decodeFrame(codec.encodeFrame({ ...frames[0], v: 1, s: 1 }));
  if (!reply.ok) throw new Error(reply.code);
  node.receive(reply.record);
  site.clock.advance(30_001);
  expect.soft(page.socket.all('term.ctl.state')).toMatchObject([{ ...identity, state: 'refused-recent-human' }]);
  expect(node.socket.closed).toBeUndefined();
  page.acquire();
  expect(node.socket.all('term.ctl')).toHaveLength(2);
});

it('answers a stale command with the attached identity and keeps code-only errors readable', async () => {
  const site = scenario({ after: onTestFinished } as Parameters<typeof scenario>[0]);
  const node = site.node();
  const page = await site.browser();
  node.catalogue();
  page.open();
  node.opened();
  const { acquire, frames } = controls();
  acquire(2, { ...identity, generation: 'wrong', incarnation: 'wrong' });
  const codec = createStaticTrunkContractProvider();
  const legacy = { v: 1, s: 1, ch: 2, t: 'err', code: 'stale-incarnation', retryable: false };
  for (const reply of [legacy, { ...frames[0], v: 1, s: 1 }]) {
    expect(codec.decodeFrame(codec.encodeFrame(reply))).toMatchObject({ ok: true, record: reply });
  }
  node.receive(frames[0]);
  expect(page.socket.last('term.exit')).toMatchObject({ ch: 2, sid: identity.sid, reason: legacy.code });
  expect(page.socket.all('err')).toHaveLength(0);
  expect(node.socket.closed).toBeUndefined();
  expect(frames[0]).toEqual({ ...identity, ch: 2, t: 'err', code: legacy.code, retryable: false });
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
  const site = scenario({ after: onTestFinished } as Parameters<typeof scenario>[0]);
  const node = site.node();
  const page = await site.browser();
  node.catalogue();
  page.open();
  node.opened();
  page.acquire();
  const { send, frames, release } = controls({ async release() { throw new Error('lost response'); } });
  send({ ...node.socket.last('term.ctl'), v: 1, s: 1 });
  await settle();
  node.receive(frames[0]);
  expect(page.socket.last('term.ctl.state').state).toBe('granted');
  release(1);
  await settle();
  node.receive(frames[1]);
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
