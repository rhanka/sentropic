// Shared K5 generation corpus (L3a v4.1 frozen §8.3, §12.2; plan/09 L3b-S): the kernel over the
// test-only reference here, real SQLite (S2g) and Postgres (P2g) later. All operations awaited.


import assert from 'node:assert/strict';
import { expectCode, type Awaitable } from './atomic-corpus.js';
import { isStorageError } from '../../src/storage/errors.js';

/** The pin refusal stays a `denied` storage error and carries its typed reason. */
export const expectReason = async (operation: () => unknown, reason: string, message: string): Promise<void> => {
  try {
    await operation();
  } catch (error) {
    assert.ok(isStorageError(error), message);
    assert.equal(error.code, 'denied', message);
    assert.equal((error as { readonly reason?: string }).reason, reason, message);
    return;
  }
  assert.fail(`${message}: expected a refusal with reason ${reason}, but the operation succeeded`);
};

export interface GenerationBaseShape { readonly generation: string | null; readonly pointerVersion: number }
export interface GenerationHandleShape { readonly view: string; readonly generation: string; readonly base: GenerationBaseShape }
export interface GenerationInputShape { readonly records?: Readonly<Record<string, string>>; readonly projections?: Readonly<Record<string, string>> }
export interface GenerationReceiptShape { readonly receipt: string; readonly view: string; readonly generation: string; readonly pointerVersion: number }
export interface GenerationPinShape { readonly pin: string; readonly generations: Readonly<Record<string, string | null>>; readonly expiresAt: string }

export interface GenerationTarget {
  begin(view: string): Awaitable<GenerationHandleShape>;
  stage(handle: GenerationHandleShape, input: GenerationInputShape): Awaitable<void>;
  sealStep(handle: GenerationHandleShape, budget: number): Awaitable<{ readonly state: string; readonly remaining: number }>;
  publish(handle: GenerationHandleShape, input: { readonly metadata: string }): Awaitable<GenerationReceiptShape>;
  abort(handle: GenerationHandleShape): Awaitable<void>;
  rebase(handle: GenerationHandleShape): Awaitable<GenerationHandleShape>;
  state(view: string, generation: string): Awaitable<string | null>;
  pointer(view: string): Awaitable<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }>;
  readRecord(view: string, key: string): Awaitable<string | null>;
  readProjection(view: string, key: string): Awaitable<string | null>;
  receipt(view: string, generation: string): Awaitable<GenerationReceiptShape | null>;
  journal(view: string): Awaitable<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]>;
  pin(views: readonly string[], ttlMs: number): Awaitable<GenerationPinShape>;
  readPinned(pin: GenerationPinShape, view: string, key: string): Awaitable<string | null>;
  release(pin: GenerationPinShape): Awaitable<void>;
  dispose(view: string): Awaitable<readonly string[]>;
}

export interface GenerationFixture {
  capability(profile: 'generations-v1' | 'leased-snapshots-v1'): unknown;
  open(): GenerationTarget;
  advance(ms: number): void;
  failNextCommit(): void;
  /** Test seam: drop a generation row, so a live pin names a generation the store no longer retains. */
  dropGeneration(generation: string): void;
}

export const sealAll = async (g: GenerationTarget, handle: GenerationHandleShape): Promise<number> => {
  for (let steps = 1; steps <= 64; steps++) {
    if ((await g.sealStep(handle, 1)).state === 'sealed') return steps;
  }
  return assert.fail('sealing did not converge in bounded steps');
};

const publishNew = async (g: GenerationTarget, view: string, records: Record<string, string>, metadata: string): Promise<GenerationHandleShape> => {
  const handle = await g.begin(view);
  await g.stage(handle, { records });
  await sealAll(g, handle);
  await g.publish(handle, { metadata });
  return handle;
};

