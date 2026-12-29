import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReadGate } from '../server/comments/read-gate.ts';
import { noteFailure, retryRead } from '../server/comments/read-retry.ts';
const turn = () => new Promise<void>((resolve) => setImmediate(resolve)); // one loop turn, no timer waited on
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error?: unknown) => void;
  return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject };
}
/** Controlled work: records its start order and how many are inside, then waits for release. */
function controlled(count: number) {
  const started: number[] = [], gates = Array.from({ length: count }, () => deferred<number>());
  let inside = 0, most = 0;
  const work = (n: number) => async () => {
    started.push(n); inside += 1; most = Math.max(most, inside);
    try { return await gates[n].promise; } finally { inside -= 1; }
  };
  return { started, gates, work, most: () => most };
}
test('at most three inside, in arrival order', async () => {
  const gate = createReadGate(), held = controlled(10);
  const runs = Array.from({ length: 10 }, (_, n) => gate.run(held.work(n)));
  await turn();
  assert.deepEqual(held.started, [0, 1, 2]); assert.equal(gate.running, 3); assert.equal(gate.queued, 7);
  assert.equal(gate.idle(), false);
  for (let n = 0; n < 10; n += 1) {
    held.gates[n].resolve(n);
    await turn();
    assert.ok(held.most() <= 3, `most inside after releasing ${n}`);
    assert.deepEqual(held.started, Array.from({ length: Math.min(10, n + 4) }, (_, k) => k));
  }
  assert.deepEqual(await Promise.all(runs), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(gate.idle(), true);
});
test('aborting while queued drops the call and keeps the order of the rest', async () => {
  const gate = createReadGate(), held = controlled(5), gone = new AbortController();
  const runs = [0, 1, 2].map((n) => gate.run(held.work(n)));
  const dropped = gate.run(held.work(3), gone.signal), last = gate.run(held.work(4));
  await turn(); assert.equal(gate.queued, 2);
  gone.abort();
  await assert.rejects(dropped, { name: 'AbortError' });
  assert.equal(gate.queued, 1);
  held.gates[0].resolve(0);
  await turn();
  assert.deepEqual(held.started, [0, 1, 2, 4], 'the dropped call never runs, the next in line does');
  for (const n of [1, 2, 4]) held.gates[n].resolve(n);
  assert.deepEqual(await Promise.all(runs), [0, 1, 2]); assert.equal(await last, 4);
  assert.equal(gate.idle(), true);
});
test('a place is held past an abort until the work settles, and a failure frees it', async () => {
  const gate = createReadGate(), held = controlled(4), caller = new AbortController();
  const first = gate.run(held.work(0), caller.signal);
  let settled = false;
  void first.then(() => { settled = true; }, () => { settled = true; });
  const rest = [gate.run(held.work(1)), gate.run(held.work(2)), gate.run(held.work(3))];
  await turn();
  assert.deepEqual(held.started, [0, 1, 2]); assert.equal(gate.queued, 1);
  caller.abort();
  await turn();
  assert.equal(settled, false, 'the caller of a running read is answered when the work settles');
  assert.deepEqual(held.started, [0, 1, 2], 'the place is still held, the queued read has not started');
  const failure = new Error('store down');
  held.gates[0].reject(failure);
  await assert.rejects(first, (error: unknown) => error === failure);
  await turn();
  assert.deepEqual(held.started, [0, 1, 2, 3], 'the failure freed the place at once');
  for (const n of [1, 2, 3]) held.gates[n].resolve(n);
  assert.deepEqual(await Promise.all(rest), [1, 2, 3]);
  assert.equal(gate.idle(), true);
});
test('a failed read under load is not made again while the gate is busy, and is when it is idle', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const gate = createReadGate(1), held = controlled(1), noWait = async () => undefined;
  const holder = gate.run(held.work(0));
  await turn();
  const cancelled = () => Object.assign(new Error('cancelled'), { code: '57014' });
  let runs = 0;
  const always = async () => { runs += 1;
    try { return await noteFailure<Response>(async () => { throw cancelled(); }); }
    catch { return Response.json({ code: 'incomplete' }, { status: 503 }); } };
  assert.equal((await retryRead(always, undefined, undefined, () => gate.idle(), noWait)).status, 503);
  assert.equal(runs, 1, 'the gate is busy with the holder: no second attempt');
  held.gates[0].resolve(0);
  assert.equal(await holder, 0);
  let again = 0;
  const flaky = async () => { again += 1;
    try { return await noteFailure<Response>(async () => {
      if (again === 1) throw cancelled();
      return Response.json({ ok: true });
    }); } catch { return Response.json({ code: 'incomplete' }, { status: 503 }); } };
  assert.equal((await retryRead(flaky, undefined, undefined, () => gate.idle(), noWait)).status, 200);
  assert.equal(again, 2, 'the gate is idle again: the read is made once more');
});
test('a lost read gives its place back once, and its late settle frees nothing again', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const gate = createReadGate(1, 50), held = controlled(3);
  const lost = gate.run(held.work(0)), second = gate.run(held.work(1)), third = gate.run(held.work(2));
  for (let n = 0; n < 500 && !held.started.includes(1); n += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(held.started, [0, 1], 'the queued read started when the lost one was given back');
  assert.equal(gate.running, 1);
  assert.ok(held.most() <= 2, 'inside never exceeds the limit by more than the one lost read');
  assert.ok(log.mock.calls.some(({ arguments: [line] }) => String(line).includes('comments_read_place_overdue')));
  held.gates[0].resolve(0);
  assert.equal(await lost, 0, 'the lost work itself still answers when it finally settles');
  await turn();
  assert.deepEqual(held.started, [0, 1], 'its late settle did not free a second place');
  assert.equal(gate.running, 1, 'the count stays at the place still held, never below zero');
  held.gates[1].resolve(1);
  assert.equal(await second, 1);
  await turn();
  assert.deepEqual(held.started, [0, 1, 2]);
  assert.equal(gate.running, 1);
  held.gates[2].resolve(2);
  assert.equal(await third, 2);
  assert.equal(gate.running, 0);
  assert.equal(gate.idle(), true);
});
