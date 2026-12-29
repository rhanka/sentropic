import { describe } from 'vitest';
import type { SecurityStore } from '../../src/security/contract.js';
import { createMemorySecurityStore } from '../../src/security/memory.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const START = Date.parse('2026-12-29T10:00:00.000Z');

export interface SecurityWorld {
  readonly store: SecurityStore;
  /** Lets this time pass for everything already written. */
  wait(milliseconds: number): Promise<void>;
}

export const memoryWorld = (): SecurityWorld => {
  let now = START;
  return { store: createMemorySecurityStore({ now: () => new Date(now) }), wait: async (milliseconds) => { now += milliseconds; } };
};

/** Runs the same suite on each store. */
export const onEachStore = (title: string, suite: (open: () => SecurityWorld) => void): void => {
  describe(`${title} (memory)`, () => suite(memoryWorld));
};
