import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBundle, checkProdRunnerMatchesServingApi, checkS5cmdArgv, postgresImage, prodApiImage, s5cmdImage } from './bundle-checks.mjs';
import { render } from './run-core.mjs';
import { runTests } from './run.selftest.mjs';
import { workflowTests } from './workflow.selftest.mjs';
import { sessionPreflightTests } from './session-preflight.selftest.mjs';
import { registrationTests } from './registration-selftest.mjs';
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
// rendered scripts against stub `psql`/`pg_dump`/`s5cmd` binaries, so every claim
// about a failure path is proven by an exit status rather than a regex.
const shellStubs = (root, stubs) => {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
};
// `logged` is the same script with its stdout (and stderr) redirected into
// /work/log from the line that initialises /work on, so a test can assert what a
// silent path DID log instead of assuming it printed at all. The anchor is the
// failure file: everything after it is the per-database loop.
const runScript = (script, { root, bin, logged = false }) => spawnSync('sh', ['-c', (logged
  ? script.replace(': > /work/failures', ': > /work/failures; exec 1>>/work/log 2>&1')
  : script).replaceAll('/work', `${root}/work`)], {
  encoding: 'utf8',
  env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, S3_BUCKET: 'bkt', S3_ENDPOINT: 'https://s3' },
});
const uploadLog = root => {
  try { return readFileSync(join(root, 's5cmd.log'), 'utf8'); } catch { return ''; }
};
// A container `command` is [ sh, -c, <script> ]; joining the whole array would
// hand `sh -c` the program name as if it were shell source.
const scriptOf = container => container.command.slice(2).join('\n');
check('no legacy AWS CLI image or apk installation in Kubernetes sources and Makefile', () => {
  for (const file of [...filesUnder('deploy/k8s'), 'Makefile']) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /amazon\/aws-cli|\bapk\s+add\b[^;&|]*\baws-cli\b/, file);
  }
});
// Kubernetes expands `$(VAR)` in container command/args, and `$$` is the escape
// for a literal `$` — so a bare `$$` dollar-quote reaches psql as a single `$`
// and the statement dies with `syntax error at or near "$"`. Named quotes
// ($roles$, $guard$) are not `$$` and survive. ConfigMap-mounted .sql files are
// not command/args and are intentionally not checked here.
check('no container command or args in deploy/k8s contains $$', () => {
  for (const file of filesUnder('deploy/k8s').filter(file => /\.ya?ml$/.test(file))) {
    const containers = [];
    const collect = node => {
      if (!node || typeof node !== 'object') return;
      for (const key of ['containers', 'initContainers']) if (Array.isArray(node[key])) containers.push(...node[key]);
      for (const value of Object.values(node)) if (value && typeof value === 'object') collect(value);
    };
    // A doc the strict parser rejects (the deliberately loose placeholder scalar
    // in 40-ui.yaml) cannot carry a walkable pod spec; skip it. The
    // kustomize-rendered bundles loaded below still cover what is applied.
    for (const doc of parseAllDocuments(readFileSync(file, 'utf8'))) {
      if (doc.errors.length > 0) continue;
      collect(doc.toJS());
    }
    for (const container of containers) {
      for (const part of [...(container.command ?? []), ...(container.args ?? [])]) {
        assert.doesNotMatch(String(part), /\$\$/, `${file}: container "${container.name}" command/args must not contain $$`);
      }
    }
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
  if (tier === 'prod') check('prod export runner uses the prod serving API image', () => {
    const runner = bundles[tier].find(o => o.kind === 'CronJob')
      .spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'export-replica').image;
    assert.equal(runner, prodApiImage, 'export runner must use the prod serving API digest');
    checkProdRunnerMatchesServingApi(parent, runner);
  });
  if (tier === 'prod') check('prod export runner drift from the serving API image fails', () => {
    const changed = structuredClone(parent);
    changed.find(o => o.kind === 'Deployment' && o.metadata.name === 'api')
      .spec.template.spec.containers[0].image = `ghcr.io/rhanka/sentropic-api@sha256:${'b'.repeat(64)}`;
    assert.throws(() => checkProdRunnerMatchesServingApi(changed, prodApiImage));
  });
  if (tier === 'prod') check('prod export runner image drift from the serving API image fails', () => {
    assert.throws(() => checkProdRunnerMatchesServingApi(parent, `ghcr.io/rhanka/sentropic-api@sha256:${'b'.repeat(64)}`));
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
    const script = scriptOf(pod.initContainers[0]);
    // Explicit set, never every database: pages_rehearsal is disposable by design.
    assert.match(script, /for db in app pages remote; do/);
    assert.doesNotMatch(script, /pages_rehearsal/);
    assert.match(script, /s3:\/\/%s\/%s\/%s\.sql\.gz/);
    // One timestamp for the whole run, so a restore can pair the three objects.
    assert.match(script, /echo "\$ts" > \/work\/ts/);
    // Each database is dumped, uploaded and judged independently: a missing or
    // failing database must never stop the `app` dump from uploading. A top-level
    // `set -e` would abort the whole loop, and a `set -e` INSIDE `if ( ... )` is
    // void by POSIX, so every failing step is chained with an explicit exit.
    assert.notEqual(script.split('\n').find(line => line.trim()), 'set -eu', 'set -e must not head the dump script');
    assert.doesNotMatch(script, /^ *set -e$/m, 'set -e is void inside a tested subshell; chain explicitly instead');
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
  check(`${tier} pgbackup upload calls s5cmd by absolute path, never bare`, () => {
    const pod = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'CronJob' && o.metadata.name === 'pgbackup').spec.jobTemplate.spec.template.spec;
    // peakcom/s5cmd ships the binary at /s5cmd, outside $PATH (the restore path
    // already calls it that way). A bare `s5cmd` exits 127 and loses every dump.
    const upload = scriptOf(pod.containers[0]);
    assert.doesNotMatch(upload, /(?:^|[\s;&|])s5cmd\b/m);
    assert.match(upload, /\/s5cmd --endpoint-url/);
    const root = mkdtempSync(join(tmpdir(), 'pgbackup-path-'));
    try {
      // Prove it, don't just match it: the stub exists ONLY as an absolute
      // /s5cmd-shaped file outside $PATH, so a bare token returns 127 here
      // exactly as in the image. `/work` is unwritable in this sandbox, so the
      // script's absolute prefix is rewritten to the scratch root.
      const bin = shellStubs(root, {});
      writeFileSync(join(root, 'abs-s5cmd'), `#!/bin/sh\nprintf 'argv: %s\\n' "$*" >> ${join(root, 's5cmd.log')}\n`);
      chmodSync(join(root, 'abs-s5cmd'), 0o755);
      mkdirSync(join(root, 'work'), { recursive: true });
      writeFileSync(join(root, 'work', 'ts'), '20261022T020015Z');
      writeFileSync(join(root, 'work', 'failures'), '');
      writeFileSync(join(root, 'work', 'upload.cmd'), 'cp /work/app/20261022T020015Z.sql.gz s3://bkt/app/20261022T020015Z.sql.gz\n');
      const result = runScript(upload.replaceAll('/s5cmd', join(root, 'abs-s5cmd')), { root, bin });
      assert.equal(result.status, 0, `upload must succeed with an absolute-only s5cmd: ${result.stderr}`);
      assert.match(uploadLog(root), /run /, 'the upload must have reached s5cmd run');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  check(`${tier} pgbackup dump fails closed on an empty dump and on a psql connection error`, () => {
    const pod = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'CronJob' && o.metadata.name === 'pgbackup').spec.jobTemplate.spec.template.spec;
    const dump = scriptOf(pod.initContainers[0]);
    // A 0-byte pg_dump gzips into a NON-empty .sql.gz, so `test -s` on the gzip
    // proves nothing; the dump file itself must be checked, and the check must
    // take that database down.
    assert.match(dump, /test -s "\/work\/\$db\/\$ts\.sql"/);
    // A psql connection/auth error prints no rows, so an `!= 1` test alone reads
    // it as "database does not exist" and silently skips a real backup: the exit
    // status is tested first, and separately from the value.
    assert.match(dump, /exists="\$\(psql -tAX -d postgres -c "[^"]+"\)" \\\n\s+\|\| \{/);
    const root = mkdtempSync(join(tmpdir(), 'pgbackup-dump-'));
    const read = name => { try { return readFileSync(join(root, 'work', name), 'utf8'); } catch { return ''; } };
    const run = stubs => {
      rmSync(join(root, 'work'), { recursive: true, force: true });
      // /work is the mounted emptyDir: it always exists in the pod.
      mkdirSync(join(root, 'work'), { recursive: true });
      const bin = shellStubs(root, stubs);
      const result = runScript(dump, { root, bin });
      return { ...result, upload: read('upload.cmd'), failures: read('failures') };
    };
    // The absent-database case is the only one that needs the log, so it is the
    // only one that asks for it; every other case keeps the plain streams.
    const runAbsent = stubs => {
      rmSync(join(root, 'work'), { recursive: true, force: true });
      mkdirSync(join(root, 'work'), { recursive: true });
      const result = runScript(dump, { root, bin: shellStubs(root, stubs), logged: true });
      return { ...result, upload: read('upload.cmd'), failures: read('failures'), skipped: read('log') };
    };
    // psql answers the catalog probe with 1 (the database exists); pg_dump
    // writes a plausible dump. `dump-empty` is a pg_dump that succeeds with no
    // output at all, and `psql-down` is a server that refuses the connection.
    const psqlOk = 'case "$*" in *"SELECT 1 FROM pg_database"*) echo 1 ;; esac\nexit 0';
    const dumpOk = 'for a in "$@"; do case "$a" in -*) ;; *) db="$a" ;; esac; done\nprintf "CREATE TABLE t();\\n"';
    try {
      // Baseline: every database present and dumped -> three queued uploads.
      let r = run({ psql: psqlOk, pg_dump: dumpOk });
      assert.equal(r.status, 0, `baseline dump must succeed: ${r.stderr}`);
      assert.equal(r.upload.trim().split('\n').length, 3, 'each verified dump is queued for upload');
      assert.equal(r.failures, '', 'a healthy run records no failure');
      // A 0-byte dump must fail that database, never be gzipped and uploaded.
      r = run({ psql: psqlOk, pg_dump: 'exit 0' });
      assert.match(r.failures, /app:dump failed/, 'a 0-byte dump is a dump failure');
      assert.doesNotMatch(r.upload, /\/app\//, 'a 0-byte dump must never be queued for upload');
      // A database that is genuinely absent is skipped, and says so. It must
      // leave with its OWN non-zero code (2): exiting 0 made the `if` log
      // "dumped <db>" for a database nothing was dumped from, and let the
      // ":missing" entry be overwritten by an unrelated dump failure.
      r = runAbsent({ psql: 'exit 0', pg_dump: dumpOk });
      assert.match(r.failures, /app:missing/, 'an absent database is a missing backup');
      assert.doesNotMatch(r.failures, /app:dump failed/, 'an absent database is not a dump failure');
      assert.doesNotMatch(r.skipped, /dumped app/, 'a skipped database must never be logged as dumped');
      assert.match(r.skipped, /app: database does not exist yet/, 'the skip says why');
      assert.equal(r.upload.trim(), '', 'nothing is queued when every database is absent');
      // A psql connection error returns non-zero and no rows: it must not be
      // reported as a database that does not exist yet.
      r = run({ psql: 'exit 2', pg_dump: dumpOk });
      assert.match(r.failures, /app:dump failed/, 'a psql connection error is a dump failure, not a missing database');
      assert.doesNotMatch(r.upload, /\/app\//, 'a connection error must never be queued for upload');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  check(`${tier} app-database Job passes passwords as psql variables, never as SQL text`, () => {
    const job = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'Job' && o.metadata.name.startsWith('postgres-app-dbs'));
    assert.ok(job, 'the app-database Job must be in the overlay');
    // No TTL: a completed Job that expires is recreated by the next `apply -k`,
    // which re-runs the SQL. Without it, the apply is a genuine no-op.
    assert.equal(job.spec.ttlSecondsAfterFinished, undefined, 'the Job must not expire');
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
    // psql does not expand variables inside the DO block, so the ALTERs stay
    // outside it. The block uses the NAMED dollar-quote $roles$: Kubernetes
    // expands a bare $$ in command/args to a single $, which reached psql as
    // `DO $ ... $;` and failed with `syntax error at or near "$"`.
    assert.match(script, /DO \$roles\$/);
    assert.ok(script.indexOf("PASSWORD :'pages_pw'") > script.indexOf('$roles$;'));
    // No shell interpolation remains, so the heredoc is quoted.
    assert.match(script, /<<'SQL'/);
  });
  check(`${tier} app-database Job reads passwords from the environment and refuses an empty one`, () => {
    const job = load(`/rendered/${tier}-parent.yaml`)
      .find(o => o.kind === 'Job' && o.metadata.name.startsWith('postgres-app-dbs'));
    const script = job.spec.template.spec.containers[0].command.join('\n');
    // A password on the command line is visible in the process list and in the
    // pod's audit trail. reader-role.sql is the reference: `\getenv` reads the
    // value from the environment and :'name' quotes it as a SQL literal.
    assert.doesNotMatch(script, /-v [a-z_]+="\$[A-Z_]+"/, 'a password must never be a psql -v argument');
    for (const [variable, psqlVar] of [['PAGES_APP_PASSWORD', 'pages_pw'],
      ['PAGES_REHEARSAL_PASSWORD', 'pages_rehearsal_pw'], ['REMOTE_APP_PASSWORD', 'remote_pw']]) {
      assert.match(script, new RegExp(`\\\\set ${psqlVar} ''`), `${variable} needs a \\set default`);
      assert.match(script, new RegExp(`\\\\getenv ${psqlVar} ${variable}`), `${variable} must be read with \\getenv`);
      // Empty string in the Secret is not absent: without the length guard the
      // Job would run ALTER ROLE ... PASSWORD '' and hand out a blank login.
      assert.match(script, new RegExp(`length\\(:'${psqlVar}'\\) > 0`), `${variable} must be refused when empty`);
    }
    // Roles and their passwords are one transaction; a half-applied run would
    // leave a LOGIN role behind with the previous password.
    assert.match(script, /BEGIN;/);
    assert.match(script, /COMMIT;/);
    assert.ok(script.indexOf('ALTER ROLE pages_app') > script.indexOf('BEGIN;'), 'ALTER ROLE must be inside the transaction');
    assert.ok(script.indexOf('COMMIT;') > script.indexOf('ALTER ROLE remote_app'), 'COMMIT must close after the last ALTER');
  });
}
check('pipeline Node and shell sources pass syntax checks', () => {
  const sources = [...filesUnder('deploy/ci/idp-identity-sync'), ...filesUnder('deploy/k8s/overlays/preprod/idp-identity-sync'), ...filesUnder('deploy/k8s/overlays/prod/idp-identity-sync')];
  for (const file of sources.filter(file => /\.(mjs|sh)$/.test(file))) {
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
check('collector image matches the Makefile-pinned Node 24 digest', () => {
  const pin = /IDP_SYNC_NODE_IMAGE := (node:24-bookworm-slim@sha256:[a-f0-9]{64})/.exec(readFileSync('Makefile', 'utf8'))?.[1];
  assert(pin, 'IDP_SYNC_NODE_IMAGE pin missing from Makefile');
  const collector = cron(bundles.preprod).spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'collect-registration');
  assert.equal(collector.image, pin);
});
check('registration platform lane ships only a neutral reference copy', () => {
  assert(!existsSync('deploy/k8s/idp-sync-registrations/namespaces.yaml'), 'namespaces are provisioned platform-side, never from this repo');
  const rbac = load('deploy/k8s/idp-sync-registrations/reader-rbac.yaml');
  const role = rbac.find(o => o.kind === 'Role');
  assert.equal(role.metadata.namespace, 'sentropic-idp-sync-registrations');
  assert.deepEqual(role.rules, [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get', 'list'] }]);
  const binding = rbac.find(o => o.kind === 'RoleBinding');
  assert.equal(binding.metadata.namespace, 'sentropic-idp-sync-registrations');
  assert.deepEqual(binding.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'idp-registration-reader' });
  const sa = cron(bundles.preprod).spec.jobTemplate.spec.template.spec.serviceAccountName;
  assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: sa, namespace: 'sentropic-preprod' }]);
  for (const doc of rbac) assert(!JSON.stringify(doc).includes('resourceNames'), 'no per-app RBAC in the public lane');
  assert(!rbac.some(o => o.kind === 'ClusterRole' || o.kind === 'ClusterRoleBinding'), 'no cluster-wide grant');
  const kustomization = load('deploy/k8s/idp-sync-registrations/kustomization.yaml')[0];
  assert.deepEqual([...kustomization.resources].sort(), ['reader-rbac.yaml']);
  assert(!readFileSync('deploy/k8s/idp-sync-registrations/README.md', 'utf8').includes('kubectl apply'), 'the lane README must not instruct applying from this repo');
});
check('reject armed export CronJob', () => mutated('prod', o => { cron(o).spec.suspend = false; }));
check('reject unpinned image', () => mutated('prod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].image = 'postgres:17-alpine'; }));
check('reject preprod prod-credential reference', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].env.find(e => e.name === 'PGPASSWORD').valueFrom.secretKeyRef.name = 'sentropic-idp-identity-reader'; }));
check('reject preprod dry-run default', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.containers[0].env.find(e => e.name === 'DRY_RUN').value = '1'; }));
check('reject preprod phase-1 dry-run default', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'replica-sync').env.find(e => e.name === 'DRY_RUN').value = '1'; }));
check('reject arbitrary-job delegation', () => mutated('prod', o => { o.find(x => x.kind === 'Role').rules[1].verbs.push('create'); }));
check('reject prod trigger namespace-wide pod logs', () => mutated('prod', o => { o.find(x => x.kind === 'Role').rules[2].resources.push('pods/log'); }));
check('reject s5cmd shell assumption', () => mutated('preprod', o => { cron(o).spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'pre-sync-upload').command = ['sh', '-c']; }));
check('no sync manifest or sync test references the restore-a4 namespace', () => {
  // The sweep covers this file too, so the needle is assembled instead of
  // written literally: a literal match would flag the assertion itself.
  const needle = new RegExp(`sentropic-restore${'-a4'}`);
  for (const directory of ['deploy/k8s/overlays/prod/idp-identity-sync', 'deploy/k8s/overlays/preprod/idp-identity-sync', 'deploy/ci/idp-identity-sync']) {
    for (const file of filesUnder(directory)) assert.doesNotMatch(readFileSync(file, 'utf8'), needle, file);
  }
});
check('one-off import template mirrors the CronJob pointer fetch', () => {
  const names = ['fetch-pointer', 'resolve-pointer', 'fetch-run'];
  const pod = bundles.preprod.find(o => o.kind === 'CronJob').spec.jobTemplate.spec.template.spec;
  const template = load('deploy/ci/idp-identity-sync/import-job.tmpl.yaml')[0].spec.template.spec;
  assert.deepEqual(template.initContainers.filter(c => names.includes(c.name)), pod.initContainers.filter(c => names.includes(c.name)));
});
const renderedTemplatePod = () => {
  const values = { JOB_NAME: 'sentropic-idp-sync-1-1', DRY_RUN: '0', MAX_SNAPSHOT_AGE_S: '3600', ALLOWED_CLIENTS: '' };
  const [job] = parseAllDocuments(render(readFileSync('deploy/ci/idp-identity-sync/import-job.tmpl.yaml', 'utf8'), values)).map(doc => { assert.deepEqual(doc.errors, []); return doc.toJS(); });
  return job.spec.template.spec;
};
check('every s5cmd argv in both CronJobs satisfies the v2.2.2 contract', () => {
  for (const tier of ['prod', 'preprod']) {
    const pod = bundles[tier].find(o => o.kind === 'CronJob').spec.jobTemplate.spec.template.spec;
    checkS5cmdArgv([...pod.initContainers, ...pod.containers]);
  }
});
check('one-off import template s5cmd argv satisfies the v2.2.2 contract', () => {
  const pod = renderedTemplatePod();
  checkS5cmdArgv([...pod.initContainers, ...pod.containers]);
});
check('s5cmd argv check rejects multi-source cp, multi-file run and undefined env', () => {
  const pod = renderedTemplatePod();
  const containers = [...pod.initContainers, ...pod.containers];
  checkS5cmdArgv(containers);
  const mutated = overrides => checkS5cmdArgv(containers.map(c => overrides[c.name] ?? c));
  const fetchPointer = pod.initContainers.find(c => c.name === 'fetch-pointer');
  assert.throws(() => mutated({ 'fetch-pointer': { ...fetchPointer, args: [...fetchPointer.args, '/work/extra'] } }), /exactly one source/);
  const fetchRun = pod.initContainers.find(c => c.name === 'fetch-run');
  assert.throws(() => mutated({ 'fetch-run': { ...fetchRun, args: [...fetchRun.args, '/work/extra.s5cmd'] } }), /exactly one command file/);
  assert.throws(() => mutated({ 'fetch-pointer': { ...fetchPointer, args: fetchPointer.args.map(a => a.replace('$(S3_BUCKET)', '$(MISSING_BUCKET)')) } }), /undefined env/);
});
passed += await runTests(load, bundles);
workflowTests(check, load);
sessionPreflightTests(check, load);
passed += await registrationTests();
if (!process.argv.includes('--output-probe')) check('selftest output contains no fixture audit or summary', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--output-probe'], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'selftest output probe failed');
  assert.doesNotMatch(result.stdout + result.stderr, /^\{"outcome"/m);
  assert.doesNotMatch(result.stdout + result.stderr, /^(export users=|anti-RCE:|replaced sentropic-idp-)/m);
});
console.log(`${passed} PASS, 0 failures`);
