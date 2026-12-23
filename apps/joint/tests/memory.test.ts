// What the host does, and does not do, when a function fills its memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { memoryMarginMb } from '../src/config.ts';
import { defaultTimings } from '../src/supervisor.ts';
import { quick, runStandIns, until } from './fixtures/host.ts';

/** The limits of production. */
const functions = [{ name: 'pages', memoryMb: 448 }, { name: 'remote', memoryMb: 256 }];
/** `make test-joint JOINT_FILLS=50` changes how many times each function is filled. */
const fills = Number(process.env.JOINT_FILLS || 20);

function fillAgainAndAgain(t: TestContext, name: string, other: string, load = '') {
  const { status, signal, stdout, stderr } = spawnSync(process.execPath,
    [fileURLToPath(new URL('./fixtures/slow-fill.ts', import.meta.url)), name, other, String(fills), load], { encoding: 'utf8' });
  const ended = Date.now();
  const reads = [...stdout.matchAll(/^read (\d+) (\d+) (\d+)$/gmu)].slice(-4)
    .map(([, thread, held, at]) => `thread ${thread} ${held} MB, ${ended - Number(at)} ms before the end`);
  assert.equal(status, 0, [
    `exit code ${status}, signal ${signal}, in fill ${stdout.match(/^fill \d+$/gmu)?.at(-1)?.slice(5)} of ${fills}`,
    `last readings: ${reads.join('; ')}`, stderr.trim().slice(0, 3_000),
  ].join('\n'));
  const held = [...stdout.matchAll(/ holds (\d+) MB of heap/gu)].map(([, megabytes]) => megabytes);
  t.diagnostic(`${name}: MB held when cut: ${held.join(' ')}`);
  assert.equal(held.length, fills, 'each time the supervisor cut it, before its limit');
}

for (const [name, other] of [['pages', 'remote'], ['remote', 'pages']] as const) {
  test(`${name} fills its memory little by little ${fills} times: it is cut each time, and ${other} stays`,
    (t) => { fillAgainAndAgain(t, name, other); });
  test(`the same for ${name} while every processor is busy`, (t) => { fillAgainAndAgain(t, name, other, 'busy'); });
}

test('a function cut for its memory again and again waits longer each time, and the status says why', { timeout: 60_000 }, async (t) => {
  const host = await runStandIns(t, functions, { ...quick, stableMs: 60_000, silenceMs: 60_000 });
  for (const restarts of [1, 2, 3, 4]) {
    await host.reach('pages', 'serving');
    await host.call('pages', '/fill');
    await until(`restart ${restarts}`, () => host.supervisor.status().pages!.restarts === restarts, 20_000);
    assert.deepEqual([host.state('pages'), host.supervisor.status().pages!.ready], ['restarting', false]);
    await host.reach('pages', 'serving');
    assert.equal(host.supervisor.status().pages!.lastRestart, 'memory');
  }
  assert.deepEqual(host.logs.flatMap((line) => /restart in (\d+) ms/u.exec(line)?.[1] ?? []), ['100', '300', '600', '600']);
});

test('a function that holds a lot of memory and throws away much more is left alone', { timeout: 60_000 }, async (t) => {
  const host = await runStandIns(t, functions, { ...quick, silenceMs: 60_000 });
  for (const name of ['pages', 'remote']) await host.reach(name, 'serving');
  for (const name of ['pages', 'remote']) await host.call(name, '/churn');
  await delay(8_000);
  assert.deepEqual(['pages', 'remote'].map((name) => host.supervisor.status()[name]!.restarts), [0, 0], host.logs.join('\n'));
});

// Not contained: one allocation above the limit leaves no time to act, and V8 ends the process.
// The pod then starts again, with both functions. The exit code must say that it failed.
test('a function that fills its memory in one go ends the whole process, with a failure code', { timeout: 60_000 }, () => {
  const { status, signal, stderr } = spawnSync(process.execPath,
    [fileURLToPath(new URL('./fixtures/sudden-fill.ts', import.meta.url))], { encoding: 'utf8', timeout: 50_000 });
  assert.deepEqual([status, signal], [null, 'SIGABRT'], stderr);
  assert.match(stderr, /FATAL ERROR: .*heap out of memory/u);
});

test('the heap is read every 50 ms: the margin under the limit was measured with that', () => {
  assert.deepEqual([defaultTimings.heapEveryMs, memoryMarginMb], [50, 64]);
});
