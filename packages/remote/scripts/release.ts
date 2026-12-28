// Only the platform applies these files, with a successful Job between them.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';
import { readRemoteConfig } from '../src/config/startup.ts';

const repository = 'ghcr.io/rhanka/sentropic-apps-remote';

export function release(render: string, digest: string, tier: string, now = Date.now()) {
  assert.ok(['preprod', 'prod', 'joint-preprod', 'joint-prod'].includes(tier), 'expected a release tier');
  const preprod = tier.endsWith('preprod');
  const meshId = preprod ? 'remote-preprod' : 'remote-prod';
  const pages = tier.startsWith('joint-');
  assert.match(digest, /^sha256:(?!0{64}$)[a-f0-9]{64}$/, 'expected a nonzero registry digest');
  const resources = parseAllDocuments(render).map(doc => {
    assert.deepEqual(doc.errors, []);
    const resource = doc.toJS();
    assert.equal(resource.metadata.namespace, 'sentropic-apps-' + meshId, 'unexpected resource namespace');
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
  const [container] = deployment.spec.template.spec.containers;
  assert.equal(container.image, repository + '@sha256:' + '0'.repeat(64));
  container.image = repository + '@' + digest;
  const configName = container.envFrom[0].configMapRef.name;
  assert.match(configName, /^remote-config-/);
  const config = take('ConfigMap', configName);
  const env = Object.fromEntries(container.env.map(({ name, value }: { name: string; value?: string }) => [name, value]));
  // Pages in the same pod (deploy/k8s/joint): two more objects, for a pod that runs both functions.
  assert.equal(resources.some(r => r.kind === 'Service' && r.metadata.name === 'pages'), pages,
    'Pages Service does not match the release tier');
  assert.equal(env.JOINT_FUNCTIONS, pages ? 'pages,remote' : undefined, 'Service pages needs a pod with both functions');
  assert.equal(container.envFrom.filter((source: { configMapRef?: object }) => source.configMapRef).length, pages ? 2 : 1);
  const pagesConfig = pages ? take('ConfigMap', container.envFrom[1].configMapRef.name) : undefined;
  if (pagesConfig) {
    assert.match(pagesConfig.metadata.name, /^pages-v0-/);
    assert.equal(pagesConfig.data.S3_PREFIX, preprod ? 'preprod' : 'prod', 'unexpected Pages storage prefix');
  }
  const rollout = [
    take('NetworkPolicy', 'remote'), config,
    ...(pagesConfig ? [pagesConfig] : []),
    take('Service', 'remote'), ...(pages ? [take('Service', 'pages')] : []), deployment,
  ];
  assert.equal(resources.length, 0, 'unexpected objects in the activation');
  assert.equal(config.immutable, true);
  const startup = readRemoteConfig({ ...config.data, ...env }, { now });
  assert.equal(startup.meshId, meshId, 'unexpected mesh ID');
  if (preprod) assert.equal(startup.utcErrorBoundMs, 100, 'REMOTE_UTC_ERROR_BOUND_MS must be 100 in preprod');
  else assert.ok(startup.utcErrorBoundMs !== undefined, 'REMOTE_UTC_ERROR_BOUND_MS is required in production');
  assert.deepEqual(startup.authAllowedUserIds, [startup.ownerUserId]);
  for (const id of [startup.ownerUserId, startup.pinnedNodeId]) {
    assert.doesNotMatch(id, /^(staged-|gate-)|-from-the-receipt$/);
  }
  return { migration, rollout };
}

if (process.argv[1]?.endsWith('/release.ts')) {
  try {
    const bundle = release(readFileSync('/release/render.yaml', 'utf8'), process.env.REMOTE_DIGEST ?? '', process.argv[2] ?? '');
    for (const [phase, resources] of Object.entries(bundle)) {
      const yaml = resources.map(r => stringify(r, { lineWidth: 0, compat: 'yaml-1.1' })).join('---\n');
      writeFileSync('/release/' + phase + '.yaml', yaml, { mode: 0o600 });
    }
  } catch {
    // Parser and assertion errors can contain activation values.
    console.error('Release bundle refused. Check the tier, digest and activation inputs.');
    process.exitCode = 1;
  }
}
