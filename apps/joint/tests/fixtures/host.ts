import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { checkPages } from '../../src/health.ts';
import type { FunctionSpec, FunctionState } from '../../src/protocol.ts';
import { createSupervisor, type Timings } from '../../src/supervisor.ts';

/** Short delays, in the same order as the real ones. */
export const quick: Partial<Timings> = {
  restartDelaysMs: [100, 300, 600], stableMs: 5_000, checkEveryMs: 100, recheckMs: 50, silenceMs: 1_000, startMs: 2_000,
};

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

export async function until(what: string, reached: () => boolean | Promise<boolean>, limitMs = 10_000) {
  const end = performance.now() + limitMs;
  while (!await reached()) {
    assert.ok(performance.now() < end, `${what} was not reached in ${limitMs} ms`);
    await delay(20);
  }
}

export interface StandIn { readonly name: string; readonly env?: Record<string, string>; readonly memoryMb?: number; readonly memoryCutMb?: number }

/** Runs stand-in functions under the real supervisor. Each one keeps its port over restarts. */
export async function runStandIns(
  t: TestContext, functions: readonly StandIn[], timings: Partial<Timings> = quick,
  check: FunctionSpec['check'] = (target) => checkPages(target, 300),
) {
  const logs: string[] = [];
  const ports: Record<string, number> = {};
  const specs: FunctionSpec[] = [];
  for (const { name, env = {}, memoryMb = 256, memoryCutMb = memoryMb - 64 } of functions) {
    const port = ports[name] = await freePort();
    specs.push({
      name, env, memoryMb, memoryCutMb, stopGraceMs: 1_000, data: { root: '/unused', port },
      entry: new URL('./stand-in.ts', import.meta.url), check,
    });
  }
  const supervisor = createSupervisor(specs, { timings, log: (line) => { logs.push(line); } });
  t.after(() => supervisor.stop());
  supervisor.start();
  const state = (name: string) => supervisor.status()[name]!.state;
  return {
    supervisor, logs, state,
    reach: (name: string, wanted: FunctionState) => until(`${name} ${wanted}`, () => state(name) === wanted),
    call: (name: string, path: string) =>
      fetch(`http://127.0.0.1:${ports[name]}${path}`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(2_000) }),
  };
}

/** Asks `/healthz` every 100 ms until stopped. Every single answer must arrive, and in time. */
export function watchAnswers(call: () => Promise<Response>) {
  let running = true;
  let answers = 0;
  let slowestMs = 0;
  const done = (async () => {
    while (running) {
      const asked = performance.now();
      const response = await call();
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      slowestMs = Math.max(slowestMs, performance.now() - asked);
      assert.ok(slowestMs < 1_000, `an answer took ${Math.round(slowestMs)} ms`);
      answers += 1;
      await delay(100);
    }
  })();
  done.catch(() => undefined);
  return async () => { running = false; await done; return { answers, slowestMs }; };
}
