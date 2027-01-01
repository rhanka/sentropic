import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseReadPolicy } from '../../../packages/cluster-mesh/src/security/read-policy.ts';
import { isOwnDomain, parseConfig } from '../config.ts';
import { filesPart, readNginxFiles } from './files.mjs';
import { rollout } from './rollout.mjs';

const digest = 'sha256:' + 'a'.repeat(64);
const remoteValues = {
  REMOTE_OWNER_USER_ID: 'subject-439', REMOTE_AUTH_ALLOWED_USER_IDS: 'subject-439',
  REMOTE_PINNED_NODE_ID: 'ws-765', REMOTE_UTC_ERROR_BOUND_MS: '100',
  REMOTE_V1_EXPIRES_AT: new Date(Date.now() + 7 * 86400000).toISOString(),
};
const values = { ...remoteValues, PAGES_REPORT_CONTACT: 'reports@support.test' };
const policyFile = 'pages-public-content.v1.json';
const policyText = readFileSync(new URL('./public-reads/' + policyFile, import.meta.url), 'utf8');
const readPolicy = JSON.parse(policyText);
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
  const render = (data = values, tier = 'preprod', extra = [], image = digest, dir = out, nodeArgs = []) => {
    writeFileSync(input, typeof data === 'string' ? data : JSON.stringify(data));
    const result = spawnSync(process.execPath, [...nodeArgs, fileURLToPath(new URL('render.mjs', import.meta.url)),
      '--tier', tier, '--digest', image, '--values', input, '--out', dir, ...extra], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.stdout, '');
    return result;
  };
  return { root, out, render };
}

