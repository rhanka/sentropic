// Enrol durable messaging suites in the CI PostgreSQL lane (CM_PG_URL).
import { expect, it } from 'vitest';
import { pgEnabled } from './pg-driver.js';

if (pgEnabled) {
  await import('../messaging-core.spec.js');
  await import('../messaging-core-depth.spec.js');
  await import('../messaging-authorization.spec.js');
  await import('../messaging-capacity-expiry.spec.js');
  await import('../messaging-fail-closed.spec.js');
  await import('../messaging-native-drain.spec.js');
  await import('../messaging-handoff.spec.js');
  await import('../messaging-durable.spec.js');
  await import('../messaging-durable-evolution.spec.js');
  await import('../messaging-durable-cleanup.spec.js');
}
it.skipIf(!pgEnabled)('should run durable messaging suites on real Postgres inside the postgres lane', () => {
  expect(process.env.CM_PG_URL).toBeTruthy();
});
