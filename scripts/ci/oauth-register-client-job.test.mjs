// Render contract for the one-off OAuth client registration Job (36-*) and its Make wrapper.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const YAML = createRequire(path.join(process.env.MANIFEST_GUARD_TOOL_DIR, 'package.json'))('yaml');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const load = (file) => YAML.parseAllDocuments(read(file)).map((doc) => doc.toJSON()).filter(Boolean);

const JOB_FILE = 'deploy/k8s/base/36-oauth-register-client-job.yaml';
const JOB = 'oauth-register-client';
const SECRET = 'oauth-client-registration';
const DIST = 'dist/scripts/oauth-register-client.js';

// What the Make target applies: the versioned Job with the `register` image pinned
// (`kubectl set image --local ... register=<api image>`), never the tracked tag.
const render = (image) => {
  const [job, ...rest] = load(JOB_FILE);
  assert.equal(rest.length, 0, 'one document only');
  job.spec.template.spec.containers.find((container) => container.name === 'register').image = image;
  return job;
};

const recipe = () => {
  const makefile = read('Makefile');
  // Anchor on the rule, not on the first `oauth-register-client-job:` line: the target
  // also carries target-specific `export` assignments, which precede the rule.
  const start = makefile.indexOf(`\n${JOB}-job: require-kubeconfig`);
  assert.ok(start > 0, 'Make target exists');
  const end = makefile.indexOf('\n\n', start + 1);
  return makefile.slice(start, end);
};

test('the rendered Job runs the dist script once with the pinned image and envFrom only', () => {
  const image = 'ghcr.io/rhanka/sentropic-api@sha256:' + 'c'.repeat(64);
  const job = render(image);
  assert.equal(job.kind, 'Job');
  assert.equal(job.metadata.name, JOB);
  assert.equal(job.spec.backoffLimit, 0);
  const pod = job.spec.template.spec;
  assert.equal(job.spec.template.metadata.labels['app.kubernetes.io/component'], JOB);
  assert.equal(pod.restartPolicy, 'Never');
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.deepEqual(pod.containers.map((container) => container.name), ['register']);
  const [container] = pod.containers;
  assert.equal(container.image, image);
  assert.equal(container.workingDir, '/workspace/api');
  assert.deepEqual(container.command, ['node', DIST]);
  assert.equal(container.env, undefined, 'no literal env: secrets arrive through envFrom only');
  assert.equal(container.args, undefined, 'no CLI literals');
  assert.deepEqual(container.envFrom, [
    { secretRef: { name: 'sentropic-api' } },
    { secretRef: { name: SECRET } },
  ]);
});

test('the dist script is built into the api image and the Job stays out of kustomize', () => {
  assert.ok(fs.existsSync(path.join(root, 'api/src/scripts/oauth-register-client.ts')));
  const build = JSON.parse(read('api/package.json')).scripts.build;
  assert.match(build, /esbuild src\/scripts\/oauth-register-client\.ts .*--outfile=dist\/scripts\/oauth-register-client\.js/);
  const [kustomization] = load('deploy/k8s/base/kustomization.yaml');
  assert.ok(!kustomization.resources.includes(path.basename(JOB_FILE)), 'one-off Job is never a kustomize resource');
});

test('a dedicated network policy admits only the Job pod to postgres:5432', () => {
  const policy = load('deploy/k8s/base/15-networkpolicy.yaml')
    .find((doc) => doc.metadata?.name === `allow-${JOB}-to-postgres`);
  assert.ok(policy, 'policy exists');
  assert.equal(policy.spec.podSelector.matchLabels['app.kubernetes.io/component'], 'postgres');
  assert.deepEqual(policy.spec.ingress, [{
    from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': JOB } } }],
    ports: [{ protocol: 'TCP', port: 5432 }],
  }]);
});

