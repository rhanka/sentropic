import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, parseAllDocuments } from 'yaml';

// Pages and Remote in separate pods (deploy/k8s/joint). The expected objects are
// computed from the render of Remote alone: any other difference between the two
// fails here, in both tiers, staged or activated.
const renders = process.env.REMOTE_RENDERED_MANIFESTS;
const k8s = new URL('../deploy/k8s/', import.meta.url);
type Pod = { container: any; pod: any; deployment: any };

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

function podOf(documents: any[], name = 'remote'): Pod {
  const deployment = documents.find((document) => key(document) === 'Deployment/' + name);
  const pod = deployment.spec.template.spec;
  return { deployment, pod, container: pod.containers[0] };
}

/** Remote alone, plus the complete set of changes the joint overlays make. */
function withPages(documents: any[], tier: keyof typeof tiers) {
  const { container, pod } = podOf(documents);
  const { configMap, settings } = tiers[tier];
  const namespace = 'sentropic-apps-remote-' + tier;
  const remotePolicy = documents.find((document) => key(document) === 'NetworkPolicy/remote');
  remotePolicy.spec.egress[0].to[0].podSelector = { matchLabels: { 'k8s-app': 'kube-dns' } };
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
      { name: 'JOINT_PAGES_PORT', value: '8081' },
      { name: 'JOINT_PAGES_MEMORY_MB', value: '448' },
    ],
    resources: { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '1000m', memory: '896Mi' } },
    startupProbe: { httpGet: { path: '/startupz', port: 'pages-health' }, periodSeconds: 2, timeoutSeconds: 3, failureThreshold: 30 },
    readinessProbe: { httpGet: { path: '/readyz', port: 'pages-health' }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 2 },
    livenessProbe: { httpGet: { path: '/livez', port: 'pages-health' }, periodSeconds: 10, timeoutSeconds: 2, failureThreshold: 3 },
  };
  for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) container[probe].httpGet.port = 'joint-health';
  const label = { 'app.kubernetes.io/name': 'pages' };
  const selector = { matchLabels: label };
  const inNamespace = (name: string) => ({ matchLabels: { 'kubernetes.io/metadata.name': name } });
  const postgres = { matchLabels: { 'app.kubernetes.io/name': 'remote-postgres', 'app.kubernetes.io/component': 'postgres' } };
  const tcp = (port: number) => ({ protocol: 'TCP', port });
  const policy = (name: string, spec: object, annotations?: object) => ({
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
    metadata: { name, namespace, ...(annotations && { annotations }) }, spec,
  });
  return [...documents,
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: configMap, namespace }, data: { ...commonSettings, ...settings } },
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'pages', namespace },
      spec: { selector: label, ports: [{ port: 8081, targetPort: 'pages' }] } },
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'pages', namespace }, spec: {
      replicas: 1, strategy: { type: 'Recreate' }, selector,
      template: { metadata: { labels: label }, spec: {
        enableServiceLinks: false, automountServiceAccountToken: false, securityContext: pod.securityContext, containers: [pages],
      } },
    } },
    policy('pages-traefik-ingress', { podSelector: selector, policyTypes: ['Ingress'], ingress: [
      { from: [{ namespaceSelector: inNamespace('traefik') }], ports: [tcp(8081)] },
    ] }),
    policy('pages-egress', { podSelector: selector, policyTypes: ['Egress'], egress: [
      { to: [{ namespaceSelector: inNamespace('kube-system'), podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
        ports: [{ protocol: 'UDP', port: 53 }, tcp(53)] },
      { to: [{ podSelector: postgres }], ports: [tcp(5432)] },
      { to: [{ namespaceSelector: inNamespace('traefik'), podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }],
        ports: [tcp(8443)] },
      { to: [{ ipBlock: { cidr: '51.79.100.177/32' } }], ports: [tcp(443)] },
      { to: [{ ipBlock: { cidr: '54.39.60.208/32' } }, { ipBlock: { cidr: '2607:5300:205:700::1/128' } }], ports: [tcp(443)] },
    ] }, { 'pages.sent-tech.ca/egress-rationale': 'https://github.com/rhanka/sentropic-apps/blob/main/apps/pages/deploy/db.md' }),
    policy('joint-pages-to-postgres', { podSelector: postgres, policyTypes: ['Ingress'], ingress: [
      { from: [{ podSelector: selector }], ports: [tcp(5432)] },
    ] }),
  ];
}

// Remote alone, which every comparison below starts from. The digest is the one of the parsed
// objects, so the version of Kustomize does not matter. A change made on purpose to Remote's
// own manifests updates it and requires checking the joint overlays again.
const alone = {
  'preprod': '73f0d3c24da8f9f1', 'activation-1/preprod': '4661f1876fa10d47', 'activation-2/preprod': '6a91d3bd3c828219',
  'prod': 'e085b09be383cecb', 'activation-1/prod': 'd4ecce979a462345', 'activation-2/prod': '9045fadd9f60106d',
};
if (renders) test('the renders of Remote alone match the reviewed baseline', () => {
  const digest = (path: string) => createHash('sha256').update(JSON.stringify(sorted(read(path)))).digest('hex').slice(0, 16);
  assert.deepEqual(Object.fromEntries(Object.keys(alone).map((path) => [path, digest(path)])), alone);
});