export const beginCapturesBaseCase = async (f: GenerationFixture): Promise<void> => {
  f.capability('generations-v1');
  const g = f.open();
  const first = await g.begin('view-a');
  const second = await g.begin('view-a');
  assert.deepEqual({ ...first.base }, { generation: null, pointerVersion: 0 }, 'begin captures the empty base');
  assert.notEqual(first.generation, second.generation, 'the kernel issues a distinct identity per begin');
  await g.stage(first, { records: { a: '1' } });
  await sealAll(g, first);
  await g.publish(first, { metadata: 'm0' });
  assert.deepEqual({ ...(await g.pointer('view-a')) }, { generation: first.generation, version: 1, metadata: 'm0' });
  assert.ok(Object.isFrozen(second) && Object.isFrozen(second.base), 'the captured base is frozen');
  assert.throws(() => { (second.base as { pointerVersion: number }).pointerVersion = 1; }, TypeError);
  await g.stage(second, { records: { b: '2' } });
  await sealAll(g, second);
  const forged = { ...second, base: { generation: first.generation, pointerVersion: 1 } };
  await expectCode(() => g.publish(forged, { metadata: 'forged' }), 'invalid-command', 'a caller-refreshed base is refused');
  await expectCode(() => g.publish(second, { metadata: 'stale' }), 'cas-conflict', 'the captured base still governs publication');
  const third = await g.begin('view-a');
  assert.deepEqual({ ...third.base }, { generation: first.generation, pointerVersion: 1 }, 'begin captures generation and pointer version');
  await expectCode(() => g.stage({ ...third, generation: 'gen-caller-chosen' }, { records: { c: '3' } }), 'not-found', 'a caller-chosen generation id is not a storage capability');
};

export const staleBaseRaceCase = async (f: GenerationFixture): Promise<void> => {
  f.capability('generations-v1');
  const g = f.open();
  await publishNew(g, 'view-r', { 'ref:main': 'c0', 'commit:c0': 'old' }, 'G0');
  const historical = await g.begin('view-r');
  const hot = await g.begin('view-r');
  assert.deepEqual({ ...historical.base }, { ...hot.base }, 'both begin at G0');
  await g.stage(historical, { records: { 'commit:c-1': 'history', 'ref:main': 'c-stale', 'commit:c0': 'old-revalidated' } });
  await sealAll(g, historical);
  await g.stage(hot, { records: { 'ref:main': 'c1', 'commit:c1': 'new' } });
  await sealAll(g, hot);
  await g.publish(hot, { metadata: 'G1' });
  await expectCode(() => g.publish(historical, { metadata: 'H' }), 'cas-conflict', 'historical publication against G0 fails after G1');
  assert.equal((await g.pointer('view-r')).generation, hot.generation);
  const rebased = await g.rebase(historical);
  assert.notEqual(rebased.generation, historical.generation, 'a rebase issues a new generation');
  assert.deepEqual({ ...rebased.base }, { generation: hot.generation, pointerVersion: 2 }, 'the rebase captures G1');
  assert.equal(await g.state('view-r', historical.generation), 'aborted');
  await sealAll(g, rebased);
  await g.publish(rebased, { metadata: 'G2' });
  assert.equal(await g.readRecord('view-r', 'ref:main'), 'c1', 'the newer G1 observation is kept');
  assert.equal(await g.readRecord('view-r', 'commit:c1'), 'new');
  assert.equal(await g.readRecord('view-r', 'commit:c-1'), 'history', 'historical input survives the rebase');
  assert.equal(await g.readRecord('view-r', 'commit:c0'), 'old-revalidated', 'historical input still updates keys G1 did not observe');
  assert.equal(await g.state('view-r', hot.generation), 'superseded');
};

const visible = async (g: GenerationTarget, view: string, generation: string): Promise<unknown> => {
  const receipt = await g.receipt(view, generation);
  return {
    pointer: { ...(await g.pointer(view)) },
    record: await g.readRecord(view, 'ref:main'),
    projection: await g.readProjection(view, 'summary'),
    receipt: receipt && { ...receipt },
    journal: (await g.journal(view)).map((entry) => `${entry.pointerVersion}:${entry.generation}:${entry.receipt}`),
  };
};

export const sealPublishAtomicCase = async (f: GenerationFixture): Promise<void> => {
  f.capability('generations-v1');
  const g = f.open();
  const g0 = await publishNew(g, 'view-s', { 'ref:main': 'c0' }, 'meta-0');
  const g0Receipt = await g.receipt('view-s', g0.generation);
  const next = await g.begin('view-s');
  await g.stage(next, { records: { 'ref:main': 'c1', 'commit:c1': 'x' }, projections: { summary: 'two' } });
  assert.deepEqual({ ...(await g.sealStep(next, 1)) }, { state: 'sealing', remaining: 2 }, 'sealing validates through bounded steps');
  await expectCode(() => g.stage(next, { records: { late: 'y' } }), 'invalid-command', 'sealing freezes input');
  await expectCode(() => g.publish(next, { metadata: 'early' }), 'invalid-command', 'an unsealed generation does not publish');
  assert.equal(await sealAll(g, next), 2, 'the remaining entries seal in bounded steps');
  const before = await visible(g, 'view-s', next.generation);
  assert.deepEqual(before, {
    pointer: { generation: g0.generation, version: 1, metadata: 'meta-0' }, record: 'c0', projection: null, receipt: null,
    journal: [`1:${g0.generation}:${g0Receipt?.receipt}`],
  }, 'nothing staged or sealed is visible before publication');
  f.failNextCommit();
  await expectCode(() => g.publish(next, { metadata: 'meta-1' }), 'unavailable', 'the interrupted publication fails');
  assert.deepEqual(await visible(g, 'view-s', next.generation), before, 'an interrupted publication changes nothing');
  assert.equal(await g.state('view-s', next.generation), 'sealed');
  const receipt = await g.publish(next, { metadata: 'meta-1' });
  assert.deepEqual(await visible(g, 'view-s', next.generation), {
    pointer: { generation: next.generation, version: 2, metadata: 'meta-1' }, record: 'c1', projection: 'two', receipt: { ...receipt },
    journal: [`1:${g0.generation}:${g0Receipt?.receipt}`, `2:${next.generation}:${receipt.receipt}`],
  }, 'publication changes pointer, metadata, projections, receipt and journal together');
  assert.equal(await g.state('view-s', g0.generation), 'superseded');
};

