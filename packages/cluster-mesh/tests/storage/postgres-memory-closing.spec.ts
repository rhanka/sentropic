// MEM-C1: enrol the integrated memory service acceptance in the CI postgres lane.
import { expect, it } from 'vitest';
import { pgEnabled } from './pg-driver.js';

if (pgEnabled) {
  await import('../engram-memory/closing.spec.js');
  await import('../engram-memory/h2a-host-removal.spec.js');
}
it.skipIf(!pgEnabled)('should run the memory service acceptance on real Postgres inside the postgres lane', () => {
  expect(process.env.CM_PG_URL).toBeTruthy();
});
