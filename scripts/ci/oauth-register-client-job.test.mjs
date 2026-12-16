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
  const start = makefile.indexOf(`\n${JOB}-job:`);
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
  assert.ok(body.includes('export KUBECONFIG="$(KUBECONFIG)"'));
  assert.ok(body.includes('IMG="$(OAUTH_REGISTER_JOB_IMAGE)"'), 'the override wins over the lookup');
  assert.match(body, /get deployment\/api -o jsonpath=/);
  assert.ok(body.indexOf('IMG="$(OAUTH_REGISTER_JOB_IMAGE)"') < body.indexOf('get deployment/api'), 'the override is read before the lookup');
  assert.ok(body.includes('ERROR: cannot resolve the api image in $$NS; set OAUTH_REGISTER_JOB_IMAGE'), 'an unresolved image fails closed');
  assert.ok(body.includes(`kubectl set image --local -f ${JOB_FILE} register="$$IMG" -o yaml`), 'the Job is rendered, not applied as tracked');
  assert.ok(!/apply -f deploy\/k8s\/base\/36-/.test(body), 'the tracked yaml is never applied with its own image');
  assert.ok(!/sed -i|> ?deploy\/k8s/.test(body), 'the tracked yaml is never edited at runtime');
});

test('the Make wrapper guards the 0600 file and cleans the Job and Secret on exit', () => {
  const body = recipe();
  assert.ok(body.includes('test -s "$(SECRET_FILE)"'));
  assert.ok(body.includes(`create secret generic ${SECRET} --from-env-file="$(SECRET_FILE)"`));
  const trap = body.match(/trap '([^']*)' EXIT/);
  assert.ok(trap, 'cleanup trap on EXIT');
  assert.ok(trap[1].includes(`delete job/${JOB}`) && trap[1].includes(`delete secret/${SECRET}`));
  assert.ok(body.indexOf('trap ') < body.indexOf('create secret generic'), 'trap is armed before the Secret exists');
  assert.ok(!/cat |echo "\$\$\(cat/.test(body), 'the env file is never printed');
});