test('the Make wrapper requires an explicit namespace and defaults the image to the deployed api', () => {
  const makefile = read('Makefile');
  assert.ok(/^OAUTH_REGISTER_JOB_NAMESPACE \?=\s*$/m.test(makefile), 'no namespace default: production is never implied');
  assert.ok(!/^OAUTH_REGISTER_JOB_NAMESPACE \?= sentropic$/m.test(makefile));
  assert.match(makefile, /^OAUTH_REGISTER_JOB_IMAGE \?=\s*$/m, 'image override is declared');
  const usage = makefile.slice(0, makefile.indexOf(`\n${JOB}-job:`)).split('\n').filter((line) => line.startsWith('# Usage: make ' + JOB + '-job')).pop();
  assert.ok(usage.includes('OAUTH_REGISTER_JOB_NAMESPACE=<ns>'), 'the usage line states the namespace is required');
  assert.ok(!usage.includes('[NAMESPACE='), 'the usage line carries no stale NAMESPACE form');
  const body = recipe();
  assert.ok(body.includes('test -n "$$NS" || { echo "ERROR: OAUTH_REGISTER_JOB_NAMESPACE is required'), 'an empty namespace refuses before any kubectl call');
  assert.ok(body.indexOf('test -n "$$NS"') < body.indexOf('kubectl '), 'the namespace guard comes first');
  assert.ok(body.includes('IMG="$${OAUTH_REGISTER_JOB_IMAGE:-}"'), 'the override wins over the lookup');
  assert.match(body, /get deployment\/api -o jsonpath=/);
  assert.ok(body.indexOf('IMG="$${OAUTH_REGISTER_JOB_IMAGE:-}"') < body.indexOf('get deployment/api'), 'the override is read before the lookup');
  assert.ok(body.includes('ERROR: cannot resolve the api image in $$NS; set OAUTH_REGISTER_JOB_IMAGE'), 'an unresolved image fails closed');
  assert.ok(body.includes(`kubectl set image --local -f ${JOB_FILE} register="$$IMG" -o yaml`), 'the Job is rendered, not applied as tracked');
  assert.ok(body.includes('register="$$IMG"'), 'the image lands on the container the tracked yaml declares');
  assert.ok(!/apply -f deploy\/k8s\/base\/36-/.test(body), 'the tracked yaml is never applied with its own image');
  assert.ok(!/sed -i|> ?deploy\/k8s/.test(body), 'the tracked yaml is never edited at runtime');
});

test('the Make wrapper guards the 0600 file and cleans the Job and Secret on exit', () => {
  const body = recipe();
  assert.ok(body.includes('test -s "$$FILE"'));
  assert.ok(body.includes(`create secret generic ${SECRET} --from-env-file="$$FILE"`));
  const trap = body.match(/trap '([^']*)' EXIT/);
  assert.ok(trap, 'cleanup trap on EXIT');
  assert.ok(trap[1].includes(`delete job/${JOB}`) && trap[1].includes(`delete secret/${SECRET}`));
  assert.ok(body.indexOf('trap ') < body.indexOf('create secret generic'), 'trap is armed before the Secret exists');
  assert.ok(!/cat |echo "\$\$\(cat/.test(body), 'the env file is never printed');
});

// Review round 2, finding 1 (High): `NS="$(OAUTH_REGISTER_JOB_NAMESPACE)"` expanded the
// value inside the shell word, so a `"`, `$` or backtick in either input broke out of the
// assignment. Both values now travel through the environment and never appear as `$(...)`.
test('the Make wrapper never interpolates the namespace, image or secret path into the shell', () => {
  const body = recipe();
  for (const name of ['OAUTH_REGISTER_JOB_NAMESPACE', 'OAUTH_REGISTER_JOB_IMAGE', 'SECRET_FILE', 'KUBECONFIG']) {
    assert.ok(!body.includes('$(' + name + ')'), name + ' is not expanded by make inside the recipe');
  }
  const makefile = read('Makefile');
  for (const name of ['OAUTH_REGISTER_JOB_NAMESPACE', 'OAUTH_REGISTER_JOB_IMAGE']) {
    assert.ok(makefile.includes('\nexport ' + name + '\n'), name + ' reaches the recipe through the environment');
  }
  assert.ok(body.includes('NS="$${OAUTH_REGISTER_JOB_NAMESPACE:-}"'), 'the namespace is read from the environment');
  assert.ok(body.includes('IMG="$${OAUTH_REGISTER_JOB_IMAGE:-}"'), 'the image override is read from the environment');
  assert.ok(body.includes('FILE="$${SECRET_FILE:-}"'), 'the secret path is read from the environment');
});

