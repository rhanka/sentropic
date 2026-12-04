// BR19b-EX3: enrol the row 19b backend qualification in the CI postgres lane.
import { expect, it } from 'vitest';
import { pgEnabled } from './pg-driver.js';

if (pgEnabled) await import('../engram-memory/l5-v2-binding-and-qualification.spec.js');
it.skipIf(!pgEnabled)('should run row 19b on real Postgres inside the postgres lane', () => {
  expect(process.env.CM_PG_URL).toBeTruthy();
});
