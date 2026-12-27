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
  const { container, pod, policy } = podOf(documents);
  const { configMap, settings } = tiers[tier];
  const namespace = 'sentropic-apps-remote-' + tier;
  container.ports.push({ name: 'joint-health', containerPort: 9091 });
  container.env.push(
    { name: 'JOINT_FUNCTIONS', value: 'remote' },
    { name: 'JOINT_HEALTH_PORT', value: '9091' },
    { name: 'JOINT_REMOTE_MEMORY_MB', value: '256' },
  );
  container.resources.limits.memory = '384Mi';
  const pages = {
    name: 'pages',
    image: container.image,
    securityContext: container.securityContext,
    ports: [{ name: 'pages', containerPort: 8081 }, { name: 'pages-health', containerPort: 9092 }],
    envFrom: [
      { configMapRef: { name: configMap } },
      { secretRef: { name: 'pages-session' } },
      { secretRef: { name: 'pages-admin' } },
      { secretRef: { name: 'pages-v1-s3', optional: true } },
      { secretRef: { name: 'pages-db', optional: true } },
      { secretRef: { name: 'pages-comments' } },
    ],
    env: [
      { name: 'PAGES_SESSION_DATABASE_URL', valueFrom: { secretKeyRef: { name: 'pages-db', key: 'DATABASE_URL', optional: true } } },
      { name: 'JOINT_FUNCTIONS', value: 'pages' },
      { name: 'JOINT_HEALTH_PORT', value: '9092' },
      { name: 'JOINT_PAGES_MEMORY_MB', value: '448' },
    ],
    resources: { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '1000m', memory: '896Mi' } },
    startupProbe: { httpGet: { path: '/startupz', port: 'pages-health' }, periodSeconds: 2, timeoutSeconds: 3, failureThreshold: 30 },
    readinessProbe: { httpGet: { path: '/readyz', port: 'pages-health' }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 },
    livenessProbe: { httpGet: { path: '/livez', port: 'pages-health' }, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 },
  };
  pod.containers.push(pages);
  for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) container[probe].httpGet.port = 'joint-health';
  policy.spec.ingress[0].ports.push({ protocol: 'TCP', port: 8081 });
  policy.spec.egress[0].to[0].podSelector = { matchLabels: { 'k8s-app': 'kube-dns' } };
  documents.find((document) => key(document) === 'Service/remote').spec.publishNotReadyAddresses = true;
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
  'preprod': '73f0d3c24da8f9f1', 'activation-1/preprod': '4661f1876fa10d47', 'activation-2/preprod': '6a91d3bd3c828219',
  'prod': 'e085b09be383cecb', 'activation-1/prod': 'd4ecce979a462345', 'activation-2/prod': '9045fadd9f60106d',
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
    const { deployment, pod } = podOf(documents);
    // Remote's broker holds a fence: two pods would supersede each other.
    assert.equal(deployment.spec.replicas, 1);
    assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
    assert.deepEqual(pod.containers.map(({ name }: any) => name), ['remote', 'pages']);
    const ports = pod.containers.flatMap(({ ports }: any) => ports);
    assert.equal(new Set(ports.map(({ name }: any) => name)).size, ports.length);
    assert.equal(new Set(ports.map(({ containerPort }: any) => containerPort)).size, ports.length);
    const reached = documents.filter(({ kind }) => kind === 'Service').map(({ metadata, spec }) => {
      assert.deepEqual(spec.selector, deployment.spec.template.metadata.labels);
      assert.equal(spec.publishNotReadyAddresses, metadata.name === 'remote' ? true : undefined);
      const [{ targetPort }] = spec.ports;
      return [metadata.name, ports.find(({ name }: any) => name === targetPort).containerPort];
    });
    assert.deepEqual(Object.fromEntries(reached), { remote: 8080, pages: 8081 });
  });

  test(`joint-${tier}: each function has its own settings, credentials and share of the memory`, () => {
    const documents = read('joint-' + tier);
    const { pod } = podOf(documents);
    const [remote, pages] = pod.containers;
    assert.equal(remote.image, pages.image);
    assert.equal(pod.automountServiceAccountToken, false);
    assert.ok(!pod.shareProcessNamespace);
    const configOf = (container: any) => documents.find(({ metadata }) => metadata.name === container.envFrom[0].configMapRef.name);
    assert.deepEqual(Object.keys(configOf(pages).data).filter((name) => /^(?:REMOTE|JOINT)_/u.test(name)), []);
    assert.deepEqual(Object.keys(configOf(remote).data).filter((name) => !name.startsWith('REMOTE_')), []);
    const variableSecrets = (container: any) => [...container.envFrom.flatMap(({ secretRef }: any) => secretRef?.name ?? []),
      ...container.env.flatMap(({ valueFrom }: any) => valueFrom?.secretKeyRef?.name ?? [])];
    assert.deepEqual(variableSecrets(remote), []);
    assert.deepEqual(variableSecrets(pages), ['pages-session', 'pages-admin', 'pages-v1-s3', 'pages-db', 'pages-comments', 'pages-db']);
    assert.equal(pages.volumeMounts, undefined);
    const files = remote.volumeMounts.flatMap(({ name }: any) => pod.volumes.find((volume: any) => volume.name === name)
      .projected.sources.map(({ secret }: any) => secret.name));
    assert.deepEqual(files, ['remote-oidc', 'remote-session', 'remote-refresh', 'remote-db-app', 'remote-audit', 'remote-audit', 'remote-pinned-node']);
    for (const [container, limit, heap] of [[remote, 384, 256], [pages, 896, 448]]) {
      const env = Object.fromEntries(container.env.map(({ name, value }: any) => [name, value]));
      const heapValue = Number(env[`JOINT_${container.name.toUpperCase()}_MEMORY_MB`]);
      assert.equal(heapValue, heap);
      assert.equal(container.resources.limits.memory, `${limit}Mi`);
      assert.ok(heapValue <= limit * 0.7, `${container.name}: ${heapValue} MB of heap in ${limit} MiB`);
      for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) {
        const port = container.ports.find(({ name }: any) => name === container[probe].httpGet.port);
        assert.equal(port.containerPort, Number(env.JOINT_HEALTH_PORT));
      }
    }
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
