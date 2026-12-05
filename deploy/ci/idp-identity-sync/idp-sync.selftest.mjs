import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBundle, postgresImage, s5cmdImage } from './bundle-checks.mjs';
import { runTests } from './run.selftest.mjs';
import { workflowTests } from './workflow.selftest.mjs';
import { sessionPreflightTests } from './session-preflight.selftest.mjs';
const { parseAllDocuments } = createRequire('/tmp/idp-tools/package.json')('yaml');
const load = file => parseAllDocuments(readFileSync(file, 'utf8')).map(doc => { assert.deepEqual(doc.errors, []); return doc.toJS(); }).filter(Boolean);
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`PASS: ${name}`); };
const bundles = {};
const filesUnder = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = join(directory, entry.name);
  return entry.isDirectory() ? filesUnder(path) : [path];
});
// The pgbackup initContainer and upload container are shell, and a shell script
// that is only pattern-matched can still be wrong at run time. These execute the
// rendered scripts against stub binaries, so a claim about a failure path is
// proven by an exit status rather than a regex.
const shellStubs = (root, stubs) => {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
};
const runScript = (script, { root, bin }) => spawnSync('sh', ['-c', script.replaceAll('/work', `${root}/work`)], {
  encoding: 'utf8',
  env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, S3_BUCKET: 'bkt', S3_ENDPOINT: 'https://s3' },
});
// A container `command` is [ sh, -c, <script> ]; joining the whole array would
// hand `sh -c` the program name as if it were shell source.
const scriptOf = container => container.command.slice(2).join('\n');
const readIfAny = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
check('no legacy AWS CLI image or apk installation in Kubernetes sources and Makefile', () => {
  for (const file of [...filesUnder('deploy/k8s'), 'Makefile']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /amazon\/aws-cli|\bapk\s+add\b[^;&|]*\baws-cli\b/, file);
  }
});
const assertParentSyncObjects = (parent, children, images) => {
  for (const child of children) {
    const expected = structuredClone(child);
    if (expected.kind === 'CronJob') {
      const replica = expected.spec.jobTemplate.spec.template.spec.initContainers?.find(c => c.name === 'replica-sync');
      const pin = images.find(image => replica?.image === `${image.name}:main`);
      if (pin) {
        assert.deepEqual(Object.keys(pin).sort(), ['digest', 'name']);
        assert.match(pin.digest, /^sha256:[a-f0-9]{64}$/);
        replica.image = `${pin.name}@${pin.digest}`;
      }
    }
    assert.deepEqual(parent.find(o => o.kind === child.kind && o.metadata.name === child.metadata.name), expected);
  }
};
for (const tier of ['prod', 'preprod']) {
  bundles[tier] = load(`/rendered/${tier}.yaml`);
  check(`${tier} kustomize bundle safety`, () => checkBundle(bundles[tier], tier));
  const parent = load(`/rendered/${tier}-parent.yaml`);
  const images = load(`deploy/k8s/overlays/${tier}/kustomization.yaml`)[0].images ?? [];
  check(`${tier} parent overlay includes exact sync objects with its declared image pin`,
    () => assertParentSyncObjects(parent, bundles[tier], images));
  check(`${tier} parent parity rejects sync activation`, () => {
    const changed = structuredClone(parent);
    const name = bundles[tier].find(o => o.kind === 'CronJob').metadata.name;
    changed.find(o => o.kind === 'CronJob' && o.metadata.name === name).spec.suspend = false;
    assert.throws(() => assertParentSyncObjects(changed, bundles[tier], images));
  });
  if (tier === 'preprod') check('preprod parent parity rejects an undeclared replica image', () => {
    const changed = structuredClone(parent);
    changed.find(o => o.kind === 'CronJob' && o.metadata.name === 'sentropic-idp-identity-sync')
      .spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'replica-sync').image = 'unapproved:tag';
    assert.throws(() => assertParentSyncObjects(changed, bundles[tier], images));
  });
  check(`${tier} parent overlay pgbackup uses approved pinned Postgres and s5cmd images`, () => {
    const backups = load(`/rendered/${tier}-parent.yaml`).filter(o => o.kind === 'CronJob' && o.metadata.name === 'pgbackup');
    assert.equal(backups.length, 1);
    const pod = backups[0].spec.jobTemplate.spec.template.spec;
    assert.deepEqual(pod.initContainers.map(c => [c.name, c.image]), [['dump', postgresImage]]);
    assert.deepEqual(pod.containers.map(c => [c.name, c.image]), [['upload', s5cmdImage]]);
  });
  check(`${tier} parent overlay pgbackup dumps app, pages and remote into per-database objects`, () => {
    const pod = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'CronJob' && o.metadata.name === 'pgbackup').spec.jobTemplate.spec.template.spec;
    const script = pod.initContainers[0].command.join('\n');
    // Explicit set, never every database: pages_rehearsal is disposable by design.
    assert.match(script, /for db in app pages remote; do/);
    assert.doesNotMatch(script, /pages_rehearsal/);
    assert.match(script, /s3:\/\/%s\/%s\/%s\.sql\.gz/);
    // One timestamp for the whole run, so a restore can pair the three objects.
    assert.match(script, /echo "\$ts" > \/work\/ts/);
    // Each database is dumped, uploaded and judged independently: a missing or
    // failing database must never stop the `app` dump from uploading. `set -e`
    // here would make one failed database abort the whole backup.
    assert.doesNotMatch(script, /set -eu/);
    assert.match(script, /pg_dump --no-owner --no-privileges "\$db"/);
    // A database the bootstrap Job has not created yet is skipped, not fatal.
    assert.match(script, /does not exist yet/);
    // The uploader sends every dump that succeeded, then decides red last: an
    // initContainer exit code cannot be used, since a failing one blocks the
    // upload container from starting.
    assert.match(scriptOf(pod.containers[0]), /if \[ -s \/work\/upload\.cmd \]; then\n\s+\/s5cmd .* run \/work\/upload\.cmd/);
    assert.match(scriptOf(pod.containers[0]), /exit "\$rc"/);
    // The dump client no longer pins a single database.
    assert.equal(pod.initContainers[0].env.find(e => e.name === 'PGDATABASE'), undefined);
    assert.equal(pod.initContainers[0].env.find(e => e.name === 'PGUSER').value, 'app');
  });
  check(`${tier} pgbackup reaches s5cmd at its absolute path, never through $PATH`, () => {
    const pod = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'CronJob' && o.metadata.name === 'pgbackup').spec.jobTemplate.spec.template.spec;
    // peakcom/s5cmd ships the binary at /s5cmd, outside $PATH, and this container
    // replaces the image entrypoint with `sh -c`: a bare `s5cmd` exits 127 and
    // every dump is lost. The restore path already calls it absolutely.
    const upload = scriptOf(pod.containers[0]);
    assert.doesNotMatch(upload, /(?:^|[\s;&|])s5cmd\b/m);
    const root = mkdtempSync(join(tmpdir(), 'pgbackup-path-'));
    try {
      // Prove it, don't just match it: the stub exists only as an absolute
      // /s5cmd-shaped file, so `sh` resolves nothing on $PATH and a bare token
      // returns 127 here exactly as in the image. `/work` is unwritable in this
      // sandbox, so the script's absolute prefix is rewritten to the scratch root.
      const bin = shellStubs(root, {});
      writeFileSync(join(root, 's5cmd'), `#!/bin/sh\nprintf 'argv: %s\\n' "$*" >> ${join(root, 's5cmd.log')}\n`);
      chmodSync(join(root, 's5cmd'), 0o755);
      mkdirSync(join(root, 'work'), { recursive: true });
      writeFileSync(join(root, 'work', 'ts'), '20261022T020015Z');
      writeFileSync(join(root, 'work', 'failures'), '');
      writeFileSync(join(root, 'work', 'upload.cmd'), 'cp /work/app/20261022T020015Z.sql.gz s3://bkt/app/20261022T020015Z.sql.gz\n');
      const result = runScript(upload.replaceAll('/s5cmd', join(root, 's5cmd')), { root, bin });
      assert.equal(result.status, 0, `upload must succeed with an absolute-only s5cmd: ${result.stderr}`);
      assert.match(readIfAny(join(root, 's5cmd.log')), /run /, 'the upload must have reached s5cmd run');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  check(`${tier} app-database Job passes passwords as psql variables, never as SQL text`, () => {
    const job = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'Job' && o.metadata.name.startsWith('postgres-app-dbs'));
    assert.ok(job, 'the app-database Job must be in the overlay');
    // A Job's pod template is immutable, so the name carries a content version:
    // an updated manifest then creates a new Job instead of failing the apply.
    assert.match(job.metadata.name, /^postgres-app-dbs-v[0-9]+$/);
    const script = job.spec.template.spec.containers[0].command.join('\n');
    // A quote or a backslash in a generated password must not break the
    // statement, so the value travels in a psql variable and :'name' does the
    // literal quoting. Shell interpolation into a literal is the bug.
    assert.doesNotMatch(script, /PASSWORD '\$\{/);
    assert.match(script, /PASSWORD :'pages_pw'/);
    assert.match(script, /PASSWORD :'pages_rehearsal_pw'/);
    assert.match(script, /PASSWORD :'remote_pw'/);
    for (const key of ['PAGES_APP_PASSWORD', 'PAGES_REHEARSAL_PASSWORD', 'REMOTE_APP_PASSWORD']) {
      assert.match(script, new RegExp(`-v [a-z_]+="\\$${key}"`), `${key} must be passed with -v`);
    }
    // psql does not expand variables inside DO $$, so the ALTERs stay outside it.
    assert.ok(script.indexOf("PASSWORD :'pages_pw'") > script.indexOf('$$;'));
    // No shell interpolation remains, so the heredoc is quoted.
    assert.match(script, /<<'SQL'/);
  });
}
check('pipeline Node and shell sources pass syntax checks', () => {
  for (const file of filesUnder('deploy/ci/idp-identity-sync').filter(file => /\.(mjs|sh)$/.test(file))) {
    const result = file.endsWith('.mjs') ? spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
      : spawnSync('sh', ['-n', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `syntax: ${file}`);
  }
  for (const objects of Object.values(bundles)) for (const cm of objects.filter(o => o.kind === 'ConfigMap')) {
    for (const [name, source] of Object.entries(cm.data)) if (name.endsWith('.sh')) {
      assert.equal(spawnSync('sh', ['-n'], { input: source }).status, 0, `syntax: ${name}`);
    }
  }
});
check('client host policy agrees with existing prod/preprod ingress hosts', () => {
  const cm = bundles.preprod.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'sentropic-idp-identity-sync-sql');
  const hosts = cm.data['host-map.csv'].trim().split('\n').slice(1).map(row => row.split(','));
  const ingressHosts = tier => load(`/rendered/${tier}-parent.yaml`).filter(o => o.kind === 'Ingress').flatMap(o => o.spec.rules.map(r => r.host));
  const prodHosts = ingressHosts('prod'), preprodHosts = ingressHosts('preprod');
  let checked = 0;
  for (const [prodHost, preprodHost] of hosts) if (prodHosts.includes(prodHost)) { assert(preprodHosts.includes(preprodHost)); checked++; }
  assert(checked >= 2, 'auth and sentropic host pairs must be governed by the ingress overlays');
});
const mutated = (tier, mutation) => { const copy = structuredClone(bundles[tier]); mutation(copy); assert.throws(() => checkBundle(copy, tier)); };
const cron = objects => objects.find(o => o.kind === 'CronJob');
check('reject armed export CronJob', () => mutated('prod', o => { cron(o).spec.suspend = false; }));
check('reject unpinned image', () => mutated('prod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].image = 'postgres:17-alpine'; }));
check('reject preprod prod-credential reference', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].env.find(e => e.name === 'PGPASSWORD').valueFrom.secretKeyRef.name = 'sentropic-idp-identity-reader'; }));
check('reject preprod real-run default', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].env.find(e => e.name === 'DRY_RUN').value = '0'; }));
check('reject preprod phase-1 real-run default', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.initContainers[3].env.find(e => e.name === 'DRY_RUN').value = '0'; }));
check('reject arbitrary-job delegation', () => mutated('prod', o => { o.find(x => x.kind === 'Role').rules[1].verbs.push('create'); }));
check('reject prod trigger namespace-wide pod logs', () => mutated('prod', o => { o.find(x => x.kind === 'Role').rules[2].resources.push('pods/log'); }));
check('reject s5cmd shell assumption', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.initContainers[1].command = ['sh', '-c']; }));
passed += await runTests(load, bundles);
workflowTests(check, load);
sessionPreflightTests(check, load);
if (!process.argv.includes('--output-probe')) check('selftest output contains no fixture audit or summary', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--output-probe'], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'selftest output probe failed');
  assert.doesNotMatch(result.stdout + result.stderr, /^\{"outcome"/m);
  assert.doesNotMatch(result.stdout + result.stderr, /^(export users=|anti-RCE:|replaced sentropic-idp-)/m);
});
console.log(`${passed} PASS, 0 failures`);
