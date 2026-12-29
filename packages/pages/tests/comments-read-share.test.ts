import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReadShare } from '../server/comments/read-share.ts';
import { createReadGate } from '../server/comments/read-gate.ts';
const turn = () => new Promise<void>((resolve) => setImmediate(resolve)); // one loop turn, no timer waited on
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error?: unknown) => void;
  return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject };
}
/** Fake store read: records the value at invocation, then waits for this test to release it. */
function fakeStore(value: () => string) {
  const seen: string[] = [], gates: Array<ReturnType<typeof deferred<Response>>> = [];
  let runs = 0;
  const work = async (_signal: AbortSignal, begin: () => void) => { begin(); runs += 1; seen.push(value()); const gate = deferred<Response>(); gates.push(gate); return gate.promise; };
  return { seen, gates, work, runs: () => runs };
}
test('ten same-key members run twice; a started generation is never joined; every waiter reads the whole body', async () => {
  const share = createReadShare(), store = fakeStore(() => 'x'), first = share.run('k', undefined, store.work);
  await turn(); assert.equal(store.runs(), 1);
  const rest = Array.from({ length: 9 }, () => share.run('k', undefined, store.work));
  await turn(); assert.equal(store.runs(), 1, 'arrived after the start, they wait for the next generation');
  store.gates[0].resolve(Response.json({ value: 1 }));
  assert.deepEqual(await (await first).json(), { value: 1 });
  await turn(); assert.equal(store.runs(), 2, 'one shared next generation for the nine');
  store.gates[1].resolve(Response.json({ value: 1 }));
  for (const body of await Promise.all(rest)) assert.deepEqual(await body.json(), { value: 1 });
  assert.equal(share.size, 0, 'nothing is kept after settling');
  const again = share.run('k', undefined, store.work);
  await turn(); store.gates[2].resolve(Response.json({ value: 2 }));
  assert.deepEqual(await (await again).json(), { value: 2 });
  assert.equal(store.runs(), 3, 'after settling the next read is a new generation'); assert.equal(share.size, 0);
});
test('a write after arrival but before the start is read; a started generation is not joined', async () => {
  const share = createReadShare();
  let stored = 'old';
  const store = fakeStore(() => stored), leader = share.run('k', undefined, store.work);
  stored = 'written before the start';
  await turn();
  const late = share.run('k', undefined, store.work);
  stored = 'written before the next start';
  await turn(); assert.equal(store.runs(), 1, 'the late member did not join the started generation');
  store.gates[0].resolve(Response.json({ value: store.seen[0] }));
  assert.deepEqual(await (await leader).json(), { value: 'written before the start' });
  await turn(); assert.deepEqual(store.seen, ['written before the start', 'written before the next start']);
  store.gates[1].resolve(Response.json({ value: store.seen[1] }));
  assert.deepEqual(await (await late).json(), { value: 'written before the next start' });
});
test('one member leaving does not stop the others; the generation aborts only when all have left', async () => {
  const share = createReadShare(), signals: AbortSignal[] = [], gate = deferred<Response>();
  const work = async (signal: AbortSignal) => { signals.push(signal); return gate.promise; };
  const leader = share.run('k', undefined, work), gone = new AbortController(), joiner = share.run('k', gone.signal, work);
  await turn(); assert.equal(signals.length, 1, 'same burst, one pending generation');
  gone.abort(); await assert.rejects(joiner, { name: 'AbortError' });
  assert.equal(signals[0].aborted, false, 'the leader is still there');
  gate.resolve(Response.json({ value: 1 }));
  assert.deepEqual(await (await leader).json(), { value: 1 });
  const other = createReadShare(), first = new AbortController(), second = new AbortController(), held = deferred<Response>();
  let composite: AbortSignal | undefined;
  const heldWork = async (signal: AbortSignal) => { composite = signal; return held.promise; };
  const a = other.run('k', first.signal, heldWork), b = other.run('k', second.signal, heldWork);
  await turn(); first.abort(); assert.equal(composite?.aborted, false, 'one member left, the other remains');
  second.abort(); assert.equal(composite?.aborted, true, 'every member has left');
  held.resolve(Response.json({ value: 1 }));
  await Promise.allSettled([a, b]); assert.equal(other.size, 0);
});
test('a failed generation rejects every waiter and is gone afterwards', async () => {
  const share = createReadShare(), failure = new Error('store down'), gate = deferred<Response>();
  const leader = share.run('k', undefined, async () => gate.promise), joiner = share.run('k', undefined, async () => gate.promise);
  await turn(); gate.reject(failure);
  await assert.rejects(leader, (error: unknown) => error === failure);
  await assert.rejects(joiner, (error: unknown) => error === failure);
  assert.equal(share.size, 0);
});
test('when every member leaves a read that never ends, the same key reads at once', async () => {
  const share = createReadShare(), first = new AbortController(), second = new AbortController();
  let composite: AbortSignal | undefined;
  const leader = share.run('k', first.signal, async (signal) => { composite = signal; return new Promise<Response>(() => {}); });
  const joiner = share.run('k', second.signal, async () => new Promise<Response>(() => {}));
  await turn();
  first.abort(); second.abort();
  await assert.rejects(joiner, { name: 'AbortError' });
  assert.equal(composite?.aborted, true);
  assert.equal(share.size, 0, 'the lost generation is forgotten when its last member leaves');
  void leader;
  const store = fakeStore(() => 'fresh');
  const next = share.run('k', undefined, store.work);
  await turn();
  assert.equal(store.runs(), 1, 'a reload reads at once instead of waiting for the lost read');
  store.gates[0].resolve(Response.json({ value: 2 }));
  assert.deepEqual(await (await next).json(), { value: 2 });
  assert.equal(share.size, 0);
});
test('a request that is already over does not read the store', async () => {
  const share = createReadShare(), store = fakeStore(() => 'x');
  const gone = share.run('k', AbortSignal.abort(), store.work);
  await turn();
  assert.equal(store.runs(), 0, 'the store was not read for nobody');
  await assert.rejects(gone, { name: 'AbortError' });
  assert.equal(share.size, 0);
});
test('gate full: a request queued there is joined after a write, in one store run both see', async () => {
  const share = createReadShare(), gate = createReadGate(1), heldGate = deferred<number>();
  let stored = 'old';
  const store = fakeStore(() => stored);
  const work = (signal: AbortSignal, begin: () => void) => gate.run(() => store.work(signal, begin), signal);
  const filler = gate.run(() => heldGate.promise);
  await turn();
  const leader = share.run('k', undefined, work);
  await turn(); await turn();
  assert.equal(store.runs(), 0, 'queued at the gate: no store work has begun');
  stored = 'written while queued';
  const second = share.run('k', undefined, work);
  await turn(); await turn();
  assert.equal(store.runs(), 0, 'the second request joined the queued generation');
  heldGate.resolve(0);
  assert.equal(await filler, 0);
  await turn(); await turn();
  assert.equal(store.runs(), 1);
  assert.deepEqual(store.seen, ['written while queued']);
  store.gates[0].resolve(Response.json({ value: store.seen[0] }));
  assert.deepEqual(await (await leader).json(), { value: 'written while queued' });
  assert.deepEqual(await (await second).json(), { value: 'written while queued' });
  assert.equal(store.runs(), 1, 'one store run answered both');
  assert.equal(share.size, 0);
});
