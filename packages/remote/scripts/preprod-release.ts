// Only the platform applies these files, with a successful Job between them.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';
import { readRemoteConfig } from '../src/config/startup.ts';

const repository = 'ghcr.io/rhanka/sentropic-apps-remote';

export function release(render: string, digest: string, now = Date.now()) {
  assert.match(digest, /^sha256:(?!0{64}$)[a-f0-9]{64}$/, 'expected a nonzero registry digest');
  const resources = parseAllDocuments(render).map(doc => {
    assert.deepEqual(doc.errors, []);
    const resource = doc.toJS();
    assert.equal(resource.metadata.namespace, 'sentropic-apps-remote-preprod');
    return resource;
  });
  function take(kind: string, name: string) {
    const index = resources.findIndex(r => r.kind === kind && r.metadata.name === name);
    assert.notEqual(index, -1, 'missing ' + kind + '/' + name);
    return resources.splice(index, 1)[0];
  }

  const job = take('Job', 'remote-migration');
  const sql = job.spec.template.spec.volumes.find((v: { name: string }) => v.name === 'sql').configMap.name;
  assert.match(sql, /^remote-sql-/);
  const migration = [take('NetworkPolicy', 'remote-migration'), take('ConfigMap', sql), job];

  const deployment = take('Deployment', 'remote');
  const containers = deployment.spec.template.spec.containers;
  const [remote, pages] = containers;
  const joint = resources.some(r => r.kind === 'Service' && r.metadata.name === 'pages');
  assert.deepEqual(containers.map(({ name }: { name: string }) => name), joint ? ['remote', 'pages'] : ['remote']);
  const settings = (container: typeof remote) =>
    Object.fromEntries(container.env.map(({ name, value }: { name: string; value?: string }) => [name, value]));
  const env = settings(remote);
  assert.deepEqual(containers.map(container => settings(container).JOINT_FUNCTIONS),
    joint ? ['remote', 'pages'] : [undefined], 'Service pages needs a pod with both functions');
  for (const container of containers) {
    assert.equal(container.image, repository + '@sha256:' + '0'.repeat(64));
    container.image = repository + '@' + digest;
  }
  const config = take('ConfigMap', remote.envFrom[0].configMapRef.name);
  const rollout = [
    take('NetworkPolicy', 'remote'), config,
    ...(joint ? [take('ConfigMap', pages.envFrom[0].configMapRef.name)] : []),
    take('Service', 'remote'), ...(joint ? [take('Service', 'pages')] : []), deployment,
  ];
  assert.equal(resources.length, 0, 'unexpected objects in the activation');
  assert.equal(config.immutable, true);
  const startup = readRemoteConfig({ ...config.data, ...env }, { now });
  assert.equal(startup.meshId, 'remote-preprod');
  assert.equal(startup.utcErrorBoundMs, 100);
  assert.deepEqual(startup.authAllowedUserIds, [startup.ownerUserId]);
  for (const id of [startup.ownerUserId, startup.pinnedNodeId]) {
    assert.doesNotMatch(id, /^(staged-|gate-)|-from-the-receipt$/);
  }
  return { migration, rollout };
}

if (process.argv[1]?.endsWith('/preprod-release.ts')) {
  const bundle = release(readFileSync('/release/render.yaml', 'utf8'), process.env.REMOTE_DIGEST ?? '');
  for (const [phase, resources] of Object.entries(bundle)) {
    writeFileSync('/release/' + phase + '.yaml', resources.map(r => stringify(r, { lineWidth: 0, compat: 'yaml-1.1' })).join('---\n'));
  }
}
