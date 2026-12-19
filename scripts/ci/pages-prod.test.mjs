import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { operate } from '../../deploy/ci/pages-prod/operator.mjs';
import { migrated, unlocked, offlineSql } from '../../deploy/ci/pages-prod/journals.mjs';

const old = 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce';
const oldConfigDigest = 'sha256:e1a15c7a471190fd08b9fff955e57480a2c7e63675dcfb061a727ea8ac612ac2';
const next = 'ghcr.io/rhanka/sentropic-api@sha256:d608d5a0b101b4fc2891d428e771635dd31d5871fdbeab2b22f625cdd23e50d5';
const path = '/spec/template/spec/containers/0/image';
const sequence = ['backup', 'lock', 'scale 0', 'wait', 'lock', 'patch api', 'rollout api', 'health',
  'migrations', 'patch auth-idp', 'scale 1', 'rollout auth-idp',
  'The export-replica image must be updated by the platform admin to ' + next];

function simulate(t, stop, action = 'deploy', missingArtifact = false, prefix = 'app/', podStatus = {}) {
  const dir = mkdtempSync(tmpdir() + '/pages-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = '20261218T120000Z.sql.gz';
  const key = prefix + filename;
  const folder = dir + (prefix === 'pg/' ? '/pg' : '/app');
  const file = folder + '/' + filename;
  mkdirSync(folder);
  writeFileSync(file, 'fixture', { mode: 0o600 });
  const env = { KUBECONFIG: file, PAGES_OFFLINE: action, PG_BACKUP_KEY: key,
    PG_BACKUP_SHA256: 'a'.repeat(64), PAGES_BACKUP_FILE: file, PAGES_BACKUP_JOB: 'pgbackup-manual-20261218120000' };
  const events = [];
  t.mock.method(console, 'log', message => events.push(message));
  const images = { api: old, 'auth-idp': old };
  const offline = action !== 'deploy';
  let replicas = offline ? 0 : 1;
  function run(cmd, args, sql) {
    if (cmd === 'sha256sum') return stop === 'hash' ? 'mismatch' : env.PG_BACKUP_SHA256;
    if (cmd === 'gzip') return events.push('backup');
    if (cmd === 'curl') {
      assert.equal(args.at(-1), 'https://sentropic.sent-tech.ca/api/v1/health');
      events.push('health');
      return stop === 'health' ? '503' : '200';
    }
    assert.equal(cmd, 'kubectl');
    assert.deepEqual(args.slice(0, 2), ['-n', 'sentropic']);
    const [, , verb, resource] = args;
    const name = resource.split('/')[1];
    if (resource.startsWith('cronjob/') && verb !== 'get') {
      events.push('denied exporter write');
      throw new Error('Forbidden');
    }
    if (verb === 'auth') return JSON.stringify({ status: { userInfo: { username: 'system:serviceaccount:sentropic:sentropic-admin' } } });
    if (verb === 'logs' && stop === 'wrong prefix') return 'cp file s3://bucket/app/' + filename;
    if (verb === 'logs') return 'cp file s3://bucket/' + (stop === 'object' ? 'other' : key);
    if (verb === 'get') {
      assert.equal(args.includes('--ignore-not-found'), resource === 'deploy/artifact-content');
      if (resource === 'deploy/artifact-content') {
        if (stop === 'forbidden') throw new Error('Forbidden');
        if (missingArtifact) return '';
        if (stop === 'scaled') return JSON.stringify({ spec: { replicas: 1 } });
      }
      if (resource.startsWith('job/')) return JSON.stringify({ status: { succeeded: 1, completionTime: 'done', startTime: new Date() } });
      if (resource.startsWith('deploy/')) return JSON.stringify({ spec: { replicas: name === 'api' && !offline ? 1 : replicas,
        strategy: { type: 'Recreate' }, template: { spec: { containers: [{ name, image: images[name] }] } } } });
      if (resource === 'pods') {
        const component = args[5].split('=')[1];
        const running = (component !== 'idp-identity-export' && replicas) ||
          (component === 'artifact-content' && stop === 'lingering pod');
        return JSON.stringify({ items: running ? [{ metadata: {}, status: { containerStatuses: [
          { name: component, ready: true, image: old, imageID: stop === 'live' ? next : old, ...podStatus }] } }] : [] });
      }
      assert.equal(name, 'sentropic-idp-identity-export');
      const initContainers = [{ name: 'sql' }, { name: 'export-replica', image: stop === 'export' ? next : old }];
      return JSON.stringify({ spec: { suspend: true, jobTemplate: { spec: { template: { spec: { initContainers } } } } } });
    }
    if (verb === 'exec') {
      assert.equal(args.slice(3).join(' '), '-i postgres-0 -c postgres -- psql -X --set ON_ERROR_STOP=on -U app -d app -Atq -f -');
      if (offline) {
        assert.equal(sql, offlineSql(action));
        return events.push(action);
      }
      assert([unlocked, migrated].includes(sql));
      const event = sql === unlocked ? 'lock' : 'migrations';
      events.push(event);
      return event === stop ? 'f' : 't';
    }
    if (verb === 'scale') {
      assert.equal(name, 'auth-idp');
      replicas = Number(args.at(-1).split('=')[1]);
      return events.push('scale ' + replicas);
    }
    if (verb === 'wait') {
      assert.equal(resource, '--for=delete');
      events.push('wait');
      if (stop === 'wait') throw new Error('timeout');
      return;
    }
    if (verb === 'rollout') return events.push('rollout ' + args[4].split('/')[1]);
    assert.equal(verb, 'patch');
    const patch = JSON.parse(args.at(-1));
    assert(name in images);
    assert.deepEqual(patch.map(p => p.op), ['test', 'test', 'test', 'replace']);
    assert.equal(patch[1].value, name);
    assert.deepEqual(patch[2], { op: 'test', path, value: old });
    assert.deepEqual(patch[3], { op: 'replace', path, value: next });
    images[name] = next;
    events.push('patch ' + name);
  }
  const execute = () => operate(action, env, run);
  if (stop === 'prefix') assert.throws(execute, { code: 'ERR_ASSERTION', actual: key });
  else if (stop === 'object' || stop === 'wrong prefix') assert.throws(execute, /Missing app upload/);
  else if (stop === 'forbidden') assert.throws(execute, /Forbidden/);
  else if (stop === 'pod status') assert.throws(execute, { code: 'ERR_ASSERTION' });
  else if (offline && stop) assert.throws(execute, { code: 'ERR_ASSERTION', actual: 1, expected: 0 });
  else if (stop) assert.throws(execute);
  else execute();
  return events;
}

test('should roll API and IdP and leave the locked exporter to the platform admin', t => assert.deepEqual(simulate(t), sequence));
test('should accept the pinned config digest as the running image', t =>
  assert.deepEqual(simulate(t, null, 'deploy', false, 'app/', { image: oldConfigDigest }), sequence));
for (const [reason, status] of [
  ['an unrelated config digest', { image: 'sha256:' + 'a'.repeat(64) }],
  ['an unrelated image reference', { image: next }],
  ['a container that is not ready', { ready: false, image: oldConfigDigest }],
  ['an unrelated image ID', { image: oldConfigDigest, imageID: next }],
]) {
  test('should stop before rollout for ' + reason, t =>
    assert.deepEqual(simulate(t, 'pod status', 'deploy', false, 'app/', status), ['backup']));
}
test('should accept a pg/ backup', t => assert.deepEqual(simulate(t, null, 'deploy', false, 'pg/'), sequence));
for (const prefix of ['remote/', 'pages/', '../', '']) {
  test('should reject backup prefix ' + JSON.stringify(prefix), t =>
    assert.deepEqual(simulate(t, 'prefix', 'deploy', false, prefix), []));
}
test('should reject a pg/ backup when the upload log names app/ for the same file', t =>
  assert.deepEqual(simulate(t, 'wrong prefix', 'deploy', false, 'pg/'), []));
for (const [reason, count] of Object.entries({ hash: 0, object: 0, export: 1, live: 1, lock: 2, wait: 4, health: 8, migrations: 9 })) {
  test('should stop on ' + reason, t => assert.deepEqual(simulate(t, reason), sequence.slice(0, count)));
}
for (const action of ['rollback', 'resume']) {
  test('should stream ' + action + ' to the offline app database', t => assert.deepEqual(simulate(t, null, action), [action]));
  test(action + ' accepts missing artifact-content', t => assert.deepEqual(simulate(t, null, action, true), [action]));
  for (const reason of ['scaled', 'forbidden', 'lingering pod']) {
    test(action + ' stops before SQL for artifact-content ' + reason, t =>
      assert.deepEqual(simulate(t, reason, action, reason === 'lingering pod'), []));
  }
}