// Review round 2, finding 1 (High): `test -n` accepted a whitespace-only namespace, which
// rendered `image: ' '`, and neither value was shape-checked. Both are now validated.
test('the Make wrapper validates the namespace and the image shape before any kubectl write', () => {
  const body = recipe();
  const dnsLabel = '[[ "$$NS" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$$ ]]';
  const image = '[[ "$$IMG" =~ ^[A-Za-z0-9][A-Za-z0-9._/@:-]*$$ ]]';
  assert.ok(body.includes(dnsLabel), 'the namespace must be one lowercase DNS label');
  assert.equal(body.split(image).length - 1, 2, 'the override and the resolved image are both shape-checked');
  assert.ok(body.indexOf(dnsLabel) < body.indexOf('kubectl '), 'the namespace shape is checked before the first kubectl call');
  assert.ok(body.indexOf(image) < body.indexOf('get deployment/api'), 'the override is checked before the lookup');
  assert.ok(body.lastIndexOf(image) < body.indexOf('apply -f -'), 'the resolved image is checked before it is applied');
});

// Review round 2, finding 2 (Medium): the EXIT trap was armed before the SECRET_FILE and
// image preflights, so a failed preflight still deleted a Job and a Secret in the namespace.
test('the cleanup trap is armed only after every preflight check', () => {
  const body = recipe();
  const trap = body.indexOf('trap ');
  assert.ok(trap > 0, 'cleanup trap on EXIT');
  const preflights = [
    ['the empty-namespace check', 'test -n "$$NS"'],
    ['the namespace shape check', '[[ "$$NS" =~'],
    ['the secret-file check', 'test -s "$$FILE"'],
    ['the image lookup', 'get deployment/api'],
    ['the resolved image check', '[[ "$$IMG" =~'],
  ];
  for (const [label, probe] of preflights) {
    assert.ok(body.indexOf(probe) > 0, label + ' is present');
    assert.ok(body.indexOf(probe) < trap, label + ' runs before the trap is armed');
  }
  const beforeTrap = body.slice(0, trap);
  for (const write of ['delete job/', 'delete secret/', 'create secret generic', 'apply -f -', 'set image']) {
    assert.ok(!beforeTrap.includes(write), 'no kubectl write (' + write.trim() + ') before the trap is armed');
  }
});

// Review round 2, finding 3 (Medium): `set -eu` left both `| kubectl apply -f -` pipelines
// blind to a failure on their left side, and a failed `kubectl wait` aborted before the logs.
test('the Make wrapper fails on a broken pipeline and prints the logs when the wait fails', () => {
  const body = recipe();
  assert.ok(body.includes('\n\t@set -euo pipefail;'), 'the recipe runs with pipefail');
  const waitAt = body.indexOf('if ! kubectl -n "$$NS" wait --for=condition=complete job/' + JOB);
  assert.ok(waitAt > 0, 'a failed wait is handled explicitly instead of aborting under set -e');
  const branch = body.slice(waitAt, body.indexOf('fi;', waitAt));
  assert.ok(branch.includes('logs job/' + JOB), 'the logs are printed before the EXIT trap deletes the Job');
  assert.ok(branch.includes('ERROR: oauth client registration failed'), 'the guarded branch still fails the target');
  assert.ok(body.indexOf('fi;', waitAt) < body.lastIndexOf('logs job/' + JOB), 'the logs are printed again on success');
  assert.equal(body.split('| kubectl -n "$$NS" apply -f -').length - 1, 2, 'both applies consume a render pipeline');
  assert.ok(!/;\s*kubectl -n "\$\$NS" wait/.test(body), 'the wait is never left unguarded');
});