for (const tier of renders ? ['preprod', 'prod'] as const : []) {
  for (const directory of ['', 'activation-1/', 'activation-2/']) {
    test(`${directory}joint-${tier} is Remote alone plus the closed list of joint changes`, () => {
      assert.deepEqual(sorted(read(directory + 'joint-' + tier)), sorted(withPages(read(directory + tier), tier)));
    });
  }

  test(`joint-${tier}: one pod per function and Services that select only ready pods of their function`, () => {
    const documents = read('joint-' + tier);
    const pods = ['remote', 'pages'].map((name) => {
      const workload = podOf(documents, name);
      const { deployment, pod } = workload;
      assert.equal(deployment.spec.replicas, 1);
      assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
      assert.deepEqual(deployment.spec.selector.matchLabels, { 'app.kubernetes.io/name': name });
      assert.deepEqual(pod.containers.map((container: any) => container.name), [name]);
      return workload;
    });
    const ports = pods.flatMap(({ container }) => container.ports);
    assert.equal(new Set(ports.map(({ name }: any) => name)).size, ports.length);
    assert.equal(new Set(ports.map(({ containerPort }: any) => containerPort)).size, ports.length);
    const reached = documents.filter(({ kind }) => kind === 'Service').map(({ metadata, spec }) => {
      const { deployment, container } = podOf(documents, metadata.name);
      assert.deepEqual(spec.selector, deployment.spec.template.metadata.labels);
      assert.equal(spec.publishNotReadyAddresses, undefined);
      const [{ targetPort }] = spec.ports;
      return [metadata.name, container.ports.find(({ name }: any) => name === targetPort).containerPort];
    });
    assert.deepEqual(Object.fromEntries(reached), { remote: 8080, pages: 8081 });

    const policies = documents.filter(({ kind }) => kind === 'NetworkPolicy');
    for (const [name, port] of [['remote', 8080], ['pages', 8081]] as const) {
      const labels = podOf(documents, name).deployment.spec.template.metadata.labels;
      const selected = policies.filter(({ spec }) => Object.entries(spec.podSelector.matchLabels ?? {})
        .every(([key, value]) => labels[key] === value));
      const ingress = selected.filter(({ spec }) => spec.policyTypes.includes('Ingress')).flatMap(({ spec }) => spec.ingress);
      assert.deepEqual(ingress, [{
        from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } } }],
        ports: [{ protocol: 'TCP', port }],
      }]);
      const egressPolicies = selected.filter(({ spec }) => spec.policyTypes.includes('Egress'));
      assert.deepEqual(egressPolicies.map(({ metadata }) => metadata.name), [name === 'remote' ? 'remote' : 'pages-egress']);
      const egress = egressPolicies.flatMap(({ spec }) => spec.egress ?? []);
      const dns = egress.filter((rule) => rule.ports?.some(({ port }) => port === 53));
      assert.equal(dns.length, 1);
      assert.deepEqual(dns[0].to, [{
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
        podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
      }]);
    }
  });

  test(`joint-${tier}: each function has its own settings, credentials and share of the memory`, async () => {
    const { takeJointConfig } = await import('../../../apps/joint/src/config.ts');
    const documents = read('joint-' + tier);
    const { pod, container: remote } = podOf(documents);
    const { pod: pagesPod, container: pages } = podOf(documents, 'pages');
    assert.equal(remote.image, pages.image);
    const total = (kind: string, unit: string, suffix: string) => [remote, pages].reduce((sum, container) => {
      const quantity = container.resources[kind][unit];
      assert.match(quantity, new RegExp(`^[0-9]+${suffix}$`, 'u'));
      return sum + Number.parseInt(quantity, 10);
    }, 0);
    assert.equal(total('limits', 'cpu', 'm'), 1500);
    assert.equal(total('limits', 'memory', 'Mi'), 1280);
    assert.equal(total('requests', 'cpu', 'm'), 150);
    assert.equal(total('requests', 'memory', 'Mi'), 256);
    for (const spec of [pod, pagesPod]) {
      assert.equal(spec.automountServiceAccountToken, false);
      assert.ok(!spec.hostNetwork && !spec.shareProcessNamespace);
    }
    assert.equal(pagesPod.volumes, undefined);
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
      // Secret values are provisioned at runtime. The supervisor takes the
      // rendered ConfigMap and env, with a stub for each named reference.
      const env = Object.fromEntries(container.env.map(({ name, value, valueFrom }: any) =>
        [name, valueFrom ? 'fixture' : value]));
      const config = takeJointConfig({ ...configOf(container).data, ...env });
      assert.deepEqual(config.functions.map(({ name, memoryMb }) => [name, memoryMb]), [[container.name, heap]]);
      assert.deepEqual(config.unknown, []);
      assert.equal(config.healthPort, container.name === 'pages' ? 9092 : 9091);
      if (container.name === 'pages') assert.equal(config.functions[0].port, 8081);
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
