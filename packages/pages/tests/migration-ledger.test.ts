import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { sha256Hex, buildInstallScript } from '../server/v1/migrations/runner.ts';
import { startPostgres, psql, stopPostgres } from './fixtures/db-runner.mjs';

const ENV = `${process.env.ENV ?? 'test-a02-local'}-a02`;
const dockerOK = (() => { try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const F14A = 'CREATE TABLE f14a (id int primary key);';
const F14B = 'CREATE TABLE f14b (id int primary key);';

test('ledger keys journals by package, filename and hash', () => {
  const ddl = readFileSync(new URL('../server/v1/migrations/0001_ledger.sql', import.meta.url), 'utf8');
  assert.match(ddl, /PRIMARY KEY\s*\(\s*package\s*,\s*filename\s*\)/);
  assert.match(ddl, /sha256/);
});

test('install script is ordered, locked and single-transaction', () => {
  const script = buildInstallScript('pages_app', [{ filename: '0014_b.sql', sql: F14B }, { filename: '0014_a.sql', sql: F14A }]);
  assert.ok(script.indexOf('0014_a.sql') < script.indexOf('0014_b.sql'));
  assert.match(script, /pg_advisory_xact_lock/);
  assert.equal(script.match(/^BEGIN;$/gm)?.length, 1);
  assert.equal(script.match(/^COMMIT;$/gm)?.length, 1);
});

test('install script skips reruns and aborts on drift', () => {
  const script = buildInstallScript('pages_app', [{ filename: '0014_a.sql', sql: F14A }]);
  assert.match(script, new RegExp(`'${sha256Hex(F14A)}'`));
  assert.match(script, /RAISE EXCEPTION 'migration drift: pages_app\/0014_a\.sql'/);
  assert.throws(() => buildInstallScript('pages_app', [{ filename: '../evil.sql', sql: F14A }]), /bad migration filename/);
});

test('ledger applies, reruns as no-op, aborts drift and rolls back failure', { skip: dockerOK ? false : 'needs docker' }, () => {
  const ddl = readFileSync(new URL('../server/v1/migrations/0001_ledger.sql', import.meta.url), 'utf8');
  startPostgres(ENV);
  try {
    psql(ENV, ddl);
    const journal = () => psql(ENV, 'SELECT package,filename,sha256 FROM pages_app.schema_migrations ORDER BY 1,2;').trim();
    psql(ENV, buildInstallScript('pages_app', [{ filename: '0014_a.sql', sql: F14A }, { filename: '0014_b.sql', sql: F14B }]));
    assert.equal(journal(), `pages_app|0014_a.sql|${sha256Hex(F14A)}\npages_app|0014_b.sql|${sha256Hex(F14B)}`);
    psql(ENV, buildInstallScript('pages_app', [{ filename: '0014_a.sql', sql: F14A }, { filename: '0014_b.sql', sql: F14B }]));
    assert.equal(journal().split('\n').length, 2);
    assert.throws(() => psql(ENV, buildInstallScript('pages_app', [{ filename: '0014_a.sql', sql: F14B }])), /migration drift/);
    assert.equal(journal().split('\n').length, 2);
    assert.throws(() => psql(ENV, buildInstallScript('pages_app', [{ filename: '0015_bad.sql', sql: 'CREATE TABL broken (;' }])), /syntax error/);
    assert.equal(psql(ENV, `SELECT count(*) FROM pages_app.schema_migrations WHERE filename='0015_bad.sql';`).trim(), '0');
  } finally {
    stopPostgres(ENV);
  }
});
