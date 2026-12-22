import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { port as fillingPort } from './fixtures/filling-remote/src/main.ts';
import { call, functions, publish, startStack } from './fixtures/stack.ts';

// A witness that a slow fill of one thread does not disturb the other one. It also passed on
// the program that a full heap could stop (JI-1, 92072bebf), so it is not the proof of that
// fix: the supervisor suite of the program is.

/** Waits for one state of the program, and fails with the last one seen. */
async function until(expected: Record<string, string>, seconds: number) {
  let seen: Record<string, string> = {};
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await delay(100)) {
    seen = await functions().catch((error: Error) => ({ program: error.message }));
    if (JSON.stringify(seen) === JSON.stringify(expected)) return;
  }
  assert.deepEqual(seen, expected);
}

test('Pages keeps answering while the thread of Remote fills its memory twice and starts again', async (t) => {
  await until({ pages: 'serving 0', remote: 'serving 0' }, 30);
  const session = await startStack(t);
  await publish(session, 'before');

  let watching = true;
  let answers = 0;
  let slowest = 0;
  const failures: string[] = [];
  const watch = (async () => {
    for (; watching; await delay(20)) {
      const started = performance.now();
      const status = await call('/healthz').then((response: { status: number }) => response.status, (error: Error) => error.message);
      if (status !== 200) failures.push(String(status));
      answers += 1;
      slowest = Math.max(slowest, performance.now() - started);
    }
  })();
  let published = 0;
  const visitor = (async () => { for (; watching; published += 1) await publish(session, `during ${published}`); })();

  try {
    for (const restarts of [1, 2]) {
      assert.equal((await fetch(`http://127.0.0.1:${fillingPort}/fill`)).status, 200);
      await until({ pages: 'serving 0', remote: `serving ${restarts}` }, 60);
    }
  } finally {
    watching = false;
    await Promise.allSettled([watch, visitor]);
  }
  await visitor;
  const peakMb = Math.round(Number(/^VmHWM:\s+(\d+) kB$/mu.exec(readFileSync('/proc/1/status', 'utf8'))![1]) / 1024);
  t.diagnostic(`${answers} checks of Pages, the slowest ${Math.round(slowest)} ms; ${published} pages published meanwhile; peak ${peakMb} MiB resident`);
  assert.deepEqual(failures, []);
  assert.ok(published > 0, 'Pages published while the other thread was filling');
  assert.ok(peakMb < 1024 * 0.85, `the peak of ${peakMb} MiB stays under 85 % of the pod limit`);
});
