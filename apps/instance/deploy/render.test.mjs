import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../config.ts';

const digest = 'sha256:' + 'a'.repeat(64);
const values = {
  REMOTE_OWNER_USER_ID: 'subject-439', REMOTE_AUTH_ALLOWED_USER_IDS: 'subject-439',
  REMOTE_PINNED_NODE_ID: 'ws-765', REMOTE_UTC_ERROR_BOUND_MS: '100',
  REMOTE_V1_EXPIRES_AT: new Date(Date.now() + 7 * 86400000).toISOString(),
};
const keys = {
  'remote-oidc': ['REMOTE_OIDC_CLIENT_SECRET'],
  'remote-session': ['REMOTE_SESSION_KEY'],
  'remote-refresh': ['REMOTE_REFRESH_NONCE_KEY'],
  'remote-db-app': ['REMOTE_DB_URL'],
  'remote-audit': ['REMOTE_AUDIT_DB_URL'],
  'remote-pinned-node': ['REMOTE_PINNED_NODE_PUBLIC_KEY'],
  'pages-db': ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
  'pages-v1-s3': ['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY',
    'READER_ACCESS_KEY', 'READER_SECRET_KEY'].map(s => 'PAGES_V1_S3_' + s),
  'pages-session': ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
  'pages-admin': ['ADMIN_EMAILS'],
  'pages-comments': ['COMMENTS_CURSOR_KEY'],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'instance-render-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'values.json'), out = join(root, 'out');
  mkdirSync(out, { mode: 0o755 });
  const render = (data = values, tier = 'preprod', extra = [], image = digest) => {
    writeFileSync(input, typeof data === 'string' ? data : JSON.stringify(data));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('render.mjs', import.meta.url)),
      '--tier', tier, '--digest', image, '--values', input, '--out', out, ...extra], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.stdout, '');
    return result;
  };
  return { root, out, render };
}

