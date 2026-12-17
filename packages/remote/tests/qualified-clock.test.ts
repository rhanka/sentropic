import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeLocalBootDeadline,
  createFakeQualifiedClock,
  createLinuxQualifiedClock,
  deadlineHolds,
  isQualifiedSample,
  maxUtcErrorMs,
  samplesContinuous,
  utcUpper,
} from '../src/server/qualified-clock.ts';
import type { QualifiedClockSample } from '../src/server/qualified-clock.ts';

const at = (bootTimeMs: number, utcMs: number, bound = 100): QualifiedClockSample =>
  ({ bootTimeMs, utcMs, utcErrorBoundMs: bound });

test('SAT-04: a qualified sample requires finite values and a bound within MAX_UTC_ERROR_MS', () => {
  assert.equal(isQualifiedSample(at(1_000, 2_000, 100)), true);
  assert.equal(isQualifiedSample(at(1_000, 2_000, maxUtcErrorMs)), true);
  assert.equal(isQualifiedSample(at(1_000, 2_000, maxUtcErrorMs + 1)), false);
  assert.equal(isQualifiedSample({ bootTimeMs: Number.NaN, utcMs: 1, utcErrorBoundMs: 1 }), false);
  assert.equal(isQualifiedSample(null), false);
});

test('SAT-04: the local boot deadline is conservative — rate guard, read guard, UTC upper bound', () => {
  const sample = at(10_000, 1_000_000, 250);
  const deadline = 1_000_000 + 60_000; // D
  const local = computeLocalBootDeadline(sample, deadline);
  // floor((60_000 - 250) * 0.998) - 20 = floor(59_750 * 0.998) - 20 = 59_630 - 20
  assert.equal(local, 10_000 + 59_630 - 20);
  assert.ok(local < sample.bootTimeMs + (deadline - utcUpper(sample)), 'never looser than the UTC upper bound');
  // A deadline already behind the UTC upper bound collapses to the boot time.
  assert.equal(computeLocalBootDeadline(sample, 1_000_000), 10_000);
});

test('SAT-04: a lease holds only while BOTH the UTC upper bound and the boot-time deadline hold', () => {
  const sample = at(10_000, 1_000_000, 250);
  const deadline = 1_060_000;
  const local = computeLocalBootDeadline(sample, deadline);
  assert.equal(deadlineHolds(sample, local, deadline), true);
  // A 4 s suspend advances boot time through suspend: after resume the boot-time check fires.
  const resumed = at(10_000 + 70_000, 1_070_000, 250);
  assert.equal(deadlineHolds(resumed, local, deadline), false);
  // UTC upper bound past the deadline also fails even if boot time has room.
  const skewed = at(10_000, 1_060_100, 250);
  assert.equal(deadlineHolds(skewed, local, deadline), false);
  // A later sample never extends an installed deadline: the installed value is compared, not recomputed.
  assert.equal(deadlineHolds(at(10_000, 1_059_000, 0), local, deadline), true);
});

test('SAT-04: continuity rejects boot regression and UTC/boot discontinuities outside the bounds', () => {
  const base = at(10_000, 1_000_000, 250);
  assert.equal(samplesContinuous(base, at(12_000, 1_002_000, 250)), true, 'steady 2 s tick');
  // A 4 s suspend: boot and UTC both advance 4 s — continuous.
  assert.equal(samplesContinuous(base, at(14_000, 1_004_000, 250)), true, 'suspend is continuous');
  // Boot-time regression (kexec/odd virtualization) is uncertainty.
  assert.equal(samplesContinuous(base, at(9_000, 1_001_000, 250)), false);
  // A forward UTC jump beyond uncertainty + rate guard is a discontinuity.
  assert.equal(samplesContinuous(base, at(12_000, 1_010_000, 250)), false);
  // A backward UTC jump is a discontinuity too.
  assert.equal(samplesContinuous(base, at(12_000, 990_000, 250)), false);
  // Unqualified samples break continuity.
  assert.equal(samplesContinuous(base, null as unknown as QualifiedClockSample), false);
});

