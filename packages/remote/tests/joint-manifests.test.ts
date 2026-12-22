import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, parseAllDocuments } from 'yaml';

// Pages and Remote in the pod `remote` (deploy/k8s/joint). The expected objects are
// computed from the render of Remote alone: any other difference between the two
// fails here, in both tiers, staged or activated.
const renders = process.env.REMOTE_RENDERED_MANIFESTS;
const k8s = new URL('../deploy/k8s/', import.meta.url);
type Pod = { container: any; pod: any; deployment: any; policy: any };

const tiers = {
  preprod: {
    configMap: 'pages-v0-dfh5hgt45f',
    settings: { PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', PAGES_RAW_BASE: 'preprod.pages.sent-tech.ca',
      OIDC_ISSUER: 'https://preprod.auth.sent-tech.ca', S3_PREFIX: 'preprod' },
  },
  prod: {
    configMap: 'pages-v0-gh5ct29fmc',
    settings: { PUBLIC_URL: 'https://pages.sent-tech.ca', PAGES_RAW_BASE: 'pages.sent-tech.ca',
      OIDC_ISSUER: 'https://auth.sent-tech.ca', S3_PREFIX: 'prod', PAGES_MAX_PAGES_PER_USER: '200' },
  },
} as const;
const commonSettings = { PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', OIDC_CLIENT_ID: 'pages', SESSION_TTL_HOURS: '168' };

const read = (path: string) => parseAllDocuments(readFileSync(join(renders!, path + '.yaml'), 'utf8')).map((document) => {
  assert.deepEqual(document.errors, []);
  return document.toJS();
});
const key = ({ kind, metadata }: any) => kind + '/' + metadata.name;
const sorted = (documents: any[]) => [...documents].sort((a, b) => key(a) < key(b) ? -1 : 1);

function podOf(documents: any[]): Pod {
  const deployment = documents.find(({ kind }) => kind === 'Deployment');
  const pod = deployment.spec.template.spec;
  const policy = documents.find(({ kind, metadata }) => kind === 'NetworkPolicy' && metadata.name === 'remote');
  return { deployment, pod, policy, container: pod.containers[0] };
}

/** Remote alone, plus everything that the joint pod adds or replaces. Nothing else may differ. */
function withPages(documents: any[], tier: keyof typeof tiers) {
  const { container, policy } = podOf(documents);
  const { configMap, settings } = tiers[tier];
  const namespace = 'sentropic-apps-remote-' + tier;
  container.ports.push({ name: 'pages', containerPort: 8081 }, { name: 'joint-health', containerPort: 9091 });
  container.envFrom.push(
    { configMapRef: { name: configMap } },
    { secretRef: { name: 'pages-session' } },
    { secretRef: { name: 'pages-admin' } },
    { secretRef: { name: 'pages-v1-s3', optional: true } },
    { secretRef: { name: 'pages-db', optional: true } },
    { secretRef: { name: 'pages-comments' } },
  );
  container.env.push(
    { name: 'PAGES_SESSION_DATABASE_URL', valueFrom: { secretKeyRef: { name: 'pages-db', key: 'DATABASE_URL', optional: true } } },
    { name: 'JOINT_FUNCTIONS', value: 'pages,remote' },
    { name: 'JOINT_PAGES_MEMORY_MB', value: '448' },
    { name: 'JOINT_REMOTE_MEMORY_MB', value: '256' },
    { name: 'UV_THREADPOOL_SIZE', value: '8' },
  );
  container.resources = { requests: { cpu: '150m', memory: '256Mi' }, limits: { cpu: '1500m', memory: '1280Mi' } };
  // The supervisor answers for the pod: one function that fails or is locked neither
  // restarts the pod nor takes the other one off its Service.
  for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) container[probe].httpGet.port = 'joint-health';
  policy.spec.ingress[0].ports.push({ protocol: 'TCP', port: 8081 });
  policy.spec.egress[0].to[0].podSelector = { matchLabels: { 'k8s-app': 'kube-dns' } };
  return [...documents,
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: configMap, namespace }, data: { ...commonSettings, ...settings } },
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'pages', namespace },
      spec: { selector: { 'app.kubernetes.io/name': 'remote' }, ports: [{ port: 8081, targetPort: 'pages' }] } },
  ];
}

