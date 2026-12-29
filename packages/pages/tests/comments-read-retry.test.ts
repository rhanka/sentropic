import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteFailure, noteWait, retryRead, withinReadTime } from '../server/comments/read-retry.ts';

const failure = (code?: string) => Object.assign(new Error('Ada wrote: secret'), code && { code });
/** A read that fails with each error in turn, then answers. */
function readOf(...errors: Error[]) {
  let runs = 0;
  return { runs: () => runs, read: async () => {
    const error = errors[runs];
    runs += 1;
    if (!error) return Response.json({ ok: true });
    // The router of the store hides the error behind this answer.
    try { return await noteFailure<Response>(async () => { throw error; }); } catch { return Response.json({ code: 'incomplete' }, { status: 503 }); }
  } };
}

test('a read that fails for a passing reason is made again, three times in all', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  for (const code of ['40001', '40P01', '55P03', '57014', '25P03']) {
    const twice = readOf(failure(code), failure(code));
    assert.equal((await retryRead(twice.read)).status, 200, code);
    assert.equal(twice.runs(), 3);
  }
  const outOfTime = readOf(Object.assign(new Error('Postgres storage timeout'), { code: 'unavailable', condition: 'timeout' }));
  assert.equal((await retryRead(outOfTime.read)).status, 200);
  assert.equal(log.mock.callCount(), 0);
  const always = readOf(...Array.from({ length: 9 }, () => failure('40001')));
  assert.equal((await retryRead(always.read)).status, 503);
  assert.equal(always.runs(), 3);
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)), [
    { event: 'comments_read_failed', attempts: 3, errorClass: 'Error', sqlState: '40001', condition: null }]);
});

test('another failure is not made again; its class and SQLSTATE are logged, never its text', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  for (const error of [failure('42501'), failure('23505'), failure()]) {
    const once = readOf(error);
    assert.equal((await retryRead(once.read)).status, 503);
    assert.equal(once.runs(), 1);
  }
  assert.equal(log.mock.callCount(), 3);
  assert.ok(log.mock.calls.every(({ arguments: [line] }) => !/secret|Ada/.test(line)));
  assert.equal((await retryRead(async () => Response.json({ code: 'denied' }, { status: 403 }))).status, 403);
  const gone = readOf(failure('40001'));
  assert.equal((await retryRead(gone.read, AbortSignal.abort())).status, 503);
  assert.equal(gone.runs(), 0, 'nobody waits for it');
});

test('no retry starts when it would hardly have time to answer', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const [seconds, runs] of [[2.8, 2], [3.1, 1]]) {
    const read = readOf(failure('40001'));
    const arrived = performance.now() - seconds * 1000;
    assert.equal((await retryRead(read.read, undefined, arrived)).status, runs === 2 ? 200 : 503);
    assert.equal(read.runs(), runs, `${seconds} s after the request`);
  }
});

test('a read that is stuck is answered when its time is over', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const start = performance.now();
  let given: AbortSignal | undefined;
  const stuck = (signal: AbortSignal) => { given = signal; return new Promise<Response>(() => {}); };
  assert.equal((await withinReadTime(start, stuck, 100)).status, 503);
  assert.ok(performance.now() - start < 1000);
  assert.equal(given?.aborted, true, 'nothing else is read');
  assert.equal(log.mock.callCount(), 1);
  // The time already spent since the request arrived counts.
  const late = performance.now();
  assert.equal((await withinReadTime(late - 4000, stuck)).status, 503);
  assert.ok(performance.now() - late < 1000);
  assert.equal((await withinReadTime(late, async () => new Response())).status, 200);
});

