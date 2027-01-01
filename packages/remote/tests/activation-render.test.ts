import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';
import { readRemoteConfig } from '../src/config/startup.ts';
import { appConfig, readEnv } from './fixtures/manifests/overlay.ts';

// The expiry is issued again for every deployment while an applied ConfigMap is
// immutable. `make test-remote-manifests` renders two successive activations of
// each tier that differ by their expiry alone; what they hand the cluster must
// be applicable one after the other.
const renders = process.env.REMOTE_RENDERED_MANIFESTS;
const values = (activation: number) => readEnv(new URL(`./fixtures/manifests/activation-${activation}.env`, import.meta.url));

function rendered(activation: number, tier: string) {
  const path = join(renders!, `activation-${activation}`, `${tier}.yaml`);
  const documents = parseAllDocuments(readFileSync(path, 'utf8')).map((document) => document.toJS());
  const deployment = documents.find(({ kind }) => kind === 'Deployment');
  const [container] = deployment.spec.template.spec.containers;
  const reference = container.envFrom[0].configMapRef;
  const config = appConfig(documents);
  assert.ok(config, `${tier}: the Deployment names a rendered ConfigMap`);
  const others = documents.filter((document) => document !== config && document !== deployment);
  return { config, container, deployment, others, reference };
}

for (const tier of renders ? ['preprod', 'prod', 'joint-preprod', 'joint-prod'] : []) {
  test(`${tier}: a reissued expiry is a new ConfigMap and a new pod template, and nothing else`, () => {
    const [first, second] = [rendered(1, tier), rendered(2, tier)];
    assert.notEqual(second.config.metadata.name, first.config.metadata.name,
      'an immutable ConfigMap is never applied with other data under the same name');
    for (const { config } of [first, second]) assert.equal(config.immutable, true);
    assert.deepEqual(second.config.data, { ...first.config.data, REMOTE_V1_EXPIRES_AT: values(2).REMOTE_V1_EXPIRES_AT });
    // The reference moves with the name: the pod template changes, so the
    // Recreate rollout starts a process that reads the new expiry.
    first.reference.name = second.reference.name;
    assert.deepEqual(second.deployment, first.deployment);
    assert.deepEqual(second.others, first.others);
  });

  test(`${tier}: an activated render carries the issued values and starts with no other change`, () => {
    for (const activation of [1, 2]) {
      const issued = values(activation);
      const { config, container } = rendered(activation, tier);
      for (const [key, value] of Object.entries(issued)) assert.equal(config.data[key], value, key);
      const env = { ...config.data, ...Object.fromEntries(container.env.map(({ name, value }) => [name, value])) };
      const now = Date.parse(issued.REMOTE_V1_EXPIRES_AT) - 7 * 86_400_000;
      const startup = readRemoteConfig(env, { now });
      assert.equal(startup.utcErrorBoundMs, Number(issued.REMOTE_UTC_ERROR_BOUND_MS));
      assert.equal(startup.v1ExpiresAt, issued.REMOTE_V1_EXPIRES_AT);
    }
  });
}