for (const tier of ['preprod', 'prod']) test(tier + ' renders the two roles and the reviewed SQL Job', t => {
  const { out, render } = fixture(t);
  const args = tier === 'prod' ? ['--rehearsal'] : [];
  const result = render(values, tier, args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(readdirSync(out).sort(), ['migration.yaml', 'rollout.yaml']);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  for (const name of readdirSync(out)) assert.equal(statSync(join(out, name)).mode & 0o777, 0o600);
  const rollout = readFileSync(join(out, 'rollout.yaml'), 'utf8');
  const migration = readFileSync(join(out, 'migration.yaml'), 'utf8');
  assert.equal((rollout + migration).split(digest).length - 1, 2);
  const docs = rollout.split('\n---\n').map(s => JSON.parse(s));
  const namespace = 'sentropic-apps-remote-' + tier;
  assert.ok(docs.every(d => d.metadata.namespace === namespace));
  assert.deepEqual(docs.map(d => d.kind).sort(), ['ConfigMap', 'Deployment', 'NetworkPolicy', 'Service', 'Service']);
  const map = docs.find(d => d.kind === 'ConfigMap');
  assert.equal(map.immutable, true);
  assert.deepEqual(Object.keys(map.data), ['config.json']);
  const config = parseConfig(map.data['config.json']);
  assert.ok(map.metadata.name.endsWith(config.hash.slice(0, 16)));
  assert.deepEqual(config.migrations, [{ id: 'control', target: 'remote-migration' }]);
  assert.deepEqual(config.modules.map(s => [s.id, s.mode, s.port]), [['control', 'local', 8080], ['site', 'worker', 8081]]);
  assert.equal(config.host.health, 9090);
  const [local, site] = config.modules;
  for (const [key, value] of Object.entries(values)) assert.equal(local.options[key], value);
  const domain = (tier === 'prod' ? '' : 'preprod.') + 'remote.sent-tech.ca';
  assert.equal(local.options.REMOTE_PUBLIC_ORIGIN, 'https://' + domain);
  assert.equal(site.options.PUBLIC_URL, 'https://' + domain.replace('remote.', 'pages.'));
  assert.equal(site.options.S3_PREFIX, tier);
  const deployment = docs.find(d => d.kind === 'Deployment');
  assert.equal(deployment.metadata.name, 'remote');
  assert.equal(deployment.spec.replicas, 1);
  assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
  const { containers, volumes } = deployment.spec.template.spec;
  assert.equal(containers.length, 2);
  const volume = name => volumes.find(v => v.name === name);
  assert.equal(volume('instance').configMap.name, map.metadata.name);
  assert.deepEqual(volume('socket').emptyDir, {});
  assert.equal(volumes.length, 2 + Object.keys(keys).length);
  const mounted = {};
  for (const [index, c] of containers.entries()) {
    const slot = config.modules[index];
    assert.equal(c.image, 'ghcr.io/rhanka/sentropic-api@' + digest);
    assert.deepEqual(c.command, ['node']);
    assert.deepEqual(c.args, ['/workspace/host/main.mjs', index ? 'worker' : 'serve',
      '--config', '/run/instance/config.json', ...(index ? ['--slot', 'site'] : [])]);
    assert.equal(c.envFrom, undefined);
    assert.equal(c.env.find(e => e.name === 'INSTANCE_ROLE').value, 'core');
    assert.equal(c.env.find(e => e.name === 'NODE_OPTIONS').value,
      '--import=/workspace/host/main.mjs --max-old-space-size=' + slot.limits.oldMi);
    const budget = index ? slot.limits : config.host;
    const requests = index ? slot.requests : config.host.requests;
    const resources = b => ({ cpu: b.cpuMilli + 'm', memory: b.memoryMi + 'Mi' });
    assert.deepEqual(c.resources, { limits: resources(budget), requests: resources(requests) });
    assert.equal(c.volumeMounts.length, 2 + Object.keys(slot.bindings).length);
    assert.ok(c.volumeMounts.some(m => m.name === 'instance' && m.readOnly && m.mountPath === c.args[3]));
    assert.ok(c.volumeMounts.some(m => m.name === 'socket' && m.mountPath + '/http.sock' === site.relay.socketPath));
    for (const ref of Object.values(slot.bindings)) {
      const mount = c.volumeMounts.find(m => m.mountPath === '/run/instance/secrets/' + ref);
      assert.ok(mount.readOnly && !mount.subPath && !mount.subPathExpr);
      const { projected } = volume(mount.name);
      assert.equal(projected.defaultMode, 0o440);
      assert.deepEqual(projected.sources, [{ secret: { name: ref, items: keys[ref].map(key => ({ key, path: key })) } }]);
      mounted[ref] = keys[ref];
    }
    const service = docs.find(d => d.kind === 'Service' && d.metadata.name === slot.use);
    assert.equal(!!service.spec.publishNotReadyAddresses, !index);
    assert.deepEqual(service.spec.selector, deployment.spec.template.metadata.labels);
    assert.equal(service.spec.ports[0].port, slot.port);
    assert.equal(containers[0].ports.find(p => p.name === service.spec.ports[0].targetPort).containerPort, slot.port);
  }
  assert.deepEqual(mounted, keys);
  for (const probe of ['livenessProbe', 'readinessProbe']) {
    assert.deepEqual(containers[0][probe].httpGet, { path: '/livez', port: 'health' });
    assert.equal(containers[1][probe]?.httpGet, undefined);
  }
  const policy = docs.find(d => d.kind === 'NetworkPolicy');
  assert.deepEqual(policy.spec.ingress[0].ports.map(p => p.port), [8080, 8081]);
  const [jobPolicy, sqlMap, job] = migration.split('\n---\n');
  const sql = JSON.parse(sqlMap);
  const source = path => readFileSync(new URL('../../../packages/remote/deploy/' + path, import.meta.url), 'utf8');
  const base = name => source('k8s/base/' + name + '.yaml').replace('metadata:\n', 'metadata:\n  namespace: ' + namespace + '\n');
  assert.equal(jobPolicy.trim(), base('networkpolicy-job').trim());
  assert.equal(job.trim(), base('migration-job').replace('name: remote-sql', 'name: ' + sql.metadata.name).trim());
  assert.equal(sql.metadata.namespace, namespace);
  assert.match(sql.metadata.name, /^remote-sql-[a-z0-9]+$/);
  assert.deepEqual(Object.keys(sql.data), ['step-up-schema.sql', 'audit-schema.sql', 'enrollment.sql', 'identity-tenancy.sql']);
  for (const [name, text] of Object.entries(sql.data)) assert.equal(text, source('sql/' + name));
  assert.equal(render(values, tier, args).stderr.trim(), 'out');
  assert.equal(readFileSync(join(out, 'rollout.yaml'), 'utf8'), rollout);
});