// Review round 2, finding 5 (Low): the runbook step omitted KUBECONFIG while
// require-kubeconfig fails closed without it, and the exception understated its impact.
test('the runbook passes KUBECONFIG and the exception states its full impact', () => {
  const docs = read('docs/oauth-client-rotation.md');
  const start = docs.indexOf('2. Run `make ' + JOB + '-job');
  assert.ok(start > 0, 'the runbook documents the governed Job path');
  const step = docs.slice(start, docs.indexOf('3. IMMEDIATELY', start));
  assert.ok(step.includes('KUBECONFIG=<0600 kubeconfig>'), 'step 2 passes KUBECONFIG');
  const makefile = read('Makefile');
  const exception = makefile.slice(makefile.indexOf('BROJIMG-EX1'), makefile.indexOf('OAUTH_REGISTER_JOB_NAMESPACE ?='));
  assert.match(exception, /Impact:/);
  assert.ok(exception.includes('scripts/ci/oauth-register-client-job.test.mjs'), 'the impact names the added test file');
  assert.ok(exception.includes('test-publishable-manifests'), 'the impact names the shared test scope list');
});

// Review round 3, finding 1 (Medium): ef0b4c5 dropped `export KUBECONFIG` from the recipe.
// A KUBECONFIG set in `.env` is a plain Make variable, which make never exports, so kubectl
// silently fell back to ~/.kube/config (the retired cluster) and a .env SECRET_FILE arrived
// empty. Both are exported on the target itself, and `$(value ...)` keeps the raw text so a
// `$` in a path is never expanded a second time.
const exporterOf = (makefile, name) =>
  makefile.split('\n').find((row) => new RegExp(`^(?:${JOB}-job: )?export ${name}(?:[ \\t]*[=?:+]|$)`).test(row));

test('the Make wrapper exports KUBECONFIG and SECRET_FILE for the recipe', () => {
  const makefile = read('Makefile');
  for (const name of ['KUBECONFIG', 'SECRET_FILE']) {
    const line = `${JOB}-job: export ${name} := $(value ${name})`;
    assert.equal(makefile.split('\n').filter((row) => row === line).length, 1, `exactly one "${line}"`);
  }
  const body = recipe();
  assert.ok(!body.includes('KUBECONFIG'), 'kubectl inherits KUBECONFIG from the target export: the recipe never names it');
  assert.ok(!/export (KUBECONFIG|SECRET_FILE)=/.test(body), 'the recipe adds no inline export of its own');
  assert.ok(body.includes('FILE="$${SECRET_FILE:-}"'), 'the secret path is still read from the environment, never a Make word');
});

// The guard image ships no GNU Make, so this case models the one rule that decides the
// outcome instead of spawning make: `-include .env` defines plain variables that make does
// NOT export, and a `export` assignment is the only thing that puts them in the recipe shell.
test('a KUBECONFIG and SECRET_FILE defined in .env reach the recipe environment', () => {
  const makefile = read('Makefile');
  const dotenv = {
    KUBECONFIG: '/home/op/.kube/ovh-$tier.yaml',
    SECRET_FILE: '/home/op/secrets/oauth client.env',
  };
  assert.ok(makefile.indexOf('-include .env') > 0, '.env is included');
  assert.ok(makefile.indexOf('-include .env') < makefile.indexOf(`${JOB}-job: export`), 'a .env value exists by the time the export is read');
  const shell = {};
  for (const [name, value] of Object.entries(dotenv)) {
    const exporter = exporterOf(makefile, name);
    assert.ok(exporter, `${name} set in .env must be exported to the recipe: nothing else puts it in the shell`);
    // `$(KUBECONFIG)` expands `$t` of `$tier` to nothing; `$(value ...)` takes the raw text.
    shell[name] = exporter.includes(`$(value ${name})`) ? value : value.replace(/\$\w/g, '');
  }
  assert.deepEqual(shell, dotenv, 'the shell sees the .env values verbatim');
});
