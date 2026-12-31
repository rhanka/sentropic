import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const storage = new URL('../assets/storage/postgres/', import.meta.url);
const sql = readFileSync(new URL('security/001-security.sql', storage), 'utf8');

it('lists the independently installable security schema with its exact checksum', () => {
  const manifest = JSON.parse(readFileSync(new URL('security/manifest.json', storage), 'utf8'));
  expect(manifest).toEqual({ version: 1, assets: [{
    id: 'cluster-mesh-pg/security/001-security@1', file: 'security/001-security.sql',
    order: 1, dialect: 'postgresql', mode: 'transactional', fromVersion: 0, toVersion: 1,
    requires: [], schemaRole: 'security', checksum: createHash('sha256').update(sql).digest('hex'),
  }] });
});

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
import { createHash } from 'node:crypto';
