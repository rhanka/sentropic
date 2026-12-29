/** C11a — file check: 24 h, one read for many, a visitor who leaves, wrong digest, S3 down, 20 000 files, place back. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { OpenedBlobBody } from '@sentropic/artifacts/content/versioned-ref';
import type { FilesReport } from '../server/app.ts';
import { createFileCheck, type FileCheckDeps } from '../server/v1/file-check.ts';
import { createDownloadPlaces } from '../server/stream.ts';

const hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const page = Buffer.from('<!doctype html><head><title>t</title></head><body>x</body>');
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };

function openedBody(bytes: Uint8Array, gate?: Promise<void>, onCancel?: () => void): OpenedBlobBody {
  let cancelled = false;
  async function* stream() {
    yield bytes.subarray(0, 2);
    if (gate) await gate;
    if (!cancelled) {
      yield bytes.subarray(2, 5);
      yield bytes.subarray(5);
    }
  }
  return { byteLength: bytes.length, stream: stream(), cancel: async () => { cancelled = true; onCancel?.(); } };
}

function harness(contents: Record<string, Buffer>,
  extra: { gate?: Promise<void>; now?: () => number; takePlace?: FileCheckDeps['takePlace'] } = {}) {
  const calls: string[] = [];
  const cancels: string[] = [];
  const check = createFileCheck({
    now: extra.now,
    takePlace: extra.takePlace ?? createDownloadPlaces(),
    open: async (key) => {
      calls.push(key);
      const bytes = contents[key];
      if (!bytes) throw Error('storage down');
      return openedBody(bytes, extra.gate, () => cancels.push(key));
    },
  });
  return { check, calls, cancels };
}

test('24 hours: a checked page keeps its mark until the day passes, then is read again', async () => {
  let now = 1_000_000;
  const { check, calls } = harness({ k: page }, { now: () => now });
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a', html: true };
  const first = await check.check(input);
  assert.ok(first.ok && first.mark, JSON.stringify(first));
  assert.ok(first.mark.find.length >= 1);
  now += 24 * 60 * 60 * 1000 - 1;
  assert.deepEqual(await check.check(input), first);
  assert.equal(calls.length, 1);
  now += 1;
  assert.ok((await check.check(input)).ok);
  assert.equal(calls.length, 2);
});

test('one read for many: a caller who leaves does not stop the read another caller waits for', async () => {
  const gate = deferred();
  const started = deferred();
  const calls: string[] = [];
  const cancels: string[] = [];
  const { check } = createFileCheck({
    takePlace: createDownloadPlaces(),
    open: async (key) => {
      calls.push(key);
      started.resolve();
      return openedBody(page, gate.promise, () => cancels.push(key));
    },
  });
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a', html: true };
  const leaving = new AbortController();
  const first = check.check({ ...input, signal: leaving.signal });
  const second = check.check(input);
  await started.promise;
  assert.equal(calls.length, 1);
  leaving.abort();
  gate.resolve();
  assert.ok((await first).ok);
  assert.ok((await second).ok);
  assert.equal(calls.length, 1);
  assert.deepEqual(cancels, []);

  // Both visitors gone: the shared read stops for the two of them, without waiting for the store.
  const gate2 = deferred();
  const started2 = deferred();
  const cancels2: string[] = [];
  const bothCheck = createFileCheck({
    takePlace: createDownloadPlaces(),
    open: async (key) => { started2.resolve(); return openedBody(page, gate2.promise, () => cancels2.push(key)); },
  });
  const firstGone = new AbortController();
  const secondGone = new AbortController();
  const both = { key: 'k', digest: hex(page), size: page.length, account: 'a', html: true };
  const pending1 = bothCheck.check({ ...both, signal: firstGone.signal });
  const pending2 = bothCheck.check({ ...both, signal: secondGone.signal });
  await started2.promise;
  firstGone.abort();
  secondGone.abort();
  gate2.resolve();
  assert.deepEqual(await pending1, { ok: false, reason: 'left' });
  assert.deepEqual(await pending2, { ok: false, reason: 'left' });
  assert.deepEqual(cancels2, ['k']);
});

test('a sole visitor who leaves stops the read, and nothing is remembered', async () => {
  const gate = deferred();
  const started = deferred();
  const calls: string[] = [];
  const cancels: string[] = [];
  const { check } = createFileCheck({
    takePlace: createDownloadPlaces(),
    open: async (key) => {
      calls.push(key);
      started.resolve();
      return openedBody(page, gate.promise, () => cancels.push(key));
    },
  });
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  const leaving = new AbortController();
  const pending = check.check({ ...input, signal: leaving.signal });
  await started.promise;
  leaving.abort();
  gate.resolve();
  assert.deepEqual(await pending, { ok: false, reason: 'left' });
  assert.deepEqual(cancels, ['k']);
  assert.ok((await check.check(input)).ok);
  assert.equal(calls.length, 2);
});

test('a silent store is cut as storage, gives its place back and is not remembered as damage', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred();
  const started = deferred();
  const cancels: string[] = [];
  let calls = 0;
  let releases = 0;
  const { check } = createFileCheck({
    takePlace: async () => ({ waited: false, release() { releases += 1; } }),
    open: async (key) => { calls += 1; started.resolve(); return openedBody(page, gate.promise, () => cancels.push(key)); },
  });
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  const pending = check.check(input);
  await started.promise;
  await new Promise<void>((done) => setImmediate(done)); // the silence timer is armed
  t.mock.timers.tick(60_000);
  gate.resolve();
  assert.deepEqual(await pending, { ok: false, reason: 'storage' });
  assert.deepEqual(cancels, ['k']);
  assert.equal(releases, 1);
  assert.ok((await check.check(input)).ok);
  assert.equal(calls, 2);
});

test('a store that never answers the open is cut as storage, answers every waiter and gives its place back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let releases = 0;
  const started = deferred();
  const { check } = createFileCheck({
    takePlace: async () => ({ waited: false, release() { releases += 1; } }),
    open: () => { calls += 1; started.resolve(); return new Promise<OpenedBlobBody>(() => undefined); },
  });
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  const first = check.check(input);
  const alsoWaiting = check.check(input);
  await started.promise;
  await new Promise<void>((done) => setImmediate(done)); // the silence timer is armed
  t.mock.timers.tick(60_000);
  assert.deepEqual(await first, { ok: false, reason: 'storage' });
  assert.deepEqual(await alsoWaiting, { ok: false, reason: 'storage' });
  assert.equal(calls, 1);
  assert.equal(releases, 1);
  const retry = check.check(input);
  await new Promise<void>((done) => setImmediate(done));
  t.mock.timers.tick(60_000);
  assert.deepEqual(await retry, { ok: false, reason: 'storage' });
  assert.equal(calls, 2);
  assert.equal(releases, 2);
});

test('a store that never answers the open answers left when the last waiter leaves; a late body is closed and a late failure swallowed', async () => {
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise<void>((done) => setImmediate(done)); };
  {
    let resolveOpen!: (body: OpenedBlobBody) => void;
    const opening = new Promise<OpenedBlobBody>((done) => { resolveOpen = done; });
    const started = deferred();
    const cancels: string[] = [];
    let releases = 0;
    const { check } = createFileCheck({
      takePlace: async () => ({ waited: false, release() { releases += 1; } }),
      open: () => { started.resolve(); return opening; },
    });
    const firstGone = new AbortController();
    const secondGone = new AbortController();
    const pending1 = check.check({ ...input, signal: firstGone.signal });
    const pending2 = check.check({ ...input, signal: secondGone.signal });
    await started.promise;
    firstGone.abort();
    secondGone.abort();
    assert.deepEqual(await pending1, { ok: false, reason: 'left' });
    assert.deepEqual(await pending2, { ok: false, reason: 'left' });
    assert.equal(releases, 1);
    resolveOpen(openedBody(page, undefined, () => cancels.push('k')));
    await settle();
    assert.deepEqual(cancels, ['k']);
  }
  {
    let rejectOpen!: (error: unknown) => void;
    const opening = new Promise<OpenedBlobBody>((_done, reject) => { rejectOpen = reject; });
    const started = deferred();
    let releases = 0;
    const { check } = createFileCheck({
      takePlace: async () => ({ waited: false, release() { releases += 1; } }),
      open: () => { started.resolve(); return opening; },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const leaving = new AbortController();
      const pending = check.check({ ...input, signal: leaving.signal });
      await started.promise;
      leaving.abort();
      assert.deepEqual(await pending, { ok: false, reason: 'left' });
      assert.equal(releases, 1);
      rejectOpen(new Error('late storage failure'));
      await settle();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});

test('wrong content: digest and length failures are kept one minute, then retried', async () => {
  let now = 0;
  const { check, calls } = harness({ k: page, s: page }, { now: () => now });
  const wrong = { key: 'k', digest: hex(Buffer.from('other')), size: page.length, account: 'a' };
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.equal(calls.filter(key => key === 'k').length, 1);
  assert.deepEqual(await check.check({ key: 's', digest: hex(page), size: page.length - 1, account: 'a' }),
    { ok: false, reason: 'digest' });
  now += 60_000;
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.equal(calls.filter(key => key === 'k').length, 2);
});

test('storage down: the failure is not remembered', async () => {
  const { check, calls } = harness({});
  const input = { key: 'missing', digest: hex(page), size: page.length, account: 'a' };
  assert.deepEqual(await check.check(input), { ok: false, reason: 'storage' });
  assert.deepEqual(await check.check(input), { ok: false, reason: 'storage' });
  assert.equal(calls.length, 2);
});

test('the download place is given back on every way out', async () => {
  const counting = () => {
    let releases = 0;
    return { releases: () => releases, takePlace: async () => ({ waited: false, release() { releases += 1; } }) };
  };
  const input = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  {
    const place = counting();
    const { check } = harness({ k: page }, { takePlace: place.takePlace });
    assert.ok((await check.check(input)).ok);
    assert.equal(place.releases(), 1);
  }
  {
    const place = counting();
    const { check } = harness({ k: page }, { takePlace: place.takePlace });
    assert.deepEqual(await check.check({ ...input, digest: hex(Buffer.from('other')) }), { ok: false, reason: 'digest' });
    assert.equal(place.releases(), 1);
  }
  {
    const place = counting();
    const { check } = harness({}, { takePlace: place.takePlace });
    assert.deepEqual(await check.check(input), { ok: false, reason: 'storage' });
    assert.equal(place.releases(), 1);
  }
  {
    const place = counting();
    const gate = deferred();
    const started = deferred();
    const { check } = createFileCheck({
      takePlace: place.takePlace,
      open: async () => { started.resolve(); return openedBody(page, gate.promise); },
    });
    const leaving = new AbortController();
    const pending = check.check({ ...input, signal: leaving.signal });
    await started.promise;
    leaving.abort();
    gate.resolve();
    assert.deepEqual(await pending, { ok: false, reason: 'left' });
    assert.equal(place.releases(), 1);
  }
  {
    const { check, calls } = harness({ k: page }, { takePlace: async () => undefined });
    assert.deepEqual(await check.check(input), { ok: false, reason: 'busy' });
    assert.equal(calls.length, 0);
  }
});

test('the same bytes opened first as text, then as a page, are read again for the mark', async () => {
  const { check, calls } = harness({ k: page });
  const asText = { key: 'k', digest: hex(page), size: page.length, account: 'a' };
  assert.deepEqual(await check.check(asText), { ok: true });
  const asPage = await check.check({ ...asText, html: true });
  assert.ok(asPage.ok && asPage.mark, JSON.stringify(asPage));
  assert.equal(calls.length, 2);
  assert.deepEqual(await check.check(asText), { ok: true });
  assert.equal(calls.length, 2);
});

test('a wrong digest is reported once per file and day', async () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let now = DAY_MS * 20_000;
  const events: FilesReport[] = [];
  let calls = 0;
  const { check } = createFileCheck({
    now: () => now, report: (event) => events.push(event), takePlace: createDownloadPlaces(),
    open: async () => { calls += 1; return openedBody(page); },
  });
  const wrong = { key: 'k', digest: hex(Buffer.from('other')), size: page.length, account: 'a' };
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.deepEqual(events, [{ kind: 'digest', digest: wrong.digest.slice(0, 12) }]);
  now += 60_000;
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.equal(calls, 2);
  assert.equal(events.length, 1);
  now += DAY_MS;
  assert.deepEqual(await check.check(wrong), { ok: false, reason: 'digest' });
  assert.equal(events.length, 2);
});

test('20 000 files at most: the oldest checked file is read again', async () => {
  let calls = 0;
  const empty = Buffer.alloc(0);
  const { check } = createFileCheck({ takePlace: createDownloadPlaces(), open: async () => { calls += 1; return openedBody(empty); } });
  const input = (i: number) => ({ key: 'k' + i, digest: hex(empty), size: 0, account: 'a' });
  for (let i = 0; i <= 20_000; i++) assert.ok((await check.check(input(i))).ok);
  assert.equal(calls, 20_001);
  assert.ok((await check.check(input(20_000))).ok);
  assert.equal(calls, 20_001);
  assert.ok((await check.check(input(0))).ok);
  assert.equal(calls, 20_002);
});
