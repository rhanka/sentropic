import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const sql = readFileSync(new URL('../assets/storage/postgres/security/001-security.sql', import.meta.url), 'utf8');

it('ships the two tables of the security module, for the schema that the host gives', () => {
  const tables = Object.fromEntries([...sql.matchAll(/^CREATE TABLE (\S+) \(\n(.*?)^\);/gms)].map(([, name, body]) =>
    [name, [...body!.matchAll(/^ {2}([a-z_]+) /gm)].map(([, column]) => column)]));
  expect(tables).toEqual({
    '"__SECURITY_SCHEMA__".security_counts': [
      'app', 'account', 'action', 'minute_start', 'minute_used', 'hour_start', 'hour_used', 'day_start', 'day_used', 'last_used_at',
    ],
    '"__SECURITY_SCHEMA__".security_strikes': [
      'id', 'app', 'account', 'at', 'admitted_at', 'admission_id', 'trace', 'ref', 'reasons',
      'lifted_at', 'lifted_by', 'cancelled_at', 'cancelled_by',
    ],
  });
  expect(sql).toContain('PRIMARY KEY (app, account, action)');
});