// Remote alone, which every comparison below starts from. The digest is the one of the parsed
// objects, so the version of Kustomize does not matter. A change made on purpose to Remote's
// own manifests updates it, and the joint pod then has to be read again.
const alone = {
  'preprod': '34395e28057814b6', 'activation-1/preprod': 'c9ccfb50530ac4b9', 'activation-2/preprod': '550ffb2c54304f98',
  'prod': '6edfe2c836e4bf26', 'activation-1/prod': 'cc840b7eb0f5c18f', 'activation-2/prod': '6a27a80fd21260e7',
};
if (renders) test('the renders of Remote alone are those that the joint pod was reviewed with', () => {
  const digest = (path: string) => createHash('sha256').update(JSON.stringify(sorted(read(path)))).digest('hex').slice(0, 16);
  assert.deepEqual(Object.fromEntries(Object.keys(alone).map((path) => [path, digest(path)])), alone);
});

for (const tier of renders ? ['preprod', 'prod'] as const : []) {
  for (const directory of ['', 'activation-1/', 'activation-2/']) {
    test(`${directory}joint-${tier} is Remote alone plus the closed list of the joint pod`, () => {
      assert.deepEqual(sorted(read(directory + 'joint-' + tier)), sorted(withPages(read(directory + tier), tier)));
    });
  }

  test(`joint-${tier}: one pod at a time, whose Services reach the port of their function`, () => {
    const documents = read('joint-' + tier);
    const { container, deployment } = podOf(documents);
    // Remote's broker holds a fence: two pods would supersede each other.
    assert.equal(deployment.spec.replicas, 1);
    assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
    const reached = documents.filter(({ kind }) => kind === 'Service').map(({ metadata, spec }) => {
      assert.deepEqual(spec.selector, deployment.spec.template.metadata.labels);
      const [{ targetPort }] = spec.ports;
      return [metadata.name, container.ports.find(({ name }: any) => name === targetPort).containerPort];
    });
    assert.deepEqual(Object.fromEntries(reached), { remote: 8080, pages: 8081 });
  });

  test(`joint-${tier}: each function has its own settings, credentials and share of the memory`, () => {
    const documents = read('joint-' + tier);
    const { container, pod } = podOf(documents);
    // The joint program hands REMOTE_* to Remote alone and the names of Pages to Pages alone.
    const pages = documents.find(({ metadata }) => metadata.name === tiers[tier].configMap);
    const remote = documents.find(({ metadata }) => metadata.name === container.envFrom[0].configMapRef.name);
    assert.deepEqual(Object.keys(pages.data).filter((name) => /^(?:REMOTE|JOINT)_/u.test(name)), []);
    assert.deepEqual(Object.keys(remote.data).filter((name) => !name.startsWith('REMOTE_')), []);
    // Remote reads its credentials from files, Pages reads its own from variables: no Secret serves both.
    const files = pod.volumes.flatMap(({ projected }: any) => projected.sources.map(({ secret }: any) => secret.name));
    const variables = [...container.envFrom.flatMap(({ secretRef }: any) => secretRef?.name ?? []),
      ...container.env.flatMap(({ valueFrom }: any) => valueFrom?.secretKeyRef.name ?? [])];
    assert.ok(files.length > 0 && files.every((name: string) => name.startsWith('remote-')));
    assert.ok(variables.length > 0 && variables.every((name: string) => name.startsWith('pages-')));
    // Both heaps full must leave room for buffers, stacks and native code.
    const env = Object.fromEntries(container.env.map(({ name, value }: any) => [name, value]));
    const heaps = Number(env.JOINT_PAGES_MEMORY_MB) + Number(env.JOINT_REMOTE_MEMORY_MB);
    assert.equal(container.resources.limits.memory, '1280Mi');
    assert.ok(heaps <= 1280 * 0.7, `${heaps} MB of heaps in 1280 MiB`);
  });
}

test('a joint overlay is the overlay of its tier, the joint component and the Pages settings', () => {
  for (const tier of ['preprod', 'prod']) {
    const { configMapGenerator, ...overlay } = parse(readFileSync(new URL(`overlays/joint-${tier}/kustomization.yaml`, k8s), 'utf8'));
    assert.deepEqual(overlay, {
      apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization', namespace: 'sentropic-apps-remote-' + tier,
      resources: ['../' + tier], components: ['../../joint'],
    });
    // Not immutable: this is the same object as the one of the pod `pages` in
    // sentropic-apps, and the API would refuse to take the flag away on the way back.
    assert.deepEqual(configMapGenerator.map(({ literals: _, ...generator }: any) => generator), [{ name: 'pages-v0' }]);
  }
});
