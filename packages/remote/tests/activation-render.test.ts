import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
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

test('the overlays generate an immutable configuration and leave the expiry to the activation', () => {
  for (const tier of ['preprod', 'prod']) {
    const overlay = new URL(`../deploy/k8s/overlays/${tier}/`, import.meta.url);
    const { configMapGenerator } = parse(readFileSync(new URL('kustomization.yaml', overlay), 'utf8'));
    assert.deepEqual(configMapGenerator, [{ name: 'remote-config', envs: ['config.env'], options: { immutable: true } }]);
    // A date staged in the repository goes stale there; without one the server refuses to start.
    const config = readEnv(new URL('config.env', overlay));
    assert.equal(config.REMOTE_V1_EXPIRES_AT, undefined);
    assert.equal(config.REMOTE_UTC_ERROR_BOUND_MS, tier === 'preprod' ? '100' : undefined);
  }
});

for (const tier of renders ? ['preprod', 'prod'] : []) {
  test(`${tier} release pins only the app and isolates the migration and its policy`, async () => {
    const { release } = await import('../scripts/release.ts');
    const fixture = readFileSync(join(renders!, 'activation-1', `${tier}.yaml`), 'utf8');
    const input = fixture.replaceAll('owner-from-the-receipt', 'one-owner').replaceAll('node-from-the-receipt', 'one-node');
    const digest = 'sha256:' + 'a'.repeat(64);
    const expiry = Date.parse(values(1).REMOTE_V1_EXPIRES_AT);
    const now = expiry - 86_400_000;
    const { migration, rollout } = release(input, digest, tier, now);
    assert.deepEqual(migration.map(r => r.kind), ['NetworkPolicy', 'ConfigMap', 'Job']);
    assert.deepEqual(rollout.map(r => r.kind), ['NetworkPolicy', 'ConfigMap', 'Service', 'Deployment']);
    assert.equal(rollout[3].spec.template.spec.containers[0].image, 'ghcr.io/rhanka/sentropic-apps-remote@' + digest);
    const original = parseAllDocuments(input).map(doc => doc.toJS());
    for (const object of [...migration, ...rollout.slice(0, 3)]) {
      assert.deepEqual(object, original.find(r => r.kind === object.kind && r.metadata.name === object.metadata.name));
    }
    for (const bad of ['latest', 'sha256:' + '0'.repeat(64), digest + '0']) {
      assert.throws(() => release(input, bad, tier, now), /digest/);
    }
    assert.throws(() => release(input, digest, tier, expiry), /EXPIRES_AT/);
    const cutoff = expiry - 14 * 86_400_000;
    assert.doesNotThrow(() => release(input, digest, tier, cutoff));
    assert.throws(() => release(input, digest, tier, cutoff - 1), /EXPIRES_AT/);
    assert.throws(() => release(fixture, digest, tier, now), /receipt/);
    assert.throws(() => release(input.replace('one-owner', 'two-owners'), digest, tier, now));
    const wrongTier = tier === 'preprod' ? 'prod' : 'preprod';
    assert.throws(() => release(input, digest, wrongTier, now), /namespace/);
    assert.throws(() => release(input, digest, 'staging', now), /release tier/);
    const wrongNamespace = input.replace(`namespace: sentropic-apps-remote-${tier}`, 'namespace: default');
    assert.throws(() => release(wrongNamespace, digest, tier, now), /namespace/);
    const wrongMesh = input.replace(/^([ \t]+REMOTE_MESH_ID: ).+$/mu, '$1remote-other');
    assert.throws(() => release(wrongMesh, digest, tier, now), /mesh ID/);

    const boundLine = /^([ \t]+REMOTE_UTC_ERROR_BOUND_MS: ).+\n/mu;
    assert.throws(() => release(input.replace(boundLine, ''), digest, tier, now), /REMOTE_UTC_ERROR_BOUND_MS/);
    const withBound = (bound: string) => input.replace(boundLine, `$1'${bound}'\n`);
    if (tier === 'prod') {
      for (const bound of ['1', '250']) assert.doesNotThrow(() => release(withBound(bound), digest, tier, now));
      for (const bound of ['0', '251', '99.5']) {
        assert.throws(() => release(withBound(bound), digest, tier, now), /REMOTE_UTC_ERROR_BOUND_MS/);
      }
    } else {
      assert.throws(() => release(withBound('99'), digest, tier, now), /REMOTE_UTC_ERROR_BOUND_MS/);
    }
  });

  test(`joint-${tier} release with Pages adds its two objects and leaves the migration alone`, async () => {
    const { release } = await import('../scripts/release.ts');
    const issued = (overlay: string) => readFileSync(join(renders!, 'activation-1', overlay + '.yaml'), 'utf8')
      .replaceAll('owner-from-the-receipt', 'one-owner').replaceAll('node-from-the-receipt', 'one-node');
    const jointTier = 'joint-' + tier;
    const input = issued(jointTier);
    const digest = 'sha256:' + 'a'.repeat(64);
    const now = Date.parse(values(1).REMOTE_V1_EXPIRES_AT) - 86_400_000;
    const { migration, rollout } = release(input, digest, jointTier, now);
    assert.deepEqual(migration, release(issued(tier), digest, tier, now).migration);
    assert.deepEqual(rollout.map(r => r.kind + '/' + r.metadata.name.replace(/-[a-z0-9]{10}$/u, '')), ['NetworkPolicy/remote',
      'ConfigMap/remote-config', 'ConfigMap/pages-v0', 'Service/remote', 'Service/pages', 'Deployment/remote']);
    const original = parseAllDocuments(input).map(doc => doc.toJS());
    const [container] = original.find(({ kind }) => kind === 'Deployment').spec.template.spec.containers;
    container.image = container.image.replace(/sha256:0+$/u, digest);
    for (const object of rollout) {
      assert.deepEqual(object, original.find(r => r.kind === object.kind && r.metadata.name === object.metadata.name));
    }
    // The Service `pages` may only move to a pod that runs both functions.
    assert.throws(() => release(input.replace('value: pages,remote', 'value: remote'), digest, jointTier, now), /both functions/);
    assert.throws(() => release(input.replace(/^  name: pages$/mu, '  name: other'), digest, jointTier, now), /Pages Service/);
    assert.throws(() => release(issued(tier), digest, jointTier, now), /Pages Service/);
    assert.throws(() => release(input, digest, tier, now), /Pages Service/);
    const wrongPrefix = input.replace(/^([ \t]+S3_PREFIX: ).+$/mu, '$1other');
    assert.throws(() => release(wrongPrefix, digest, jointTier, now), /Pages storage prefix/);
  });
}