test('SAT-04: the Linux adapter qualifies only on an operator-verified bound (BLOCKER-6)', () => {
  // BLOCKER-6: a kernel clocksource name is counter-hardware evidence, never
  // UTC-synchronization evidence. No clocksource — however "stable" — may
  // qualify a sample; only an explicit verified bound does.
  const verified = createLinuxQualifiedClock({
    readBootMs: () => 5_000, now: () => 1_700_000_000_000,
    verifiedUtcErrorBoundMs: 250,
  });
  assert.deepEqual(verified.sample(), { bootTimeMs: 5_000, utcMs: 1_700_000_000_000, utcErrorBoundMs: 250 });
  const noBound = createLinuxQualifiedClock({
    readBootMs: () => 5_000, now: () => 1_700_000_000_000,
  });
  assert.equal(noBound.sample(), null, 'no verified bound — no qualified sample');
  const noBoot = createLinuxQualifiedClock({
    readBootMs: () => null, now: () => 1_700_000_000_000,
    verifiedUtcErrorBoundMs: 100,
  });
  assert.equal(noBoot.sample(), null, 'no CLOCK_BOOTTIME — no qualified sample');
  const verifiedTooLarge = createLinuxQualifiedClock({
    readBootMs: () => 5_000, now: () => 1_700_000_000_000,
    verifiedUtcErrorBoundMs: maxUtcErrorMs + 1,
  });
  assert.equal(verifiedTooLarge.sample(), null);
});

test('BLOCKER-6: an offset host clock is not laundered by the adapter', () => {
  // The adapter reports UTC as read; qualification is the bound, not the
  // value. A host minutes off UTC with a 250 ms operator bound still reports
  // its real (wrong) time — the bound must come from sync evidence, and an
  // operator who cannot verify sync must refuse to set one (sample stays
  // unqualified). This pins that no adapter path invents the bound.
  const offset = createLinuxQualifiedClock({
    readBootMs: () => 5_000, now: () => 1_700_000_000_000 + 180_000,
  });
  assert.equal(offset.sample(), null);
});

test('SAT-04: the fake clock drives scripted samples and then reports unqualified', () => {
  const clock = createFakeQualifiedClock([at(1, 2, 10)]);
  assert.deepEqual(clock.sample(), at(1, 2, 10));
  assert.equal(clock.sample(), null);
  clock.push(at(3, 4, 10));
  assert.deepEqual(clock.sample(), at(3, 4, 10));
});

import { createClockMonitor } from '../src/server/clock-monitor.ts';

const watcher = { nodeName: 'broker-node', inventory: 'a'.repeat(64), revision: 'b'.repeat(64), url: '' };
function monitored() {
  const state = {
    now: at(500_000, 1_000_000), tick: 0, losses: 0, polls: 0,
    wait: async (_signal: AbortSignal) => {},
    reply: {} as Record<string, unknown>,
  };
  const bootId = '22222222-2222-4222-8222-222222222222';
  const monitor = createClockMonitor(watcher, bootId, { sample: () => state.now }, async (nonce, signal) => {
    state.polls++;
    await state.wait(signal);
    return {
      nonce, nodeName: watcher.nodeName, inventory: watcher.inventory, revision: watcher.revision, bootId,
      nodeUid: '11111111-1111-4111-8111-111111111111', redEvents: 0,
      sequence: Math.floor(Number(state.reply.bootTimeMs ?? 500_000)),
      hostGreen: true, fleetGreen: true, sources: 2, windowMaxMs: 50,
      bootTimeMs: 500_000, utcMs: 1_000_000, errorMs: 10, rhoPpm: 15, allowanceMs: 0,
      ...state.reply,
    };
  }, () => { state.losses++; }, () => state.tick);
  return { monitor, state };
}