test('a read stopped by its time logs the cause it noted, not null', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const lines = () => log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  const noted = (signal?: AbortSignal) => retryRead(async () => {
    try { return await noteFailure<Response>(async () => { throw failure('57014'); }); }
    catch { return new Promise<Response>(() => {}); }
  }, signal);
  // Arrived long ago: the stop fires as soon as the noted cause is there, with no waiting.
  const arrived = performance.now() - 60_000;
  assert.equal((await withinReadTime(arrived, noted, 100)).status, 503);
  assert.deepEqual(lines(), [{ event: 'comments_read_failed', attempts: null, errorClass: 'Error', sqlState: '57014', condition: null }]);
  log.mock.resetCalls();
  assert.equal((await withinReadTime(arrived, async () => new Promise<Response>(() => {}), 100)).status, 503);
  assert.deepEqual(lines(), [{ event: 'comments_read_failed', attempts: null, errorClass: 'ReadTimeout', sqlState: null, condition: null }]);
});

test('under load a passing failure is answered at once; idle it is made again', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const noWait = async () => undefined;
  const busy = readOf(failure('57014'), failure('57014'), failure('57014'));
  assert.equal((await retryRead(busy.read, undefined, undefined, () => false, noWait)).status, 503);
  assert.equal(busy.runs(), 1, 'the gate is busy: a timeout under load adds no read');
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)), [
    { event: 'comments_read_failed', attempts: 1, errorClass: 'Error', sqlState: '57014', condition: null }]);
  const idle = readOf(failure('57014'));
  assert.equal((await retryRead(idle.read, undefined, undefined, () => true, noWait)).status, 200);
  assert.equal(idle.runs(), 2, 'the gate is idle: the isolated stall is made again');
});

test('a second attempt that never ends still logs the first attempt cause', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  let runs = 0;
  const read = (signal?: AbortSignal) => retryRead(async () => {
    runs += 1;
    if (runs === 1) {
      try { return await noteFailure<Response>(async () => { throw failure('57014'); }); }
      catch { return Response.json({ code: 'incomplete' }, { status: 503 }); }
    }
    return new Promise<Response>(() => {});
  }, signal, undefined, undefined, async () => undefined);
  const arrived = performance.now() - 60_000;
  assert.equal((await withinReadTime(arrived, read, 100)).status, 503);
  assert.equal(runs, 2, 'the first attempt was cancelled, the second never ends');
  assert.deepEqual(log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)), [
    { event: 'comments_read_failed', attempts: null, errorClass: 'Error', sqlState: '57014', condition: null }]);
});

test('a read stopped while waiting logs what it waited for; its noted cause still wins', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const lines = () => log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line));
  const arrived = performance.now() - 60_000;
  const stopped = async (wait?: string, error?: Error) => {
    assert.equal((await withinReadTime(arrived, async () => {
      if (error) { try { await noteFailure(async () => { throw error; }); } catch { /* the cause is noted below */ } }
      noteWait(wait);
      return new Promise<Response>(() => {});
    }, 100)).status, 503);
  };
  await stopped('gate');
  await stopped('shared');
  await stopped();
  await stopped('gate', Object.assign(new Error('slow'), { condition: 'timeout' }));
  assert.deepEqual(lines(), [
    { event: 'comments_read_failed', attempts: null, errorClass: 'ReadTimeout', sqlState: null, condition: 'gate' },
    { event: 'comments_read_failed', attempts: null, errorClass: 'ReadTimeout', sqlState: null, condition: 'shared' },
    { event: 'comments_read_failed', attempts: null, errorClass: 'ReadTimeout', sqlState: null, condition: null },
    { event: 'comments_read_failed', attempts: null, errorClass: 'Error', sqlState: null, condition: 'timeout' }]);
});

test('under load a contention failure is made again, a timeout is not', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const noWait = async () => undefined, busy = () => false;
  for (const error of [failure('40001'), failure('40P01'), Object.assign(new Error('contended'), { condition: 'contention' })]) {
    const read = readOf(error);
    assert.equal((await retryRead(read.read, undefined, undefined, busy, noWait)).status, 200, error.message);
    assert.equal(read.runs(), 2, 'made again under load: contention needs another transaction there');
  }
  const timedOut = readOf(failure('57014'), failure('57014'));
  assert.equal((await retryRead(timedOut.read, undefined, undefined, busy, noWait)).status, 503);
  assert.equal(timedOut.runs(), 1, 'a timeout under load still adds no read');
});