test('an activation may leave out the end of the site and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'activation-'));
  try {
    const given = readFileSync(new URL('./fixtures/manifests/activation-1.env', import.meta.url), 'utf8');
    const render = (values: string) => {
      writeFileSync(join(dir, 'values'), values);
      return spawnSync('sh', [fileURLToPath(new URL('../scripts/render-activation.sh', import.meta.url)), 'preprod',
        join(dir, 'values'), join(dir, 'out')], { encoding: 'utf8', env: { ...process.env, KUSTOMIZE: 'echo' } });
    };
    const endless = given.replace(/^REMOTE_V1_EXPIRES_AT=.*$/mu, '');
    for (const values of [given, endless]) assert.equal(render(values).status, 0, render(values).stderr);
    for (const values of [endless.replace(/^REMOTE_PINNED_NODE_ID=.*$/mu, ''), endless + 'REMOTE_V1_EXPIRES_AT=\n', endless + 'OTHER=1\n']) {
      assert.equal(render(values).status, 2);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the overlays generate an immutable configuration and leave the expiry to the activation', () => {
  for (const tier of ['preprod', 'prod']) {
    const overlay = new URL(`../deploy/k8s/overlays/${tier}/`, import.meta.url);
    const { configMapGenerator } = parse(readFileSync(new URL('kustomization.yaml', overlay), 'utf8'));
    assert.deepEqual(configMapGenerator, [{ name: 'remote-config', envs: ['config.env'], options: { immutable: true } }]);
    // A date staged in the repository goes stale there; without one the site has no end.
    const config = readEnv(new URL('config.env', overlay));
    assert.equal(config.REMOTE_V1_EXPIRES_AT, undefined);
    assert.equal(config.REMOTE_UTC_ERROR_BOUND_MS, tier === 'preprod' ? '100' : undefined);
  }
});

if (renders) test('preprod release pins only the app and isolates the migration and its policy', async () => {
  const { release } = await import('../scripts/preprod-release.ts');
  const fixture = readFileSync(join(renders, 'activation-1', 'preprod.yaml'), 'utf8');
  const input = fixture.replaceAll('owner-from-the-receipt', 'one-owner').replaceAll('node-from-the-receipt', 'one-node');
  const digest = 'sha256:' + 'a'.repeat(64);
  const expiry = Date.parse(values(1).REMOTE_V1_EXPIRES_AT);
  const now = expiry - 86_400_000;
  const { migration, rollout } = release(input, digest, now);
  assert.deepEqual(migration.map(r => r.kind), ['NetworkPolicy', 'ConfigMap', 'Job']);
  assert.deepEqual(rollout.map(r => r.kind), ['NetworkPolicy', 'ConfigMap', 'Service', 'Deployment']);
  assert.equal(rollout[3].spec.template.spec.containers[0].image, 'ghcr.io/rhanka/sentropic-apps-remote@' + digest);
  const original = parseAllDocuments(input).map(doc => doc.toJS());
  for (const object of [...migration, ...rollout.slice(0, 3)]) {
    assert.deepEqual(object, original.find(r => r.kind === object.kind && r.metadata.name === object.metadata.name));
  }
  for (const bad of ['latest', 'sha256:' + '0'.repeat(64), digest + '0']) {
    assert.throws(() => release(input, bad, now), /digest/);
  }
  assert.throws(() => release(input, digest, expiry), /EXPIRES_AT/);
  assert.throws(() => release(fixture, digest, now), /receipt/);
  assert.throws(() => release(input.replace('one-owner', 'two-owners'), digest, now));
  assert.throws(() => release(input.replaceAll('remote-preprod', 'remote-prod'), digest, now));
});

if (renders) test('preprod release with Pages in the pod adds its two objects and leaves the migration alone', async () => {
  const { release } = await import('../scripts/preprod-release.ts');
  const issued = (tier: string) => readFileSync(join(renders, 'activation-1', tier + '.yaml'), 'utf8')
    .replaceAll('owner-from-the-receipt', 'one-owner').replaceAll('node-from-the-receipt', 'one-node');
  const input = issued('joint-preprod');
  const digest = 'sha256:' + 'a'.repeat(64);
  const now = Date.parse(values(1).REMOTE_V1_EXPIRES_AT) - 86_400_000;
  const { migration, rollout } = release(input, digest, now);
  assert.deepEqual(migration, release(issued('preprod'), digest, now).migration);
  assert.deepEqual(rollout.map(r => r.kind + '/' + r.metadata.name.replace(/-[a-z0-9]{10}$/u, '')), ['NetworkPolicy/remote',
    'ConfigMap/remote-config', 'ConfigMap/pages-v0', 'Service/remote', 'Service/pages', 'Deployment/remote']);
  const original = parseAllDocuments(input).map(doc => doc.toJS());
  const [container] = original.find(({ kind }) => kind === 'Deployment').spec.template.spec.containers;
  container.image = container.image.replace(/sha256:0+$/u, digest);
  for (const object of rollout) {
    assert.deepEqual(object, original.find(r => r.kind === object.kind && r.metadata.name === object.metadata.name));
  }
  // The Service `pages` may only move to a pod that runs both functions.
  assert.throws(() => release(input.replace('value: pages,remote', 'value: remote'), digest, now), /both functions/);
  assert.throws(() => release(input.replace(/^  name: pages$/mu, '  name: other'), digest, now));
});
