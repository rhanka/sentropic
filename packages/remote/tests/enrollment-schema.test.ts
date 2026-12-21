import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ENROLMENT_MIGRATIONS as migrations } from '@sentropic/cluster-mesh/node-enrolment';

test('rollout carries the complete mesh migration chain', () => {
  const sql = readFileSync(new URL('../deploy/sql/enrollment.sql', import.meta.url), 'utf8');
  const compact = (s: string) => s.trim().replace(/\s+/gu, ' ');
  const body = sql.split('-- Begin mesh migrations')[1].split('-- End mesh migrations')[0];
  assert.equal(compact(body), compact(migrations.map(m => m.sql).join('\n')));
});
