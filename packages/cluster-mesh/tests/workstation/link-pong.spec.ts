import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TrunkClient, type TrunkConnectionHandlers } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { clearTrunkPongAnchor, publishTrunkPongAnchorBootMs, readTrunkPongAnchorBootMs, resolveTrunkPongAnchorPath } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';

const boxes: ReturnType<typeof createRemoteAgentSandbox>[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const box of boxes.splice(0)) box.dispose(); });

it.each(['disk', 'runtime'])('persists an unknown window from loss even across a crash (%s)', storage => {
  const box = createRemoteAgentSandbox();
  boxes.push(box);
  vi.stubEnv('XDG_RUNTIME_DIR', storage === 'runtime' ? box.env.XDG_RUNTIME_DIR : '');
  let boot = 100_000;
  let tick!: () => void;
  const open = vi.fn((_endpoint: string, _peer: TrunkConnectionHandlers) => ({ send() {}, close() {} }));
  const start = () => {
    const client = new TrunkClient({
      ...box, enrolment: { ...FAKE_ENROLMENT, nodeId: box.nodeId }, connector: { open },
      nodeKeyOptions: box, authorityStore: { ...box, readBootMs: () => boot },
      contract: createStaticTrunkContractProvider(), catalogue: createEmptyCatalogueSource(),
      clock: { now: () => epoch + boot, setTimeout(fn) { tick = fn; return fn; }, clearTimeout() {} },
    });
    client.start();
    return client;
  };
  start();
  boot += 400;
  open.mock.calls[0][1].onError(new Error('transport'));
  boot += 1000;
  const replacement = start();
  expect(open).toHaveBeenCalledOnce();
  boot += 45_999;
  tick();
  expect(open).toHaveBeenCalledOnce();
  boot++;
  tick();
  expect(open).toHaveBeenCalledTimes(2);
  replacement.stop();
});

it('keeps a legacy contender out after runtime loss until the current worker stops cleanly', async () => {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const lock = acquireRunnerLock(box);
  if (!lock.ok) throw new Error(lock.message);
  const { client, send, advance } = await rollingLink({ runnerIncarnation: lock.handle.owner.token }, 120_000, box);
  const legacy = join(box.root, 'remote-control', 'trunk-pong-anchor.json');
  // rc.16/19 accept a single finite nonnegative reading and wait another 47 s.
  function legacyMayDial(boot: number) {
    if (!existsSync(legacy)) return true;
    const record = JSON.parse(readFileSync(legacy, 'utf8'));
    const last = record.lastPongSentBootMs;
    return Object.keys(record).length !== 1 || !Number.isFinite(last) || last < 0 || boot >= last + 47_000;
  }
  rmSync(box.env.XDG_RUNTIME_DIR!, { recursive: true });
  advance(1000);
  send('ping', { at: epoch + 1000 });
  expect(acquireRunnerLock({ ...box, waitMs: 0 })).toMatchObject({ ok: false, reason: 'runner-lock-held' });
  expect(legacyMayDial(101_000 + 47_000)).toBe(false);
  client.stop();
  lock.handle.release();
  expect(legacyMayDial(101_000 + 47_000)).toBe(true);
});

it.each(['available', 'lost', 'lost with no clock'])('protects a replacement worker after a crash, runtime %s', mode => {
  const lost = mode !== 'available';
  const box = createRemoteAgentSandbox();
  boxes.push(box);
  const { env, root, configDir, nodeId } = box;
  vi.stubEnv('XDG_RUNTIME_DIR', env.XDG_RUNTIME_DIR);
  publishTrunkPongAnchorBootMs(root, 1000);
  publishTrunkPongAnchorBootMs(root, 5000);
  publishTrunkPongAnchorBootMs(root, 2000);
  expect(readTrunkPongAnchorBootMs(root)).toBe(5000);
  const legacy = join(root, 'remote-control', 'trunk-pong-anchor.json');
  const guard = JSON.parse(readFileSync(legacy, 'utf8'));
  expect(Object.keys(guard)).toEqual(['lastPongSentBootMs']);
  expect(guard.lastPongSentBootMs).toBeGreaterThan(5000);
  const runtime = resolveTrunkPongAnchorPath(root);
  expect(runtime.startsWith(env.XDG_RUNTIME_DIR + '/')).toBe(true);
  if (lost) rmSync(dirname(runtime), { recursive: true });

  let boot = mode === 'lost with no clock' ? NaN : 10_000;
  let tick!: () => void;
  const open = vi.fn(() => ({ send() {}, close() {} }));
  const client = new TrunkClient({
    root, env, enrolment: { ...FAKE_ENROLMENT, nodeId }, connector: { open },
    nodeKeyOptions: box, authorityStore: { env, configDir, readBootMs: () => boot },
    contract: createStaticTrunkContractProvider(), catalogue: createEmptyCatalogueSource(),
    clock: { now: Date.now, setTimeout(fn) { tick = fn; return fn; }, clearTimeout() {} },
  });
  client.start();
  if (!Number.isFinite(boot)) {
    expect(open).not.toHaveBeenCalled();
    boot = 10_000;
    tick();
  }
  boot = (lost ? 10_000 : 5000) + 46_999;
  tick();
  expect(open).not.toHaveBeenCalled();
  boot++;
  tick();
  expect(open).toHaveBeenCalledTimes(1);
  publishTrunkPongAnchorBootMs(root, boot);
  expect(readTrunkPongAnchorBootMs(root)).toBe(boot);
  clearTrunkPongAnchor(root);
  expect(readTrunkPongAnchorBootMs(root)).toBeNull();
});