export const leasedPinCase = async (f: GenerationFixture): Promise<void> => {
  f.capability('leased-snapshots-v1');
  const g = f.open();
  const g0 = await publishNew(g, 'view-p', { 'ref:main': 'c0' }, 'G0');
  await publishNew(g, 'view-q', { 'ref:dev': 'd0' }, 'Q0');
  const historical = await g.begin('view-p');
  await g.stage(historical, { records: { 'commit:old': 'h' } });
  await sealAll(g, historical);
  const pin = await g.pin(['view-p', 'view-q'], 60_000);
  assert.equal(pin.generations['view-p'], g0.generation, 'the pin captures the generation vector');
  assert.ok(Object.isFrozen(pin) && Object.isFrozen(pin.generations), 'the pin is immutable');
  const g1 = await publishNew(g, 'view-p', { 'ref:main': 'c1' }, 'G1');
  assert.equal(await g.state('view-p', g0.generation), 'superseded');
  assert.equal(await g.readRecord('view-p', 'ref:main'), 'c1');
  assert.equal(await g.readPinned(pin, 'view-p', 'ref:main'), 'c0', 'the retained superseded generation stays readable');
  assert.equal(await g.readPinned(pin, 'view-q', 'ref:dev'), 'd0');
  assert.deepEqual([...(await g.dispose('view-p'))], [], 'a pinned generation is not disposed');
  await expectCode(() => g.publish(historical, { metadata: 'H' }), 'cas-conflict', 'a pin never extends a writer based on G0');
  await expectCode(() => g.stage(g0, { records: { x: 'y' } }), 'invalid-command', 'a pinned superseded generation takes no input');
  const current = await g.pin(['view-p'], 60_000);
  assert.equal(current.generations['view-p'], g1.generation, 'a new pin captures the current generation, never the superseded one');
  f.advance(60_000);
  await expectCode(() => g.readPinned(pin, 'view-p', 'ref:main'), 'denied', 'an expired pin is neither readable nor renewed');
  await expectReason(() => g.readPinned(pin, 'view-p', 'ref:main'), 'expired', 'an expired pin names its refusal reason');
  assert.deepEqual([...(await g.dispose('view-p'))], [g0.generation], 'expiry lets the superseded generation be disposed');
  const held = await g.pin(['view-p'], 60_000);
  await publishNew(g, 'view-p', { 'ref:main': 'c2' }, 'G2');
  assert.equal(await g.readPinned(held, 'view-p', 'ref:main'), 'c1', 'the pin holds G1 after G2 publishes');
  assert.deepEqual([...(await g.dispose('view-p'))], [], 'the held generation is retained');
  await g.release(held);
  await expectCode(() => g.readPinned(held, 'view-p', 'ref:main'), 'denied', 'a released pin is not readable');
  await expectReason(() => g.readPinned(held, 'view-p', 'ref:main'), 'released', 'a released pin names its refusal reason');
  assert.deepEqual([...(await g.dispose('view-p'))], [g1.generation], 'release lets the superseded generation be disposed');
  assert.equal(await g.readRecord('view-p', 'ref:main'), 'c2');
  // A live pin names a generation the store no longer retains.
  const stale = await g.pin(['view-p'], 60_000);
  assert.equal(stale.generations['view-p'], (await g.pointer('view-p')).generation, 'a pin captures the published generation');
  f.dropGeneration(String(stale.generations['view-p']));
  await expectReason(() => g.readPinned(stale, 'view-p', 'ref:main'), 'not-retained', 'a pin whose generation is gone names its refusal reason');
};
