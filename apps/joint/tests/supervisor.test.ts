import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { checkPages } from '../src/health.ts';
import type { FunctionState } from '../src/protocol.ts';
import { defaultTimings } from '../src/supervisor.ts';
import { quick, runStandIns, until, watchAnswers } from './fixtures/host.ts';

const secret = 'secret-value-of-the-thread';
const both = [{ name: 'pages', env: { STAND_IN_SECRET: secret } }, { name: 'remote' }];

test('the delays are those of the design', () => {
  assert.deepEqual(defaultTimings.restartDelaysMs, [1_000, 5_000, 30_000]);
  assert.equal(defaultTimings.checkEveryMs, 5_000);
  assert.equal(defaultTimings.silenceMs, 30_000);
});

for (const [failure, what, cause] of [
  ['/throw', 'throws', 'failure'], ['/reject', 'leaves a refused promise', 'failure'],
  ['/loop', 'loops for ever', 'silence'], ['/fill', 'fills its memory little by little', 'memory'],
] as const) {
  test(`a function that ${what} comes back alone, and the other one never stops answering`, { timeout: 40_000 }, async (t) => {
    const host = await runStandIns(t, both);
    await host.reach('pages', 'serving');
    await host.reach('remote', 'serving');
    const before = await (await host.call('remote', '/whoami')).json() as { threadId: number };
    const stopWatching = watchAnswers(() => host.call('remote', '/healthz'));

    await host.call('pages', failure);
    await until('the restart', () => host.supervisor.status().pages!.restarts === 1, 25_000);
    await host.reach('pages', 'serving');
    assert.equal((await host.call('pages', '/healthz')).status, 200);
    assert.equal(host.supervisor.status().pages!.lastRestart, cause);

    const { answers, slowestMs } = await stopWatching();
    const after = await (await host.call('remote', '/whoami')).json() as { threadId: number };
    t.diagnostic(`${answers} answers from the other function, slowest ${Math.round(slowestMs)} ms`);
    assert.ok(answers > 0);
    assert.equal(after.threadId, before.threadId);
    assert.deepEqual(host.supervisor.status().remote, { state: 'serving', ready: true, restarts: 0 });
    assert.doesNotMatch(host.logs.join('\n'), new RegExp(secret, 'u'));
  });
}

test('a restarted function gets its settings again, even if it erased its copy', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('pages', 'serving');
  const env = async () => (await (await host.call('pages', '/whoami')).json() as { env: object }).env;
  assert.deepEqual(await env(), { STAND_IN_SECRET: secret });
  await host.call('pages', '/erase');
  assert.deepEqual(await env(), {});
  await host.call('pages', '/throw');
  await until('the restart', () => host.supervisor.status().pages!.restarts === 1);
  await host.reach('pages', 'serving');
  assert.deepEqual(await env(), { STAND_IN_SECRET: secret });
  assert.equal(process.env.STAND_IN_SECRET, undefined);
});

test('a refusal is final, is not a crash, and does not hold the other function', async (t) => {
  const host = await runStandIns(t, [{ name: 'remote', env: { STAND_IN_START: 'refuse' } }, { name: 'pages' }]);
  await host.reach('remote', 'refused');
  await host.reach('pages', 'serving');
  const stopWatching = watchAnswers(() => host.call('pages', '/healthz'));
  assert.ok(host.supervisor.started() && host.supervisor.ready());
  await delay(500);
  assert.ok((await stopWatching()).answers > 0);
  assert.deepEqual(host.supervisor.status().remote, { state: 'refused', ready: false, restarts: 0 });
});

for (const start of ['throw', 'loop']) {
  test(`a function that cannot start (${start}) is retried with growing delays, and the start of the pod succeeds`, { timeout: 20_000 }, async (t) => {
    const env = { STAND_IN_START: start, STAND_IN_SECRET: secret };
    const host = await runStandIns(t, [{ name: 'pages', env }, { name: 'remote' }], { ...quick, startMs: 500 });
    await host.reach('remote', 'serving');
    const stopWatching = watchAnswers(() => host.call('remote', '/healthz'));
    await until('three restarts', () => host.supervisor.status().pages!.restarts >= 3);
    assert.ok((await stopWatching()).answers > 0);
    assert.ok(host.supervisor.started() && host.supervisor.ready());
    assert.deepEqual(host.logs.filter((line) => line.includes('restart in')).slice(0, 3).map((line) => line.replace(/^.*in /u, '')),
      ['100 ms', '300 ms', '600 ms']);
    assert.equal(host.supervisor.status().pages!.lastRestart, start === 'loop' ? 'start' : 'failure');
    assert.equal(host.supervisor.status().remote!.restarts, 0);
    assert.doesNotMatch(host.logs.join('\n'), new RegExp(secret, 'u'));
  });
}

test('a function that answers 503 is unavailable and is not restarted', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('pages', 'serving');
  await host.call('pages', '/unready');
  await host.reach('pages', 'unavailable');
  await delay(1_500);
  assert.deepEqual(host.supervisor.status().pages, { state: 'unavailable', ready: false, restarts: 0 });
});

test('a short pause does not restart a function', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('pages', 'serving');
  await host.call('pages', '/pause');
  await delay(1_500);
  assert.deepEqual(host.supervisor.status().pages, { state: 'serving', ready: true, restarts: 0 });
});

test('a superseded function stays stopped, and the other one continues', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('remote', 'serving');
  await host.reach('pages', 'serving');
  await host.call('remote', '/superseded');
  await host.reach('remote', 'superseded');
  await delay(500);
  assert.deepEqual(host.supervisor.status().remote, { state: 'superseded', ready: false, restarts: 0 });
  assert.equal(host.state('pages'), 'serving');
});

