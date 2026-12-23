import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TrunkClient } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { clearTrunkPongAnchor, publishTrunkPongAnchorBootMs, readTrunkPongAnchorBootMs, resolveTrunkPongAnchorPath } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';

const boxes: ReturnType<typeof createRemoteAgentSandbox>[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const box of boxes.splice(0)) box.dispose(); });

it.each([true, false])('protects a replacement worker after a crash, runtime lost = %s', lost => {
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

  let boot = 10_000;
  let tick!: () => void;
  const open = vi.fn(() => ({ send() {}, close() {} }));
  const client = new TrunkClient({
    root, env, enrolment: { ...FAKE_ENROLMENT, nodeId }, connector: { open },
    nodeKeyOptions: box, authorityStore: { env, configDir, readBootMs: () => boot },
    contract: createStaticTrunkContractProvider(), catalogue: createEmptyCatalogueSource(),
    clock: { now: Date.now, setTimeout(fn) { tick = fn; return fn; }, clearTimeout() {} },
  });
  client.start();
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
