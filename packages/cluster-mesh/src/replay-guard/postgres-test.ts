// Test-only construction seam for the replay guard. The production entry
// point (`createPostgresReplayGuard`) has no clock option: the database clock
// is the only authoritative time source. Tests that must pin expiry
// boundaries, clock regressions or forward discontinuities inject a
// deterministic clock pair here. This module is deliberately absent from the
// `./replay-guard` export surface, so no application can reach it.

import type { ReplayGuard } from './contract.js';
import {
  createPostgresReplayGuardCore,
  type PostgresReplayGuardOptions,
  type ReplayGuardClockReading,
} from './postgres.js';

export interface PostgresReplayGuardTestOptions extends PostgresReplayGuardOptions {
  /** Deterministic clock pair; `monotonicMs` must advance with the code under test. */
  readonly testClock: () => ReplayGuardClockReading;
}

export const createPostgresReplayGuardForTest = (options: PostgresReplayGuardTestOptions): ReplayGuard =>
  createPostgresReplayGuardCore(options, options.testClock);
