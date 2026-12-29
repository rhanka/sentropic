import { describe } from 'vitest';
import type { SecurityStore } from '../../src/security/contract.js';
import { createMemorySecurityStore } from '../../src/security/memory.js';
import { createSecurity } from '../../src/security/security.js';
import { resolveSecuritySettings, type ActionRules } from '../../src/security/settings.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const START = Date.parse('2026-12-29T10:00:00.000Z');

const rule = (value: number) => ({ default: value, min: 1, max: 5000 });
const ACTIONS: ActionRules = {
  publish: { perMinute: rule(10), perDay: rule(200) },
  open: { perMinute: rule(5), perDay: rule(20) },
};

export interface SecurityWorld {
  readonly store: SecurityStore;
  /** Lets this time pass for everything already written. */
  wait(milliseconds: number): Promise<void>;
}

export const securityOn = ({ store }: SecurityWorld, input?: unknown, app = 'pages') =>
  createSecurity({ app, store, settings: resolveSecuritySettings(input, ACTIONS) });

export const memoryWorld = (): SecurityWorld => {
  let now = START;
  return { store: createMemorySecurityStore({ now: () => new Date(now) }), wait: async (milliseconds) => { now += milliseconds; } };
};

/** Runs the same suite on each store. */
export const onEachStore = (title: string, suite: (open: () => SecurityWorld) => void): void => {
  describe(`${title} (memory)`, () => suite(memoryWorld));
};