for (const tier of ['preprod', 'prod']) test(tier + ' renders the two roles and the reviewed SQL Job', t => {
  const { out, render } = fixture(t);
  const result = render(tier === 'prod' ? { ...values, REMOTE_UTC_ERROR_BOUND_MS: '200' } : values, tier);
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
  const formB = existsSync(new URL('./files/' + tier + '/installation.conf', import.meta.url));
  assert.ok(docs.every(d => d.metadata.namespace === namespace));
  assert.deepEqual(docs.map(d => d.kind).sort(), formB
    ? ['ConfigMap', 'ConfigMap', 'Deployment', 'NetworkPolicy', 'NetworkPolicy', 'Service', 'Service', 'Service']
    : ['ConfigMap', 'Deployment', 'NetworkPolicy', 'Service', 'Service']);
  const map = docs.find(d => d.kind === 'ConfigMap' && Object.hasOwn(d.data, 'config.json'));
  assert.equal(map.immutable, true);
  assert.deepEqual(Object.keys(map.data), ['config.json']);
  const config = parseConfig(map.data['config.json']);
  assert.ok(map.metadata.name.endsWith(config.hash.slice(0, 16)));
  assert.deepEqual(config.migrations, [{ id: 'control', target: 'remote-migration' }, { id: 'site', target: 'pages-migration' }]);
  assert.deepEqual(config.modules.map(s => [s.id, s.mode, s.port]), [['control', 'local', 8080], ['site', 'worker', 8081]]);
  assert.equal(config.host.health, 9090);
  const [local, site] = config.modules;
  const bound = tier === 'prod' ? '200' : '100';
  for (const [key, value] of Object.entries({ ...remoteValues, REMOTE_UTC_ERROR_BOUND_MS: bound })) assert.equal(local.options[key], value);
  assert.equal(local.options.PAGES_REPORT_CONTACT, undefined);
  assert.equal(local.options.PAGES_PUBLIC_READS_JSON, undefined);
  const domain = (tier === 'prod' ? '' : 'preprod.') + 'remote.sent-tech.ca';
  assert.equal(local.options.REMOTE_PUBLIC_ORIGIN, 'https://' + domain);
  const siteHost = domain.replace('remote.', 'pages.');
  assert.equal(site.options.PUBLIC_URL, 'https://' + siteHost);
  assert.equal(site.options.S3_PREFIX, tier);
  const publicBase = tier === 'prod' ? 'pages-sent-tech.ca' : 'preprod.pages-sent-tech.ca';
  assert.deepEqual(site.hosts, [siteHost, '{uuid}.' + siteHost, publicBase, '{uuid}.' + publicBase]);
  assert.equal(site.options.PAGES_PUBLIC_BASE, publicBase);
  assert.equal(site.options.PAGES_REPORT_CONTACT, values.PAGES_REPORT_CONTACT);
  assert.equal(site.options.PAGES_PUBLIC_READS_JSON, JSON.stringify(readPolicy));
  assert.equal(readPolicy.addressSource, 'off');
  const route = readFileSync(new URL('./public-reads/pages-public-content.' + tier + '.yaml', import.meta.url), 'utf8');
  assert.ok(route.includes('  namespace: ' + namespace + '\n'));
  assert.ok(route.includes('HostRegexp(`^[a-z0-9-]+[.]' + publicBase.replaceAll('.', '[.]') + '$`)'));
  assert.match(route, /name: pages\n\s+port: 8081\n\s+passHostHeader: true/);
  assert.match(route, /secretName: pages-public-tls/);
  assert.equal(site.options.PAGES_UPLOAD_ATTEMPTS_PER_HOUR, '120');
  const deployment = docs.find(d => d.kind === 'Deployment');
  assert.equal(deployment.metadata.name, 'remote');
  assert.equal(deployment.spec.replicas, 1);
  assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
  assert.equal(deployment.spec.template.spec.terminationGracePeriodSeconds, 30);
  const { containers, volumes } = deployment.spec.template.spec;
  assert.equal(containers.length, formB ? 3 : 2);
  const volume = name => volumes.find(v => v.name === name);
  assert.equal(volume('instance').configMap.name, map.metadata.name);
  assert.deepEqual(volume('socket').emptyDir, {});
  assert.equal(volumes.length, 2 + Object.keys(keys).length + (formB ? 2 : 0));
  const mounted = {};
  for (const [index, c] of containers.slice(0, 2).entries()) {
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
  if (formB) {
    assert.equal(containers[2].name, 'pages-files');
    assert.equal(containers[2].image,
      'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70');
    assert.equal(containers.reduce((sum, c) => sum + Number(c.resources.limits.cpu.slice(0, -1)), 0), 1000);
    const files = docs.find(d => d.kind === 'ConfigMap' && Object.hasOwn(d.data, 'installation.conf'));
    const installation = files.data['installation.conf'];
    assert.match(installation, /server \{\s+listen 8082 sndbuf=32k;\s+access_log \/dev\/stdout pages_read_v1;\s+include private-files\.conf;\s+\}/);
    assert.match(installation, /server \{ listen 9092; access_log off; location = \/livez \{ return 204; \}/);
    const format = /log_format pages_read_v1 escape=json\n([\s\S]+?)\nserver/.exec(installation)[1];
    const sample = { msec: '1798671000.125', read_method: 'GET', read_status: '206', body_bytes_sent: '128',
      request_time: '0.017', read_complete: 'true', read_reason: 'ok' };
    const schema = [...format.matchAll(/'([^']+)'/g)].map(([, part]) => part).join('');
    assert.deepEqual([...schema.matchAll(/\$(\w+)/g)].map(([, name]) => name), Object.keys(sample));
    const line = schema.replace(/\$(\w+)/g, (_, name) => sample[name]);
    assert.deepEqual(JSON.parse(line), {
      event: 'pages.read', v: 1, route: 'pages-files', source: 'nginx', ts: 1798671000.125, method: 'GET',
      page: null, release: null, visitor: null, status: 206, bytes: 128, seconds: 0.017,
      complete: true, reason: 'ok', document: false,
    });
  }
  for (const probe of ['livenessProbe', 'readinessProbe']) {
    assert.deepEqual(containers[0][probe].httpGet, { path: '/livez', port: 'health' });
    assert.equal(containers[1][probe]?.httpGet, undefined);
  }
  const policy = docs.find(d => d.kind === 'NetworkPolicy');
  assert.deepEqual(policy.spec.ingress[0].ports.map(p => p.port), [8080, 8081]);
  const [jobPolicy, sqlMap, job, ...pages] = migration.split('\n---\n');
  assert.deepEqual(pages.map(s => JSON.parse(s)).map(d => [d.kind, d.metadata.namespace]), [['ConfigMap', namespace], ['Job', namespace]]);
  const sql = JSON.parse(sqlMap);
  const source = path => readFileSync(new URL('../../../packages/remote/deploy/' + path, import.meta.url), 'utf8');
  const base = name => source('k8s/base/' + name + '.yaml').replace('metadata:\n', 'metadata:\n  namespace: ' + namespace + '\n');
  assert.equal(jobPolicy.trim(), base('networkpolicy-job').trim());
  assert.equal(job.trim(), base('migration-job').replace('name: remote-sql', 'name: ' + sql.metadata.name).trim());
  assert.equal(sql.metadata.namespace, namespace);
  assert.match(sql.metadata.name, /^remote-sql-[a-z0-9]+$/);
  // The Job script and the files it mounts come from two lists: they must name the same files.
  const applied = [.../for script in ([^;]+); do/.exec(job)[1].matchAll(/\/sql\/(\S+)/g)].map(([, file]) => file);
  assert.deepEqual(Object.keys(sql.data), applied);
  assert.equal(applied.at(-1), 'session-revocations.sql');
  for (const [name, text] of Object.entries(sql.data)) assert.equal(text, source('sql/' + name));
  assert.equal(render(values, tier).stderr.trim(), 'out');
  assert.equal(readFileSync(join(out, 'rollout.yaml'), 'utf8'), rollout);
});

test('both tiers reserve platform names while permitting direct names below the public base', t => {
  const base = 'pages-sent-tech.ca';
  for (const tier of ['preprod', 'prod']) {
    const { out, render } = fixture(t);
    const result = render({ ...values, PAGES_OWN_DOMAINS: 'pages-domains-' + tier,
      REMOTE_UTC_ERROR_BOUND_MS: tier === 'preprod' ? '100' : '200' }, tier);
    assert.equal(result.status, 0, result.stderr);
    const rollout = readFileSync(join(out, 'rollout.yaml'), 'utf8').split('\n---\n').map(JSON.parse);
    const config = rollout.find(d => d.data?.['config.json']).data['config.json'];
    const slot = parseConfig(config).modules[1];
    assert.deepEqual(slot.refusedDomains, ['sent-tech.ca']);
    assert.ok(isOwnDomain('essai.' + base, slot));
    for (const host of [base, '01234567-1234-1234-1234-123456789abc.' + base, 'preprod.' + base,
      'x.preprod.' + base, 'x.essai.' + base, 'sent-tech.ca', 'x.sent-tech.ca']) {
      assert.equal(isOwnDomain(host, slot), false, `${tier} ${host}`);
    }
    const shadow = JSON.parse(config);
    // A fixed host must remain reserved even if it is on another port.
    shadow.modules[0].hosts = ['essai.' + base];
    assert.throws(() => parseConfig(JSON.stringify(shadow)), /invalid refusedDomains/);
  }
});

test('own domains install their register and mount the short-lived token only in Pages', t => {
  const { out, render } = fixture(t);
  const namespace = 'pages-domains-preprod';
  assert.equal(render({ ...values, PAGES_OWN_DOMAINS: namespace }).status, 0);
  const rollout = readFileSync(join(out, 'rollout.yaml'), 'utf8').split('\n---\n').map(JSON.parse);
  const config = parseConfig(rollout.find(d => d.data?.['config.json']).data['config.json']);
  assert.equal(config.modules[1].hosts.at(-1), '{domain}');
  assert.equal(config.modules[1].options.PAGES_OWN_DOMAINS, namespace);
  const pod = rollout.find(d => d.kind === 'Deployment').spec.template.spec;
  const name = 'pages-domain-routes';
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(pod.containers.filter(c => c.volumeMounts.some(m => m.name === name)).map(c => c.name), ['pages']);
  assert.deepEqual(pod.containers[1].volumeMounts.find(m => m.name === name), {
    name, mountPath: '/var/run/secrets/kubernetes.io/serviceaccount', readOnly: true,
  });
  assert.deepEqual(pod.volumes.find(v => v.name === name).projected, { defaultMode: 0o440, sources: [
    { serviceAccountToken: { expirationSeconds: 3600, path: 'token' } },
    { configMap: { name: 'kube-root-ca.crt', items: [{ key: 'ca.crt', path: 'ca.crt' }] } },
  ] });
  const sql = readFileSync(join(out, 'migration.yaml'), 'utf8');
  assert.match(sql, /CREATE TABLE pages_app\.domains/);
  assert.match(sql, /LANGUAGE plpgsql AS \$\$/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON pages_app\.domains TO pages_runtime/);
});

test('rejects missing, duplicate and invalid reviewed policies for both tiers', t => {
  const { out, render } = fixture(t);
  for (const tier of ['preprod', 'prod']) {
    const input = { ...values, REMOTE_UTC_ERROR_BOUND_MS: tier === 'prod' ? '200' : '100' };
    for (const text of [null, policyText.replace('"version": 1', '"version": 1, "version": 1'),
      JSON.stringify({ ...readPolicy, lookupTimeoutMs: 5001 })]) {
      // Substitute only the policy read in the renderer process. The checkout stays intact.
      const hook = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const read = fs.readFileSync;
        fs.readFileSync = (path, ...args) => {
          if (!String(path).endsWith('/public-reads/${policyFile}')) return read(path, ...args);
          const text = ${JSON.stringify(text)};
          if (text === null) throw new Error('ENOENT');
          return text;
        };
        syncBuiltinESMExports();
      `;
      const result = render(input, tier, [], digest, out, ['--import', 'data:text/javascript,' + encodeURIComponent(hook)]);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'PAGES_PUBLIC_READS_JSON');
      assert.deepEqual(readdirSync(out), []);
    }
  }
});

test('validates a closed v1 policy including subordinate scopes and operational bounds', () => {
  assert.deepEqual(parseReadPolicy(readPolicy), readPolicy);
  for (const patch of [
    { version: 2 }, { route: 'pages-files' }, { addressSource: 'x-forwarded-for' }, { paused: 'false' },
    { unknown: true }, { maxKeysPerMap: 8193 }, { lookupTimeoutMs: 0 },
    { visitorPauseSeconds: 61 }, { retrySeconds: -1 },
    { all: { ...readPolicy.all, perSecond: Number.MAX_SAFE_INTEGER + 1 } },
    { all: { ...readPolicy.all, inFlight: 49 } }, { page: { ...readPolicy.page, inFlight: 37 } },
    { page: { ...readPolicy.page, burst: readPolicy.all.burst + 1 } },
    { visitor: { ...readPolicy.visitor, inFlight: readPolicy.all.inFlight + 1 } },
    { visitor: { ...readPolicy.visitor, extra: 5 } }, { visitor: [] },
  ]) assert.throws(() => parseReadPolicy({ ...readPolicy, ...patch }), /^Error: PAGES_PUBLIC_READS_JSON$/);
});

test('the Pages Job applies the files as their owner, then tries the changes of the server with its login', t => {
  const { root, out, render } = fixture(t);
  assert.equal(render().status, 0);
  const [, , remoteJob, sqlMap, text] = readFileSync(join(out, 'migration.yaml'), 'utf8').split('\n---\n');
  const sql = JSON.parse(sqlMap), { metadata, spec: job } = JSON.parse(text);
  const { containers: [container], volumes, ...pod } = job.template.spec;
  assert.equal(metadata.name, 'pages-migration');
  // The image, resources, account and network label of the Job that the platform already admits.
  for (const line of ['image: ' + container.image, 'serviceAccountName: ' + pod.serviceAccountName,
    'app.kubernetes.io/name: ' + job.template.metadata.labels['app.kubernetes.io/name'],
    ...['cpu', 'memory'].flatMap(k => ['requests', 'limits'].map(r => k + ': ' + container.resources[r][k]))]) {
    assert.match(remoteJob, new RegExp('^ *' + line + '$', 'm'));
  }
  assert.deepEqual([pod.restartPolicy, pod.automountServiceAccountToken], ['Never', false]);
  assert.deepEqual([job.backoffLimit, job.activeDeadlineSeconds], [0, 300]);
  assert.deepEqual(volumes.map(v => v.configMap?.name ?? v.projected.sources.map(s => [s.secret.name, ...s.secret.items.map(i => i.path)])),
    [[['pages-db', 'DATABASE_URL']], sql.metadata.name]);
  assert.match(sql.metadata.name, /^pages-sql-[a-z0-9]+$/);
  assert.deepEqual(Object.keys(sql.data), ['install.sql', 'check.sql']);
  const file = readFileSync(new URL('../../../packages/pages/server/v1/migrations/0010_public_pages.sql', import.meta.url), 'utf8');
  assert.equal(sql.data['install.sql'].split(file).length, 2);
  assert.match(sql.data['check.sql'], /ROLLBACK;\n$/);
  assert.doesNotMatch(sql.data['check.sql'], /COMMIT/);
  // Kubernetes gives one $ for $$, and would read a single $( as one of its own variables.
  const [script] = container.args;
  assert.doesNotMatch(script.replaceAll('$$', ''), /\$/);
  writeFileSync(join(root, 'DATABASE_URL'), 'server');
  const run = refused => spawnSync('sh', ['-ec', `psql() { echo "$*"; case "$*" in *${refused}) return 3; esac; }\n` +
    script.replaceAll('$$', '$').replaceAll('/run/pages/credentials', root)], { encoding: 'utf8' });
  const calls = ['server -X -v ON_ERROR_STOP=1 -q -f /sql/install.sql', 'server -X -v ON_ERROR_STOP=1 -q -f /sql/check.sql',
    'Pages migrations applied and checked'];
  for (const [refused, status, count] of [['none', 0, 3], ['install.sql', 3, 1], ['check.sql', 3, 2]]) {
    const result = run(refused);
    assert.deepEqual([result.status, result.stdout], [status, calls.slice(0, count).join('\n') + '\n'], result.stderr);
  }
});

test('the rendered preload stops the default CMD before the entry or its migration executes', t => {
  const { root, out, render } = fixture(t);
  assert.equal(render().status, 0);
  const docs = readFileSync(join(out, 'rollout.yaml'), 'utf8').split('\n---\n').map(s => JSON.parse(s));
  const { containers } = docs.find(d => d.kind === 'Deployment').spec.template.spec;
  const main = fileURLToPath(new URL('../main.ts', import.meta.url));
  const cwd = join(root, 'api');
  mkdirSync(join(cwd, 'dist'), { recursive: true });
  writeFileSync(join(cwd, 'dist/index.js'), "console.log('entry'); require('./migrate.js')");
  writeFileSync(join(cwd, 'dist/migrate.js'),
    "new (require('node:sqlite').DatabaseSync)('canary.db').exec('CREATE TABLE product(id INTEGER)')");
  const run = (args, env) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 3000 });
  for (const { env, args } of containers) {
    if (!env) continue;
    const core = Object.fromEntries(env.map(({ name, value }) => [name, value.replace(args[0], main)]));
    const db = { ...core, DATABASE_URL: 'postgres://127.0.0.1:5432/canary' };
    for (const [argv, settings, message] of [
      [['dist/index.js'], core, 'invalid core command'],
      [['dist/index.js'], db, 'invalid core command'],
      [[main, ...args.slice(1)], db, 'invalid DATABASE_URL'],
      [[main, 'dist/index.js'], core, 'usage: serve --config <file> | worker --config <file> --slot <id>'],
    ]) {
      const result = run(argv, settings);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr.trim(), message);
    }
  }
  assert.deepEqual(readdirSync(cwd), ['dist']);
  const control = run(['dist/index.js'], {});
  assert.equal(control.status, 0, control.stderr);
  assert.equal(control.stdout, 'entry\n');
  assert.ok(statSync(join(cwd, 'canary.db')).size > 0);
});

test('rejects bad input before writing and reports just the field', t => {
  const { out, render } = fixture(t);
  for (const [field, data, tier, args, image] of [
    ['REMOTE_PINNED_NODE_ID', { ...values, REMOTE_PINNED_NODE_ID: 'staged-node' }],
    ['REMOTE_PINNED_NODE_ID', { ...values, REMOTE_PINNED_NODE_ID: 'node-from-the-receipt' }],
    ['REMOTE_PINNED_NODE_ID', { ...values, REMOTE_PINNED_NODE_ID: 'not a node' }],
    ['REMOTE_OWNER_USER_ID', { ...values, REMOTE_OWNER_USER_ID: 'example-owner', REMOTE_AUTH_ALLOWED_USER_IDS: 'example-owner' }],
    ['REMOTE_AUTH_ALLOWED_USER_IDS', { ...values, REMOTE_AUTH_ALLOWED_USER_IDS: 'someone-else' }],
    ['REMOTE_V1_EXPIRES_AT', { ...values, REMOTE_V1_EXPIRES_AT: '' }],
    ['REMOTE_V1_EXPIRES_AT', { ...values, REMOTE_V1_EXPIRES_AT: '   ' }],
    ['REMOTE_V1_EXPIRES_AT', { ...values, REMOTE_V1_EXPIRES_AT: null }],
    ['REMOTE_V1_EXPIRES_AT', { ...values, REMOTE_V1_EXPIRES_AT: '2020-01-01T00:00:00Z' }],
    ['REMOTE_V1_EXPIRES_AT', { ...values, REMOTE_V1_EXPIRES_AT: new Date(Date.now() + 15 * 86400000).toISOString() }],
    ['REMOTE_UTC_ERROR_BOUND_MS', { ...values, REMOTE_UTC_ERROR_BOUND_MS: '101' }],
    ['REMOTE_UTC_ERROR_BOUND_MS', { ...values, REMOTE_UTC_ERROR_BOUND_MS: '251' }, 'prod'],
    ['REMOTE_PINNED_NODE_ID', { ...values, REMOTE_PINNED_NODE_ID: 'staged-node' }, 'prod'],
    ['REMOTE_OWNER_USER_ID', { ...values, REMOTE_OWNER_USER_ID: undefined }],
    ['PAGES_REPORT_CONTACT', remoteValues],
    ['PAGES_REPORT_CONTACT', { ...remoteValues, REMOTE_UTC_ERROR_BOUND_MS: '200' }, 'prod'],
    ['PAGES_REPORT_CONTACT', { ...values, PAGES_REPORT_CONTACT: 'missing-address' }],
    ['PAGES_REPORT_CONTACT', { ...values, PAGES_REPORT_CONTACT: 'reports@example.org' }],
    ['DATABASE_URL', { ...values, DATABASE_URL: 'private' }],
    ['values', '{'],
    ['values', '{"REMOTE_OWNER_USER_ID":"private",' + JSON.stringify(values).slice(1)],
    ['tier', values, 'unknown'],
    ['command', values, 'preprod', ['--command', 'dist/index.js']],
    ['digest', values, 'preprod', [], 'sha256:' + '0'.repeat(64)],
    ['digest', values, 'preprod', ['--digest', digest]],
  ]) {
    const result = render(data, tier, args, image);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, field + '\n');
    assert.deepEqual(readdirSync(out), []);
  }
});

test('passes the workstation client of the values to Remote and omits it otherwise', t => {
  const { out, render } = fixture(t);
  const options = extra => {
    const result = render({ ...values, ...extra });
    assert.equal(result.status, 0, result.stderr);
    const docs = readFileSync(join(out, 'rollout.yaml'), 'utf8').split('\n---\n').map(s => JSON.parse(s));
    rmSync(out, { recursive: true });
    const config = docs.find(d => d.kind === 'ConfigMap' && Object.hasOwn(d.data, 'config.json')).data['config.json'];
    return parseConfig(config).modules[0].options;
  };
  assert.equal(options({ REMOTE_WORKSTATION_CLIENT_ID: 'remote-workstation' }).REMOTE_WORKSTATION_CLIENT_ID, 'remote-workstation');
  assert.equal(Object.hasOwn(options({}), 'REMOTE_WORKSTATION_CLIENT_ID'), false);
  for (const bad of ['', 'remote', 'two words', 'x'.repeat(257)]) {
    const result = render({ ...values, REMOTE_WORKSTATION_CLIENT_ID: bad });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'REMOTE_WORKSTATION_CLIENT_ID\n');
  }
});

test('accepts example values only in a rehearsal', t => {
  const { render } = fixture(t);
  const staged = { ...values, REMOTE_PINNED_NODE_ID: 'staged-node' };
  assert.equal(render(staged, 'prod').status, 1);
  assert.equal(render(staged, 'prod', ['--rehearsal']).status, 0);
});

test('renders both tiers without REMOTE_V1_EXPIRES_AT and omits the key', t => {
  const { REMOTE_V1_EXPIRES_AT: _expiry, ...withoutExpiry } = values;
  for (const tier of ['preprod', 'prod']) {
    const { out, render } = fixture(t);
    const input = tier === 'prod' ? { ...withoutExpiry, REMOTE_UTC_ERROR_BOUND_MS: '200' } : withoutExpiry;
    const result = render(input, tier);
    assert.equal(result.status, 0, result.stderr);
    const docs = readFileSync(join(out, 'rollout.yaml'), 'utf8').split('\n---\n').map(s => JSON.parse(s));
    const text = docs.find(d => d.kind === 'ConfigMap' && Object.hasOwn(d.data, 'config.json')).data['config.json'];
    const [local] = parseConfig(text).modules;
    assert.equal(Object.hasOwn(local.options, 'REMOTE_V1_EXPIRES_AT'), false);
    assert.equal(text.includes('REMOTE_V1_EXPIRES_AT'), false);
  }
});

test('rollout accepts the nginx part as an argument and refuses a pod above 1000m', () => {
  const part = cpuMilli => ({ cpuMilli, container: { name: 'pages-files', resources: { limits: { cpu: cpuMilli + 'm' } } },
    volumes: [{ name: 'pages-files-tmp' }], documents: [{ kind: 'FakeFiles' }] });
  for (const example of ['preproduction', 'production']) {
    const text = readFileSync(new URL('../examples/' + example + '.json', import.meta.url), 'utf8');
    const config = parseConfig(text);
    const today = config.host.cpuMilli + config.modules[1].limits.cpuMilli;
    assert.equal(today + 200, 1000, example);
    const plain = rollout('ns', digest, text, config);
    assert.equal(plain, rollout('ns', digest, text, config, undefined));
    const plainDocs = plain.split('\n---\n').map(s => JSON.parse(s));
    assert.equal(plainDocs.find(d => d.kind === 'Deployment').spec.template.spec.containers.length, 2);
    const withNginx = rollout('ns', digest, text, config, part(200)).split('\n---\n').map(s => JSON.parse(s));
    assert.deepEqual(withNginx.map(d => d.kind), ['NetworkPolicy', 'ConfigMap', 'Service', 'Service', 'FakeFiles', 'Deployment']);
    const spec = withNginx.find(d => d.kind === 'Deployment').spec.template.spec;
    assert.deepEqual(spec.containers.map(c => c.name), ['remote', 'pages', 'pages-files']);
    assert.ok(spec.volumes.some(v => v.name === 'pages-files-tmp'));
    const rendered = spec.containers.slice(0, 2).reduce((sum, c) => sum + Number(c.resources.limits.cpu.slice(0, -1)), 0);
    assert.equal(rendered, today);
    assert.equal(rendered + 200, 1000);
    assert.throws(() => rollout('ns', digest, text, config, part(201)), /above 1000m/);
    const announced = part(200);
    announced.container.resources.limits.cpu = '500m';
    assert.throws(() => rollout('ns', digest, text, config, announced), /invalid nginx part/);
    const unlabelled = part(200);
    delete unlabelled.container.resources;
    assert.throws(() => rollout('ns', digest, text, config, unlabelled), /invalid nginx part/);
    assert.throws(() => rollout('ns', digest, text, config, { cpuMilli: 200 }), /invalid nginx part/);
  }
});

function filesExpectation(namespace, texts, socketDir) {
  const name = 'pages-files-' + createHash('sha256').update(JSON.stringify(texts)).digest('hex').slice(0, 16);
  const labels = { 'app.kubernetes.io/name': 'remote' };
  const probe = (periodSeconds, failureThreshold) => ({ httpGet: { path: '/livez', port: 'files-health' },
    periodSeconds, timeoutSeconds: 2, failureThreshold });
  return { cpuMilli: 200,
    container: { name: 'pages-files',
      image: 'ghcr.io/rhanka/base/web@sha256:e57c04b74900e2d844742ff579429b2d0c1cc05d681d3d2ff1ccaf1c9b41df70',
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      resources: { requests: { cpu: '10m', memory: '32Mi' }, limits: { cpu: '200m', memory: '256Mi' } },
      volumeMounts: [
        { name: 'pages-files', mountPath: '/etc/nginx', readOnly: true },
        { name: 'pages-files-tmp', mountPath: '/tmp' },
        { name: 'socket', mountPath: socketDir, readOnly: true },
      ],
      ports: [
        { name: 'files', containerPort: 8082 },
        { name: 'files-health', containerPort: 9092 },
      ],
      readinessProbe: probe(5, 2), livenessProbe: probe(10, 3) },
    volumes: [
      { name: 'pages-files', configMap: { name, defaultMode: 0o440 } },
      { name: 'pages-files-tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } },
    ],
    documents: [
      { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace }, immutable: true,
        data: { 'nginx.conf': texts[0], 'private-files.conf': texts[1], 'private-object.conf': texts[2], 'installation.conf': texts[3] } },
      { apiVersion: 'v1', kind: 'Service', metadata: { name: 'pages-files', namespace },
        spec: { type: 'ClusterIP', selector: labels, ports: [{ name: 'files', port: 8082, targetPort: 'files' }] } },
      { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'pages-files', namespace },
        spec: { podSelector: { matchLabels: labels }, policyTypes: ['Ingress'],
          ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
            ports: [{ protocol: 'TCP', port: 8082 }] }] } },
    ] };
}

test('filesPart is exactly the third container of STP-APPS section 1', () => {
  const texts = ['nginx-text', 'private-text', 'object-text', 'installation-text'];
  const part = filesPart('sentropic-apps-remote-preprod', texts, '/run/instance/slots/site');
  assert.deepEqual(part, filesExpectation('sentropic-apps-remote-preprod', texts, '/run/instance/slots/site'));
  for (const field of ['command', 'args', 'env', 'envFrom', 'lifecycle', 'startupProbe'])
    assert.equal(field in part.container, false, field);
  assert.equal(part.documents[1].spec.publishNotReadyAddresses, undefined);
  assert.equal('egress' in part.documents[2].spec, false);
  const changed = filesPart('ns', ['nginx-textx', texts[1], texts[2], texts[3]], '/run/instance/slots/site');
  assert.notEqual(changed.volumes[0].configMap.name, part.volumes[0].configMap.name);
  assert.equal(changed.documents[0].metadata.name, changed.volumes[0].configMap.name);
  const swapped = filesPart('ns', [texts[1], texts[0], texts[2], texts[3]], '/run/instance/slots/site');
  assert.notEqual(swapped.volumes[0].configMap.name, part.volumes[0].configMap.name);
  assert.throws(() => filesPart('ns', texts.slice(0, 2), '/run/instance/slots/site'), /invalid files/);
  assert.throws(() => filesPart('', texts, '/run/instance/slots/site'), /invalid files/);
  assert.throws(() => filesPart('ns', texts, 'relative'), /invalid files/);
  assert.equal(readNginxFiles('no-such-tier'), null);
  const text = readFileSync(new URL('../examples/preproduction.json', import.meta.url), 'utf8');
  const docs = rollout('ns', digest, text, parseConfig(text), part).split('\n---\n').map(s => JSON.parse(s));
  assert.deepEqual(docs.map(d => d.kind),
    ['NetworkPolicy', 'ConfigMap', 'Service', 'Service', 'ConfigMap', 'Service', 'NetworkPolicy', 'Deployment']);
  const spec = docs.find(d => d.kind === 'Deployment').spec.template.spec;
  assert.deepEqual(spec.containers[2], part.container);
  assert.deepEqual(spec.volumes.slice(-2), part.volumes);
});

test('a tier installation file renders form B; without it the bytes are the form A bytes', t => {
  const { root, out, render } = fixture(t);
  const parent = fileURLToPath(new URL('./files/', import.meta.url));
  const tierDir = join(parent, 'preprod'), installationPath = join(tierDir, 'installation.conf');
  const parentExisted = existsSync(parent);
  const previous = existsSync(installationPath) ? readFileSync(installationPath, 'utf8') : null;
  const restore = () => {
    if (previous === null) {
      rmSync(tierDir, { recursive: true, force: true });
      if (!parentExisted) rmSync(parent, { recursive: true, force: true });
    } else writeFileSync(installationPath, previous);
  };
  t.after(restore);
  rmSync(installationPath, { force: true });
  const plain = render();
  assert.equal(plain.status, 0, plain.stderr);
  const formA = readFileSync(join(out, 'rollout.yaml'), 'utf8');
  const readGeneric = name => readFileSync(new URL('../../../packages/artifacts/nginx/' + name, import.meta.url), 'utf8');
  const invented = readGeneric('installation.example.conf') + '# invented tier for render.test\n';
  mkdirSync(tierDir, { recursive: true });
  writeFileSync(installationPath, invented);
  const outB = join(root, 'out-b');
  mkdirSync(outB, { mode: 0o755 });
  const result = render(values, 'preprod', [], digest, outB);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const rolloutText = readFileSync(join(outB, 'rollout.yaml'), 'utf8');
  assert.equal(readFileSync(join(outB, 'migration.yaml'), 'utf8'), readFileSync(join(out, 'migration.yaml'), 'utf8'));
  assert.equal(rolloutText.split(digest).length - 1, 2);
  const namespace = 'sentropic-apps-remote-preprod';
  const texts = [readGeneric('nginx.conf'), readGeneric('private-files.conf'), readGeneric('private-object.conf'), invented];
  const expected = filesExpectation(namespace, texts, '/run/instance/slots/site');
  const docs = rolloutText.split('\n---\n').map(s => JSON.parse(s));
  assert.ok(docs.every(d => d.metadata.namespace === namespace));
  assert.deepEqual(docs.map(d => d.kind).sort(),
    ['ConfigMap', 'ConfigMap', 'Deployment', 'NetworkPolicy', 'NetworkPolicy', 'Service', 'Service', 'Service']);
  const map = docs.find(d => d.metadata.name === expected.volumes[0].configMap.name);
  assert.deepEqual(map, expected.documents[0]);
  assert.deepEqual(Object.keys(map.data), ['nginx.conf', 'private-files.conf', 'private-object.conf', 'installation.conf']);
  assert.match(map.data['nginx.conf'], /error_log stderr emerg;/);
  assert.match(map.data['installation.conf'], /listen 8082 sndbuf=32k;/);
  assert.deepEqual(docs.find(d => d.kind === 'Service' && d.metadata.name === 'pages-files'), expected.documents[1]);
  assert.deepEqual(docs.find(d => d.kind === 'NetworkPolicy' && d.metadata.name === 'pages-files'), expected.documents[2]);
  const spec = docs.find(d => d.kind === 'Deployment').spec.template.spec;
  assert.deepEqual(spec.containers.map(c => c.name), ['remote', 'pages', 'pages-files']);
  assert.deepEqual(spec.containers[2], expected.container);
  assert.equal(spec.containers.reduce((sum, c) => sum + Number(c.resources.limits.cpu.slice(0, -1)), 0), 1000);
  assert.equal(spec.volumes.length, 2 + Object.keys(keys).length + 2);
  assert.deepEqual(spec.volumes.slice(-2), expected.volumes);
  const specA = formA.split('\n---\n').map(s => JSON.parse(s)).find(d => d.kind === 'Deployment').spec.template.spec;
  assert.deepEqual(spec.containers.slice(0, 2), specA.containers);
  assert.deepEqual(spec.volumes.slice(0, -2), specA.volumes);
  rmSync(installationPath);
  const outC = join(root, 'out-c');
  mkdirSync(outC, { mode: 0o755 });
  assert.equal(render(values, 'preprod', [], digest, outC).status, 0);
  assert.equal(readFileSync(join(outC, 'rollout.yaml'), 'utf8'), formA);
});
