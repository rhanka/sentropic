import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { migrated, unlocked, offlineSql } from './journals.mjs';

const old = 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce';
const oldConfigDigest = 'sha256:e1a15c7a471190fd08b9fff955e57480a2c7e63675dcfb061a727ea8ac612ac2';
const next = 'ghcr.io/rhanka/sentropic-api@sha256:d608d5a0b101b4fc2891d428e771635dd31d5871fdbeab2b22f625cdd23e50d5';
const cron = 'cronjob/sentropic-idp-identity-export';
const execute = (cmd, args, input) => execFileSync(cmd, args, { input, encoding: 'utf8', timeout: 320000 }).trim();

export function operate(action, env, run = execute) {
  const k = (...args) => run('kubectl', ['-n', 'sentropic', ...args]);
  const get = (...args) => JSON.parse(k('get', ...args, '-o', 'json'));
  const pods = name => get('pods', '-l', 'app.kubernetes.io/component=' + name).items;
  const db = sql => run('kubectl', ['-n', 'sentropic', 'exec', '-i', 'postgres-0', '-c', 'postgres', '--',
    'psql', '-X', '--set', 'ON_ERROR_STOP=on', '-U', 'app', '-d', 'app', '-Atq', '-f', '-'], sql);

  function backup() {
    const { PAGES_BACKUP_JOB: job, PG_BACKUP_KEY: key, PG_BACKUP_SHA256: sha, PAGES_BACKUP_FILE: file } = env;
    assert.match(job, /^pgbackup-manual-[0-9]{14}$/);
    assert.match(key, /^(app|pg)\/[0-9]{8}T[0-9]{6}Z\.sql\.gz$/);
    assert.match(sha, /^[a-f0-9]{64}$/);
    const { status } = get('job/' + job);
    const age = Date.now() - Date.parse(status.startTime);
    assert(status.succeeded === 1 && status.completionTime && age >= 0 && age <= 3600000, 'Need fresh completed manual backup');
    assert(k('logs', 'job/' + job, '-c', 'upload').split(/\s+/).some(s => s.startsWith('s3://') && s.endsWith('/' + key)), 'Missing app upload');
    assert(file.startsWith('/') && file.endsWith('/' + key));
    const stat = statSync(file);
    assert(stat.isFile() && stat.size > 0 && !(stat.mode & 0o077));
    assert.equal(run('sha256sum', [file]).split(' ')[0], sha);
    run('gzip', ['-t', file]);
  }

  function exporter() {
    const { spec, status } = get(cron);
    assert(spec.suspend === true && !status?.active?.length && !pods('idp-identity-export').length);
    const replica = spec.jobTemplate.spec.template.spec.initContainers.find(c => c.name === 'export-replica');
    assert.equal(replica?.image, old);
  }

  function deployment(name, image, replicas) {
    const { spec } = get('deploy/' + name);
    assert.equal(spec.replicas, replicas);
    assert.equal(spec.strategy.type, 'Recreate');
    const index = spec.template.spec.containers.findIndex(c => c.name === name);
    assert.equal(spec.template.spec.containers[index]?.image, image);
    return '/spec/template/spec/containers/' + index;
  }

  function promote(resource, path, name, precondition, value) {
    k('patch', resource, '--type=json', '-p', JSON.stringify([
      { op: 'test', path: precondition, value },
      { op: 'test', path: path + '/name', value: name },
      { op: 'test', path: path + '/image', value: old },
      { op: 'replace', path: path + '/image', value: next },
    ]));
  }

  function rollout(name) {
    k('rollout', 'status', 'deploy/' + name, '--timeout=300s');
    deployment(name, next, 1);
  }

  function deploy() {
    backup();
    exporter();
    for (const name of ['api', 'auth-idp']) {
      deployment(name, old, 1);
      const live = pods(name);
      assert(live.length === 1 && !live[0].metadata.deletionTimestamp);
      const container = live[0].status.containerStatuses.find(c => c.name === name);
      assert(container.ready && (container.image === old || container.image === oldConfigDigest));
      assert([old.split('@')[1], oldConfigDigest]
        .some(digest => container.imageID.endsWith(digest)), 'Unexpected running image');
    }
    assert.equal(db(unlocked), 't', 'oauth_clients busy');
    k('scale', 'deploy/auth-idp', '--current-replicas=1', '--replicas=0');
    k('wait', '--for=delete', 'pod', '-l', 'app.kubernetes.io/component=auth-idp', '--timeout=300s');
    deployment('auth-idp', old, 0);
    assert.equal(pods('auth-idp').length, 0);
    assert.equal(db(unlocked), 't', 'oauth_clients still busy');
    promote('deploy/api', deployment('api', old, 1), 'api', '/spec/replicas', 1);
    rollout('api');
    assert.equal(run('curl', ['-qsS', '--retry', '4', '--retry-connrefused', '--max-time', '10', '-o', '/dev/null', '-w', '%{http_code}',
      'https://sentropic.sent-tech.ca/api/v1/health']), '200');
    assert.equal(db(migrated), 't', 'Migration receipt mismatch');
    promote('deploy/auth-idp', deployment('auth-idp', old, 0), 'auth-idp', '/spec/replicas', 0);
    k('scale', 'deploy/auth-idp', '--current-replicas=0', '--replicas=1');
    rollout('auth-idp');
    console.log('The export-replica image must be updated by the platform admin to ' + next);
  }

  assert(/^\/[A-Za-z0-9._/-]+$/.test(env.KUBECONFIG) && statSync(env.KUBECONFIG).isFile());
  assert.equal(statSync(env.KUBECONFIG).mode & 0o077, 0);
  assert.equal(JSON.parse(k('auth', 'whoami', '-o', 'json')).status.userInfo.username,
    'system:serviceaccount:sentropic:sentropic-admin');
  if (action === 'deploy') deploy();
  else {
    assert.equal(env.PAGES_OFFLINE, action);
    for (const name of ['api', 'auth-idp']) {
      assert.equal(get('deploy/' + name).spec.replicas, 0);
      assert.equal(pods(name).length, 0);
    }
    const artifact = k('get', 'deploy/artifact-content', '--ignore-not-found', '-o', 'json');
    if (artifact !== '') assert.equal(JSON.parse(artifact).spec.replicas, 0);
    assert.equal(pods('artifact-content').length, 0);
    assert(get(cron).spec.suspend && !pods('idp-identity-export').length);
    db(offlineSql(action));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  operate(process.argv[2], process.env);
}
