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
