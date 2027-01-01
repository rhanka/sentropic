import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { checkSql, installSql, ownDomainMigration } from '../../../packages/pages/server/v1/migrations/deploy.ts';

const source = path => readFileSync(new URL('../../../packages/remote/deploy/' + path, import.meta.url), 'utf8');
const order = [{ id: 'control', target: 'remote-migration' }, { id: 'site', target: 'pages-migration' }];

// Preserve the reviewed YAML (including the shell block and its Kubernetes $$ escapes).
function replaceOnce(text, marker, replacement) {
  if (text.split(marker).length !== 2) throw Error('migration');
  return text.replace(marker, replacement);
}

function sqlMap(prefix, namespace, data) {
  const name = prefix + createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
  return { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace }, data };
}

// The login of the server, which owns the tables, applies the files. Then it makes the changes of the server and
// keeps none: a missing right stops the release while the former server is still in place.
const pagesScript = `export PGCONNECT_TIMEOUT=10
run() { psql "$$(cat /run/pages/credentials/DATABASE_URL)" -X -v ON_ERROR_STOP=1 -q -f "/sql/$$1"; }
run install.sql
run check.sql
printf 'Pages migrations applied and checked\\n'
`;

// The image, resources, account and network label of the reviewed Remote Job: the platform already admits them.
// Half its time: a release must finish within its hour, and the two Jobs run one after the other.
function pagesJob(namespace, name, image, sql) {
  const secret = (name, key) => ({ secret: { name, items: [{ key, path: key }] } });
  return {
    apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace },
    spec: { backoffLimit: 0, activeDeadlineSeconds: 300, ttlSecondsAfterFinished: 86400, template: {
      metadata: { labels: { 'app.kubernetes.io/name': 'remote-migration' } },
      spec: {
        restartPolicy: 'Never', serviceAccountName: 'remote-migration', automountServiceAccountToken: false,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000,
          seccompProfile: { type: 'RuntimeDefault' } },
        containers: [{
          name: 'migrate', image, command: ['sh', '-ec'], args: [pagesScript],
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
          resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '250m', memory: '128Mi' } },
          volumeMounts: [{ name: 'credentials', mountPath: '/run/pages/credentials', readOnly: true },
            { name: 'sql', mountPath: '/sql', readOnly: true }],
        }],
        volumes: [
          { name: 'credentials', projected: { defaultMode: 0o440, sources: [secret('pages-db', 'DATABASE_URL')] } },
          { name: 'sql', configMap: { name: sql } },
        ],
      },
    } },
  };
}

export function migration(namespace, migrations, ownDomains = false) {
  if (!migrations.length) return;
  if (!isDeepStrictEqual(migrations, order)) throw Error('migrations');
  const base = name => replaceOnce(source('k8s/base/' + name + '.yaml'), '\nmetadata:\n',
    '\nmetadata:\n  namespace: ' + namespace + '\n');
  const scripts = ['step-up-schema.sql', 'audit-schema.sql', 'enrollment.sql', 'identity-tenancy.sql',
    'session-revocations.sql'];
  const remoteSql = sqlMap('remote-sql-', namespace, Object.fromEntries(scripts.map(file => [file, source('sql/' + file)])));
  const job = replaceOnce(base('migration-job'), 'name: remote-sql\n', 'name: ' + remoteSql.metadata.name + '\n');
  const [, image] = /^ *image: (postgres:\S+@sha256:[a-f0-9]{64})$/m.exec(job);
  // The release renderer runs directly from the pinned source checkout.
  const domainSql = new URL('../../../packages/cluster-mesh/assets/storage/postgres/domains/001-domains.sql', import.meta.url);
  const sql = ownDomains ? ownDomainMigration(domainSql) : { installSql, checkSql };
  const pagesSql = sqlMap('pages-sql-', namespace, { 'install.sql': sql.installSql, 'check.sql': sql.checkSql });
  return [
    base('networkpolicy-job').trimEnd(), JSON.stringify(remoteSql), job.trimEnd(),
    JSON.stringify(pagesSql), JSON.stringify(pagesJob(namespace, order[1].target, image, pagesSql.metadata.name)),
  ].join('\n---\n') + '\n';
}
