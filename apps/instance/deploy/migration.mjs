import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(new URL('../../../packages/remote/deploy/' + path, import.meta.url), 'utf8');

// Preserve the reviewed YAML (including the shell block and its Kubernetes $$ escapes).
function replaceOnce(text, marker, replacement) {
  if (text.split(marker).length !== 2) throw Error('migration');
  return text.replace(marker, replacement);
}

export function migration(namespace, migrations) {
  if (!migrations.length) return;
  if (migrations.length !== 1 || migrations[0].id !== 'control' || migrations[0].target !== 'remote-migration')
    throw Error('migrations');
  const base = name => replaceOnce(source('k8s/base/' + name + '.yaml'), '\nmetadata:\n',
    '\nmetadata:\n  namespace: ' + namespace + '\n');
  const scripts = ['step-up-schema.sql', 'audit-schema.sql', 'enrollment.sql', 'identity-tenancy.sql'];
  const data = Object.fromEntries(scripts.map(file => [file, source('sql/' + file)]));
  const name = 'remote-sql-' + createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
  const sql = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace }, data };
  const job = replaceOnce(base('migration-job'), 'name: remote-sql\n', 'name: ' + name + '\n');
  return base('networkpolicy-job').trimEnd() + '\n---\n' + JSON.stringify(sql) + '\n---\n' + job;
}