test('a stop finishes the request in progress, then ends every thread', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('pages', 'serving');
  await host.reach('remote', 'serving');
  const slow = host.call('pages', '/slow').then((response) => response.text());
  await delay(100);
  const stopping = host.supervisor.stop();
  assert.equal(host.supervisor.ready(), false);
  assert.equal(await stopping, true);
  assert.equal(await slow, 'finished');
  assert.deepEqual([host.state('pages'), host.state('remote')], ['stopped', 'stopped']);
});

test('a function that ignores the stop is cut after its grace, and the stop is reported as not clean', async (t) => {
  const host = await runStandIns(t, both);
  await host.reach('pages', 'serving');
  await host.call('pages', '/ignore-stop');
  const asked = performance.now();
  assert.equal(await host.supervisor.stop(), false);
  assert.ok(performance.now() - asked < 3_000);
  assert.equal(host.state('pages'), 'stopped');
});

test('a clean stop is not cut short by the heap that grows meanwhile, nor by the limit of a long start', async (t) => {
  const growing = await runStandIns(t, [{ name: 'remote', memoryMb: 448, memoryCutMb: 64 }]);
  await growing.reach('remote', 'serving');
  await growing.call('remote', '/fill-on-stop');
  assert.equal(await growing.supervisor.stop(), true, growing.logs.join('\n'));

  const starting = await runStandIns(t, [{ name: 'remote', env: { STAND_IN_START: 'slow' } }], { ...quick, startMs: 800 });
  await delay(600);
  assert.equal(await starting.supervisor.stop(), true, starting.logs.join('\n'));
  assert.deepEqual([growing, starting].map((host) => host.supervisor.status().remote), Array(2).fill({ state: 'stopped', ready: false, restarts: 0 }));
});

test('a heap that cannot be read for a moment is reported once, and stays guarded', async (t) => {
  const read = Worker.prototype.getHeapStatistics;
  t.after(() => { Worker.prototype.getHeapStatistics = read; });
  let failures = 3;
  Worker.prototype.getHeapStatistics = async function unreliable() {
    if (failures > 0) { failures -= 1; throw new Error(secret); }
    return read.call(this);
  };
  const host = await runStandIns(t, [{ name: 'pages' }], { ...quick, silenceMs: 60_000 });
  await host.reach('pages', 'serving');
  await host.call('pages', '/fill');
  await until('the restart', () => host.supervisor.status().pages!.restarts === 1);
  await host.reach('pages', 'serving');
  assert.equal(host.supervisor.status().pages!.lastRestart, 'memory');
  // The highest reading of the first thread is kept over the restart.
  const { peakMb, cutMb } = host.supervisor.heap().pages!;
  assert.ok(peakMb > cutMb / 2, `${peakMb} MB read, ${cutMb} MB allowed`);
  assert.equal(host.logs.filter((line) => line.includes('heap could not be read')).length, 1);
  assert.doesNotMatch(host.logs.join('\n'), new RegExp(secret, 'u'));
});

test('a stop during a restart delay cancels the restart', async (t) => {
  const host = await runStandIns(t, [{ name: 'pages', env: { STAND_IN_START: 'throw' } }]);
  await host.reach('pages', 'restarting');
  assert.equal(await host.supervisor.stop(), true);
  const { restarts } = host.supervisor.status().pages!;
  await delay(400);
  assert.deepEqual(host.supervisor.status().pages, { state: 'stopped', ready: false, restarts });
});

test('a function that served long enough starts again from the first delay', async (t) => {
  const delays = async (stableMs: number, state: FunctionState = 'serving', env: Record<string, string> = {}) => {
    const host = await runStandIns(t, [{ name: 'pages', env }], { ...quick, stableMs });
    for (const restarts of [1, 2]) {
      await host.reach('pages', state);
      await delay(400);
      await host.call('pages', '/throw');
      await until(`restart ${restarts}`, () => host.supervisor.status().pages!.restarts === restarts);
    }
    return host.logs.filter((line) => line.includes('restart in')).map((line) => line.replace(/^.*in /u, ''));
  };
  assert.deepEqual(await delays(200), ['100 ms', '100 ms']);
  assert.deepEqual(await delays(60_000), ['100 ms', '300 ms']);
  assert.deepEqual(await delays(200, 'unavailable', { STAND_IN_READY: 'no' }), ['100 ms', '300 ms'], 'answering 503 is not serving');
});

test('a check that throws counts as a miss: it is retried, then the function is restarted, and nothing else breaks', async (t) => {
  let broken = true;
  const host = await runStandIns(t, [{ name: 'pages' }], quick, (target) => {
    if (broken) throw new TypeError('broken check');
    return checkPages(target, 300);
  });
  await host.reach('pages', 'unavailable');
  await until('the restart', () => host.supervisor.status().pages!.restarts === 1);
  broken = false;
  await host.reach('pages', 'serving');
});

test('checks are spaced from the moment of asking, not from the answer', async (t) => {
  const asked: number[] = [];
  await runStandIns(t, [{ name: 'pages' }], { ...quick, checkEveryMs: 300 }, async () => {
    asked.push(performance.now());
    await delay(200);
    return { state: 'serving', ready: true };
  });
  await until('six checks', () => asked.length >= 6);
  const gaps = asked.slice(1).map((at, index) => at - asked[index]!);
  // The other way of counting makes every gap 500 ms or more.
  assert.ok(Math.min(...gaps) < 450 && Math.min(...gaps) > 250, gaps.map(Math.round).join(' '));
});
