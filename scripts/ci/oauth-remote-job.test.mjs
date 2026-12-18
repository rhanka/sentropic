import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const yaml = createRequire(process.env.MANIFEST_GUARD_TOOL_DIR + '/package.json')('yaml');
const read = file => readFileSync(file, 'utf8');
const recipe = read('Makefile').split('\noauth-remote-job: require-kubeconfig')[1]
  .split('\n\n')[0].split('\n').slice(1).join('\n').trim().slice(1).replaceAll('$$', '$');
const image = 'ghcr.io/rhanka/sentropic-api@sha256:' + 'a'.repeat(64);

// Exercise the actual shell with a local stand-in. No cluster or credentials.
function run(action, ns = 'sentropic-preprod', img = image, fail = '', dryRun = '') {
  return spawnSync('/bin/bash', ['-c', `
    kubectl() {
      echo "$*" >&2
      if [ "$1" = set ]; then cat; return; fi
      [ "$3" != "$FAIL" ] || return 1
      if [ "$3" = create ]; then cat; fi
    }
    ${recipe}`], { encoding: 'utf8', env: {
    OAUTH_REMOTE_ACTION: action, OAUTH_REGISTER_JOB_NAMESPACE: ns, OAUTH_REGISTER_JOB_IMAGE: img, FAIL: fail, DRY_RUN: dryRun,
  } });
}

test('Remote Job renders only the approved action and takes its tier from the pod', () => {
  for (const action of ['capture', 'disable', 'verify']) {
    const result = run(action);
    assert.equal(result.status, 0, result.stderr);
    const job = yaml.parse(result.stdout.slice(result.stdout.indexOf('# One-off')));
    assert.equal(job.metadata.name, 'oauth-remote');
    assert.equal(job.spec.backoffLimit, 0);
    const pod = job.spec.template;
    assert.equal(pod.metadata.labels['app.kubernetes.io/component'], 'oauth-register-client');
    assert.equal(pod.spec.automountServiceAccountToken, false);
    const [container] = pod.spec.containers;
    assert.deepEqual(container.command, ['node', 'dist/scripts/oauth-remote.js']);
    assert.ok(JSON.parse(read('api/package.json')).scripts.build.includes('--outfile=' + container.command[1]));
    assert.deepEqual(container.args, [action]);
    assert.equal(container.env[0].valueFrom.fieldRef.fieldPath, 'metadata.namespace');
    assert.deepEqual(container.env[1].valueFrom.secretKeyRef, { name: 'sentropic-api', key: 'DATABASE_URL' });
    assert.equal(container.envFrom, undefined);
    assert.ok(result.stderr.includes('set image --local -f - remote=' + image));
    assert.match(result.stderr, /sentropic-preprod delete job\/oauth-remote/);
  }
});

test('only disable and revoke accept explicit rollback or commit flags', () => {
  for (const action of ['disable', 'revoke']) {
    for (const [mode, flag] of [['1', '--dry-run'], ['0', '--commit']]) {
      const result = run(action, 'sentropic-preprod', image, '', mode);
      assert.equal(result.status, 0, result.stderr);
      const job = yaml.parse(result.stdout.slice(result.stdout.indexOf('# One-off')));
      assert.deepEqual(job.spec.template.spec.containers[0].args, [action, flag]);
    }
  }
  for (const [action, mode] of [['disable', 'false'], ['revoke', '2'], ['verify', '0'], ['capture', '1']]) {
    const result = run(action, 'sentropic-preprod', image, '', mode);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr, '');
  }
});

test('malformed or missing inputs fail before kubectl and a conflicting Job is left alone', () => {
  for (const args of [[''], ['enable'], ['disable', 'pages'], ['disable', 'sentropic', 'api:main']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr, '');
  }
  const conflict = run('disable', 'sentropic', image, 'create');
  assert.notEqual(conflict.status, 0);
  assert.doesNotMatch(conflict.stderr, /delete/);
  const failed = run('disable', 'sentropic', image, 'wait');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /delete job\/oauth-remote/);
});
