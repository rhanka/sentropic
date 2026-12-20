// Enrol dossier-return registration suite in the CI PostgreSQL lane (CM_PG_URL).
import { expect, it } from 'vitest';
import { pgEnabled } from './pg-driver.js';

if (pgEnabled) await import('../dossier-return-registration.spec.js');
it.skipIf(!pgEnabled)('should run dossier-return registration on real Postgres inside the postgres lane', () => {
  expect(process.env.CM_PG_URL).toBeTruthy();
});