test('should reject unbound, partial, stale and malformed verdicts even when host is green', async () => {
  for (const reply of [
    { nonce: 'replayed' }, { bootId: 'wrong' }, { nodeName: 'ws-1' }, { inventory: 'old' },
    { revision: 'other' }, { nodeUid: '' }, { sources: 1 }, { sources: 2.5 }, { hostGreen: false },
    { fleetGreen: false }, { redEvents: -1 }, { windowMaxMs: 50.000001 }, { errorMs: 50.000001 },
    { sequence: 499_999 }, { sequence: 500_000.1 }, { allowanceMs: 1 }, { allowanceMs: -1 },
    { rhoPpm: null }, { bootTimeMs: 500_001 }, { utcMs: 1_000_120 },
    { bootTimeMs: 50_000, utcMs: 550_000 },
  ]) {
    const { state, monitor } = monitored();
    state.reply = reply;
    await monitor.poll();
    assert.equal(monitor.sample(), null, JSON.stringify(reply));
    assert.equal(state.losses, 1);
  }
});

test('should trip above 50 and at projected 100 inclusive, including original age and a lost close', async () => {
  for (const [reply, green] of [
    [{ errorMs: 50 }, true],
    [{ bootTimeMs: 400_000, utcMs: 900_000, rhoPpm: 100, errorMs: 40.0001 }, false],
    // 42.6 s + 1.5 s local validity + 5.9 s residual = 50 s at 1,000 ppm.
    [{ bootTimeMs: 457_400, utcMs: 957_400, rhoPpm: 1000, errorMs: 1 }, false],
    [{ bootTimeMs: 457_401, utcMs: 957_401, rhoPpm: 1000, errorMs: 1 }, true],
    [{ bootTimeMs: 457_400.5, utcMs: 957_400.5, rhoPpm: 1000, errorMs: 1 }, true],
  ] as const) {
    const { state, monitor } = monitored();
    state.reply = reply;
    await monitor.poll();
    assert.equal(monitor.sample()?.utcErrorBoundMs, green ? 100 : undefined);
  }
});

test('should preserve round age across probes and catch red transitions and rollback', async () => {
  for (const change of [
    { bootTimeMs: 499_999, utcMs: 999_999 }, { utcMs: 999_999 },
    { nodeUid: '21111111-1111-4111-8111-111111111111' }, { redEvents: 1 },
  ]) {
    const { state, monitor } = monitored();
    await monitor.poll();
    assert.ok(monitor.sample());
    state.reply = change;
    await monitor.poll();
    assert.equal(monitor.sample(), null);
  }
  const { state, monitor } = monitored();
  state.reply = { bootTimeMs: 51_200, utcMs: 551_200 };
  await monitor.poll();
  state.now = at(501_000, 1_001_000);
  await monitor.poll();
  assert.ok(monitor.sample());
  state.now = at(501_200, 1_001_200);
  assert.equal(monitor.sample(), null);
});

test('should synchronously lose qualification once on pause, step, frozen or regressing boot', async () => {
  for (const now of [at(501_500, 1_001_500), at(501_000, 1_001_120), at(500_000, 1_000_000), at(499_999, 999_999)]) {
    const { state, monitor } = monitored();
    await monitor.poll();
    state.now = now;
    state.tick = 1_000;
    assert.equal(monitor.sample(), null);
    assert.equal(monitor.sample(), null);
    assert.equal(state.losses, 1);
  }
});

test('should abort a single flight at timeout and discard late green after loss', async () => {
  const { state, monitor } = monitored();
  await monitor.poll();
  state.wait = signal => new Promise(resolve => signal.addEventListener('abort', () => resolve()));
  const pending = monitor.poll();
  await monitor.poll();
  assert.equal(state.polls, 2);
  await pending;
  assert.equal(monitor.sample(), null);
  assert.equal(state.losses, 1);
  state.wait = async () => { throw new Error('unreachable'); };
  await monitor.poll();
  assert.equal(state.losses, 1);
});

test('should reject late green after synchronous loss and anchor validity at request start', async () => {
  const { state, monitor } = monitored();
  state.wait = async () => { state.now = at(500_400, 1_000_400); };
  await monitor.poll();
  assert.ok(monitor.sample());
  const gate = Promise.withResolvers<void>();
  state.wait = () => gate.promise;
  state.now = at(501_100, 1_001_100);
  const flight = monitor.poll();
  state.now = at(501_500, 1_001_500);
  assert.equal(monitor.sample(), null);
  gate.resolve();
  await flight;
  assert.equal(monitor.sample(), null);
  assert.equal(state.losses, 1);
  monitor.stop();
});
