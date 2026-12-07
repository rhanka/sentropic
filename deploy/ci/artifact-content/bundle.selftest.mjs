import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createPublicKey } from 'node:crypto';
import { checkActivationImage, checkWorkload, closed, component, object, openFlags, preprodBuilder, preprodRelay } from './bundle-checks.mjs';
import { checkConnectivity, checkNoOpenPolicy } from './network.selftest.mjs';
import { checkReservedHosts } from './routing.selftest.mjs';
const { parseAllDocuments } = createRequire('/tmp/content-tools/package.json')('yaml');
const load = file => parseAllDocuments(readFileSync(file, 'utf8')).map(doc => {
  assert.deepEqual(doc.errors, []); return doc.toJS();
}).filter(Boolean);
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`PASS: ${name}`); };
// T3 A4 prod cutover: candidate pins replace the live preservation pins.
const prodPins = {
  api: 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
  'auth-idp': 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
  'artifact-content': 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
  ui: 'ghcr.io/rhanka/sentropic-ui@sha256:18ad65c8b93c425b82647659dcf6d134c42a8e8112aa68fbbe0f115de87a749d',
};
// The export runner uses the prod serving API digest: the frozen G7 pin lacks the replica runners.
const prodExportApiImage = 'ghcr.io/rhanka/sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce';
const checkProdPins = objects => {
  for (const [name, expected] of Object.entries(prodPins)) {
    const containers = object(objects, 'Deployment', name).spec.template.spec.containers;
    assert.equal(containers.length, 1);
    assert.equal(containers[0].name, name);
    assert.doesNotMatch(containers[0].image, /:main(?:@|$)/);
    assert.equal(containers[0].image, expected, `${name} must use its T3 candidate digest without a mutable tag`);
  }
};
const prod = load('/rendered/prod.yaml');
const allContainers = value => {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    ['containers', 'initContainers', 'ephemeralContainers'].includes(key) ? child : allContainers(child));
};
const checkImmutableImages = objects => {
  const containers = allContainers(objects);
  assert(containers.length > 0, 'prod must contain workloads');
  for (const c of containers) assert.match(c.image, /@sha256:[a-f0-9]{64}$/, `${c.name} must use an immutable image`);
};
check('prod: the entire rendered overlay uses immutable images', () => checkImmutableImages(prod));
for (const [index, c] of allContainers(prod).entries()) for (const image of ['repo:main', 'repo:latest', 'repo:abcdef', 'repo']) {
  check(`prod: reject mutable ${c.name} image ${image}`, () => {
    const changed = structuredClone(prod);
    allContainers(changed)[index].image = image;
    assert.throws(() => checkImmutableImages(changed), /must use an immutable image/);
  });
}
check('prod: export uses the serving API image and postgres keeps its live digest', () => {
  const runner = object(prod, 'CronJob', 'sentropic-idp-identity-export').spec.jobTemplate.spec.template.spec
    .initContainers.find(c => c.name === 'export-replica').image;
  assert.equal(runner, prodExportApiImage);
  assert.equal(runner, prodPins.api, 'export runner must match the prod serving API pin');
  assert.equal(object(prod, 'StatefulSet', 'postgres').spec.template.spec.containers[0].image,
    'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b');
});
check('prod: API, IdP and UI use their T3 candidate GHCR digests without mutable tags', () => checkProdPins(prod));
for (const name of Object.keys(prodPins)) for (const tag of ['main', 'latest', 'abcdef', 'prod-20261106']) {
  check(`prod: reject ${name}:${tag}`, () => {
    const changed = structuredClone(prod);
    object(changed, 'Deployment', name).spec.template.spec.containers[0].image = `${prodPins[name].split('@')[0]}:${tag}`;
    assert.throws(() => checkProdPins(changed));
  });
}
for (const tier of ['prod', 'preprod']) check(`${tier}: public workloads need no registry pull secret`, () => {
  assert.doesNotMatch(readFileSync(`/rendered/${tier}.yaml`, 'utf8'), /imagePullSecrets|sentropic-registry/);
  if (tier === 'preprod') assert.equal(object(load(`/rendered/${tier}.yaml`), 'StatefulSet', 'postgres').spec.template.spec.containers[0].image, 'postgres:17-alpine');
});
function checkRoutes(objects, tier) {
  const domain = `${tier === 'preprod' ? 'preprod.' : ''}sentropic.sent-tech.ca`;
  for (const name of ['api', 'artifact-content']) {
    assert.equal(object(objects, 'ConfigMap', name).data.APP_ARTIFACT_CONTENT_BASE_DOMAIN, domain);
  }
  const hosts = [`*.${domain}`];
  const ingress = object(objects, 'Ingress', 'artifact-content');
  assert.equal(ingress.spec.ingressClassName, 'traefik');
  assert.deepEqual(ingress.metadata.annotations, {
    'cert-manager.io/cluster-issuer': 'letsencrypt-prod',
    'cert-manager.io/private-key-rotation-policy': 'Always',
    'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
    'traefik.ingress.kubernetes.io/router.tls': 'true',
    // Exact app/preprod/IdP routes must outrank the content wildcard.
    'traefik.ingress.kubernetes.io/router.priority': '1',
  });
  assert.deepEqual(ingress.spec.tls, [{ hosts, secretName: 'artifact-content-tls' }]);
  assert.deepEqual(ingress.spec.rules, hosts.map(host => ({ host, http: { paths: [{ path: '/', pathType: 'Prefix',
    backend: { service: { name: 'artifact-content', port: { name: 'http' } } } }] } })));
  assert(!objects.some(o => o.kind === 'Certificate'), 'CD overlays must delegate certificate writes to ingress-shim');
  assert.equal(object(objects, 'Ingress', 'sentropic').spec.rules[0].host, domain);
  assert.equal(object(objects, 'Ingress', 'sentropic').spec.rules[0].http.paths[0].backend.service.name, 'ui');
}
function checkNetwork(objects, tier) {
  const network = object(objects, 'NetworkPolicy', 'artifact-content').spec;
  assert.deepEqual(network, {
    podSelector: { matchLabels: component('artifact-content') }, policyTypes: ['Ingress', 'Egress'],
    ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'traefik' } },
      podSelector: { matchLabels: { 'app.kubernetes.io/name': 'traefik' } } }], ports: [{ protocol: 'TCP', port: 8791 }] }],
    egress: [
      { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'sentropic-artifact-builders' } },
        podSelector: { matchExpressions: [{ key: 'sentropic.dev/artifact-binding', operator: 'Exists' }] } }],
        ports: [{ protocol: 'TCP', port: 5173 }] },
      { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
        podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }], ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] },
      { to: [{ podSelector: { matchLabels: component('postgres') } }], ports: [{ protocol: 'TCP', port: 5432 }] },
    ],
  });
  const pg = object(objects, 'NetworkPolicy', 'allow-artifact-content-to-postgres').spec;
  assert.deepEqual(pg, { podSelector: { matchLabels: component('postgres') }, policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: { matchLabels: component('artifact-content') } }], ports: [{ protocol: 'TCP', port: 5432 }] }] });
  // A-LIVE W9 live edge: only the same-environment immo content host (radar-api reader pods).
  const immo = tier === 'prod' ? 'radar-immobilier' : 'radar-immobilier-preprod';
  assert.deepEqual(object(objects, 'NetworkPolicy', 'allow-immo-content-host-to-artifact-content').spec, {
    podSelector: { matchLabels: component('artifact-content') }, policyTypes: ['Ingress'],
    ingress: [{ from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': immo } },
      podSelector: { matchLabels: { 'app.kubernetes.io/name': 'radar-immobilier', 'app.kubernetes.io/component': 'api' } } }],
    ports: [{ protocol: 'TCP', port: 8791 }] }] });
  // Supervisor relay (A-LIVE §8.1): the API pods of this namespace only.
  assert.deepEqual(object(objects, 'NetworkPolicy', 'allow-api-to-artifact-content').spec, {
    podSelector: { matchLabels: component('artifact-content') }, policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: { matchLabels: component('api') } }], ports: [{ protocol: 'TCP', port: 8791 }] }] });
  // GB4 object store: preprod serves content from a same-namespace S3-compatible
  // store on exactly TCP 9000; prod keeps its store egress closed until its own
  // cutover receipt.
  const store = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === 'allow-artifact-content-to-object-store');
  if (tier === 'preprod') {
    assert(store, 'preprod must open its object store');
    assert.deepEqual(store.spec, {
      podSelector: { matchLabels: component('artifact-content') }, policyTypes: ['Egress'],
      egress: [{ to: [{ podSelector: { matchLabels: component('artifact-object-store') } }], ports: [{ protocol: 'TCP', port: 9000 }] }] });
  } else {
    assert(!store, `${tier}: object-store egress stays closed`);
  }
  checkObjectStore(objects, tier);
}
// The namespace-local store itself (overlays/preprod/artifact-object-store): digest-pinned, restricted pod, required
// root Secret, ingress from content and api only on TCP 9000, no egress. Prod renders no store.
function checkObjectStore(objects, tier) {
  const named = objects.filter(o => o.metadata.name === 'artifact-object-store');
  if (tier !== 'preprod') return assert.deepEqual(named, [], `${tier}: no object store`);
  assert.deepEqual(named.map(o => o.kind).sort(), ['NetworkPolicy', 'Service', 'ServiceAccount', 'StatefulSet']);
  const sts = object(objects, 'StatefulSet', 'artifact-object-store').spec;
  const pod = sts.template.spec;
  const [store] = pod.containers;
  assert.deepEqual(sts.selector.matchLabels, component('artifact-object-store'));
  assert.deepEqual(sts.template.metadata.labels, component('artifact-object-store'));
  assert.equal(pod.containers.length, 1);
  assert.match(store.image, /^docker\.io\/rustfs\/rustfs:[0-9.]+@sha256:[0-9a-f]{64}$/, 'store image pinned by digest');
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.deepEqual([pod.securityContext.runAsNonRoot, pod.securityContext.seccompProfile], [true, { type: 'RuntimeDefault' }]);
  assert.deepEqual(store.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
  assert.deepEqual(store.env.find(e => e.name === 'RUSTFS_CONSOLE_ENABLE'), { name: 'RUSTFS_CONSOLE_ENABLE', value: 'false' });
  for (const key of ['RUSTFS_ACCESS_KEY', 'RUSTFS_SECRET_KEY']) {
    assert.deepEqual(store.env.find(e => e.name === key).valueFrom, { secretKeyRef: { name: 'artifact-object-store', key, optional: false } },
      `${key} is required (RustFS falls back to a default credential)`);
  }
  assert.deepEqual(store.ports, [{ name: 's3', containerPort: 9000 }]);
  assert.deepEqual([store.readinessProbe.httpGet, store.livenessProbe.httpGet], [{ path: '/health/ready', port: 's3' }, { path: '/health', port: 's3' }]);
  assert.deepEqual(store.resources, { requests: { cpu: '15m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } });
  assert.deepEqual(store.volumeMounts, [{ name: 'data', mountPath: '/data' }, { name: 'logs', mountPath: '/logs' }, { name: 'tmp', mountPath: '/tmp' }]);
  assert.deepEqual(pod.volumes.map(v => [v.name, Object.keys(v).sort()]), [['logs', ['emptyDir', 'name']], ['tmp', ['emptyDir', 'name']]]);
  assert.deepEqual(sts.volumeClaimTemplates.map(t => [t.metadata.name, t.spec]), [['data',
    { accessModes: ['ReadWriteOnce'], storageClassName: 'block-standard', resources: { requests: { storage: '5Gi' } } }]]);
  const service = object(objects, 'Service', 'artifact-object-store').spec;
  assert.deepEqual([service.type, service.selector, service.ports], ['ClusterIP', component('artifact-object-store'), [{ name: 's3', port: 9000, targetPort: 's3' }]]);
  assert.deepEqual(object(objects, 'NetworkPolicy', 'artifact-object-store').spec, {
    podSelector: { matchLabels: component('artifact-object-store') }, policyTypes: ['Ingress', 'Egress'],
    ingress: [{ from: [{ podSelector: { matchLabels: component('artifact-content') } }, { podSelector: { matchLabels: component('api') } }],
      ports: [{ protocol: 'TCP', port: 9000 }] }], egress: [] });
}
const apiRelay = values => object(values, 'NetworkPolicy', 'allow-api-to-artifact-content').spec;
const liveEdge = values => object(values, 'NetworkPolicy', 'allow-immo-content-host-to-artifact-content').spec;
for (const tier of ['prod', 'preprod']) {
  const objects = load(`/rendered/${tier}.yaml`);
  check(`${tier}: real host parser denies reserved wildcard labels`, () => checkReservedHosts(objects));
  const preservedImages = tier === 'prod' ? prodPins : undefined;
  const qualify = (values, images = preservedImages) => { checkWorkload(values, tier, images); checkRoutes(values, tier); checkNetwork(values, tier); };
  check(`${tier}: closed workload, TLS routes, scoped network and restore access`, () => qualify(objects));
  check(`${tier}: one digest replacement covers API, IdP and content`, () => {
    const pinned = load(`/rendered/${tier}-pinned.yaml`);
    qualify(pinned, null);
    assert.equal(object(pinned, 'Deployment', 'artifact-content').spec.template.spec.containers[0].image,
      `ghcr.io/rhanka/sentropic-api@sha256:${'a'.repeat(64)}`);
  });
  for (const workload of ['api', 'artifact-content']) for (const flag of closed) {
    const enable = values => {
      object(values, 'Deployment', workload).spec.template.spec.containers[0].env.find(e => e.name === flag).value = '1';
      return values;
    };
    check(`${tier}: reject ${workload} ${flag}=1 on a tag`, () => {
      const tagged = enable(structuredClone(objects));
      object(tagged, 'Deployment', workload).spec.template.spec.containers[0].image = 'ghcr.io/rhanka/sentropic-api:unqualified';
      assert.throws(() => checkActivationImage(tagged), /opening requires digest-pinned/);
    });
    check(`${tier}: digest prerequisite accepts ${workload} ${flag}=1`, () => {
      const pinned = enable(load(`/rendered/${tier}-pinned.yaml`));
      checkActivationImage(pinned);
      for (const image of ['other@sha256:abc', `other@sha256:${'a'.repeat(64)}:tag`]) {
        object(pinned, 'Deployment', 'artifact-content').spec.template.spec.containers[0].image = image;
        assert.throws(() => checkActivationImage(pinned), /opening requires digest-pinned/);
      }
    });
  }
  const deny = (name, mutation) => check(`${tier}: reject ${name}`, () => {
    const copy = structuredClone(objects); mutation(copy); assert.throws(() => qualify(copy));
  });
  deny('reader enabled by main deployment', o => { object(o, 'Deployment', 'api').spec.template.spec.containers[0].env.find(e => e.name === 'APP_ARTIFACT_READER_ENABLED').value = '1'; });
  deny('live edge enabled without worker capacity', o => { object(o, 'ConfigMap', 'artifact-content').data.APP_ARTIFACT_LIVE_ENABLED = '1'; });
  const apiData = o => object(o, 'ConfigMap', 'api').data;
  deny('supervisor relay flag of the other tier', o => {
    object(o, 'ConfigMap', 'artifact-content').data.APP_ARTIFACT_SUPERVISOR_RELAY_ENABLED = tier === 'prod' ? '1' : '0';
  });
  deny('builder enabled without worker capacity', o => { apiData(o).ARTIFACT_BUILDER_ENABLED = '1'; });
  deny('builder relay through the other environment', o => {
    apiData(o).ARTIFACT_SUPERVISOR_RELAY_URL = `http://artifact-content.${tier === 'prod' ? 'sentropic-preprod' : 'sentropic'}.svc.cluster.local:8791`;
  });
  deny('api and content on different worker namespaces', o => { apiData(o).ARTIFACT_BUILDER_NAMESPACE = 'sentropic-artifact-builders-2'; });
  deny('builder cache on an object store outside this namespace', o => {
    apiData(o).ARTIFACT_BUILDER_CACHE_S3_ENDPOINT = 'http://artifact-object-store.sentropic.svc.cluster.local:9000';
  });
  deny('builder cache credential in the ConfigMap', o => { apiData(o).ARTIFACT_BUILDER_CACHE_S3_SECRET_ACCESS_KEY = 'x'; });
  deny('builder binding to another storage scope', o => {
    apiData(o).ARTIFACT_BUILDER_HOST_BINDINGS_JSON = '[{"clientId":"immo-preprod-host","hostId":"immo-preprod","storageScopeId":"radar-immobilier"}]';
  });
  const repository = patch => JSON.stringify([{ ...JSON.parse(preprodBuilder.ARTIFACT_BUILDER_REPOSITORIES_JSON)[0], ...patch }]);
  deny('builder repository on a numeric installation id', o => { apiData(o).ARTIFACT_BUILDER_REPOSITORIES_JSON = repository({ installationRef: '12345678' }); });
  deny('builder repository of another storage scope', o => {
    apiData(o).ARTIFACT_BUILDER_REPOSITORIES_JSON = repository({ storageScopeId: 'radar-immobilier' });
  });
  deny('builder repository opening a subPath', o => { apiData(o).ARTIFACT_BUILDER_REPOSITORIES_JSON = repository({ allowedSubPaths: ['', 'ui'] }); });
  if (tier === 'preprod') deny('builder repository dropped', o => { delete apiData(o).ARTIFACT_BUILDER_REPOSITORIES_JSON; });
  deny('live pages domain of the other tier', o => {
    const data = object(o, 'ConfigMap', 'artifact-content').data;
    data.APP_ARTIFACT_LIVE_PAGES_DOMAINS = tier === 'prod' ? 'pages.preprod.immo.sent-tech.ca=immo-preprod-live-1' : 'pages.immo.sent-tech.ca=immo-prod-live-1';
  });
  deny('content flag inherited from a secret', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].env = []; });
  deny('broad app credentials', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].envFrom[1].secretRef.name = 'sentropic-api'; });
  deny('cross-environment PG access', o => {
    object(o, 'NetworkPolicy', 'artifact-content').spec.egress.find(rule => rule.ports.some(p => p.port === 5432)).to[0].namespaceSelector = {};
  });
  deny('builder egress without namespace isolation', o => { delete object(o, 'NetworkPolicy', 'artifact-content').spec.egress[0].to[0].namespaceSelector; });
  deny('builder egress without binding isolation', o => { delete object(o, 'NetworkPolicy', 'artifact-content').spec.egress[0].to[0].podSelector; });
  deny('builder egress on another port', o => { object(o, 'NetworkPolicy', 'artifact-content').spec.egress[0].ports[0].port = 8787; });
  deny('unrestricted object-store egress', o => { object(o, 'NetworkPolicy', 'artifact-content').spec.egress.push({}); });
  deny('live edge from the other environment content host', o => {
    liveEdge(o).ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'] = tier === 'prod' ? 'radar-immobilier-preprod' : 'radar-immobilier';
  });
  deny('live edge from every immo pod', o => { delete liveEdge(o).ingress[0].from[0].podSelector; });
  deny('live edge from any namespace', o => { delete liveEdge(o).ingress[0].from[0].namespaceSelector; });
  deny('live edge on another port', o => { liveEdge(o).ingress[0].ports[0].port = 5173; });
  deny('missing supervisor relay ingress', o => { o.splice(o.findIndex(v => v.metadata.name === 'allow-api-to-artifact-content'), 1); });
  deny('supervisor relay from the other environment', o => {
    apiRelay(o).ingress[0].from[0].namespaceSelector = { matchLabels: { 'kubernetes.io/metadata.name': tier === 'prod' ? 'sentropic-preprod' : 'sentropic' } };
  });
  deny('supervisor relay from every app pod', o => { delete apiRelay(o).ingress[0].from[0].podSelector; });
  deny('supervisor relay on another port', o => { apiRelay(o).ingress[0].ports[0].port = 5173; });
  deny('missing live edge', o => { o.splice(o.findIndex(v => v.metadata.name === 'allow-immo-content-host-to-artifact-content'), 1); });
  deny('missing content wildcard TLS', o => { object(o, 'Ingress', 'artifact-content').spec.tls[0].hosts.pop(); });
  deny('second pinned wildcard host', o => {
    const d = object(o, 'ConfigMap', 'artifact-content').data.APP_ARTIFACT_CONTENT_BASE_DOMAIN;
    object(o, 'Ingress', 'artifact-content').spec.tls[0].hosts.push(`*.pinned.${d}`);
  });
  deny('explicit certificate requiring CD write permissions', o => { o.push({ kind: 'Certificate', metadata: { name: 'unexpected', namespace: o[0].metadata.namespace } }); });
  deny('wildcard outranks exact app routes', o => { object(o, 'Ingress', 'artifact-content').metadata.annotations['traefik.ingress.kubernetes.io/router.priority'] = '999'; });
  deny('independent content image', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].image = 'other:latest'; });
  deny('world-readable signing key', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.volumes[0].secret.defaultMode = 292; });
  deny('missing signing-key group access', o => { delete object(o, 'Deployment', 'artifact-content').spec.template.spec.securityContext.fsGroup; });
  // GB4 requiredness: the serving tier must hard-require its runtime Secrets; a closed
  // tier must keep them optional. Deleting the marker throws in both tiers (deepEqual
  // is exact), the re-optionalized mutation is preprod-only (prod already optional).
  deny('runtime Secret requiredness drift', o => { delete object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].envFrom[1].secretRef.optional; });
  deny('signing Secret requiredness drift', o => { delete object(o, 'Deployment', 'artifact-content').spec.template.spec.volumes[0].secret.optional; });
  deny('api activation flags inherited from a secret', o => {
    const env = object(o, 'Deployment', 'api').spec.template.spec.containers[0].env;
    env.splice(env.findIndex(e => e.name === 'APP_ARTIFACT_HOST_ENABLED'), 1);
  });
  deny('a tier-closed flag opened on a workload', o => {
    const unlisted = closed.find(name =>
      !(openFlags[tier]['artifact-content'] ?? []).includes(name) && !(openFlags[tier].api ?? []).includes(name));
    object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].env.find(e => e.name === unlisted).value = '1';
  });
  for (const [workload, flags] of Object.entries(openFlags[tier])) for (const flag of flags) {
    deny(`${workload} ${flag} closed again`, o => {
      object(o, 'Deployment', workload).spec.template.spec.containers[0].env.find(e => e.name === flag).value = '0';
    });
  }
  if (tier === 'preprod') {
    deny('runtime Secret re-optionalized', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].envFrom[1].secretRef.optional = true; });
    deny('signing Secret re-optionalized', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.volumes[0].secret.optional = true; });
    deny('content flag on the api deployment', o => { object(o, 'Deployment', 'api').spec.template.spec.containers[0].env.find(e => e.name === 'APP_ARTIFACT_CONTENT_ENABLED').value = '1'; });
    deny('host flag on the content deployment', o => { object(o, 'Deployment', 'artifact-content').spec.template.spec.containers[0].env.find(e => e.name === 'APP_ARTIFACT_HOST_ENABLED').value = '1'; });
    // s-conductor decision 2026-11-08: the api host surface stays closed in preprod
    // (no storage credential is minted), so reopening it or its quota must fail.
    deny('host flag reopened on the api deployment', o => { object(o, 'Deployment', 'api').spec.template.spec.containers[0].env.find(e => e.name === 'APP_ARTIFACT_HOST_ENABLED').value = '1'; });
    deny('artifact quota declared on the closed api host', o => { object(o, 'ConfigMap', 'api').data.APP_ARTIFACT_QUOTA_BYTES = '1073741824'; });
    deny('missing object-store egress', o => { o.splice(o.findIndex(v => v.metadata.name === 'allow-artifact-content-to-object-store'), 1); });
    deny('object-store egress without the component label', o => { delete object(o, 'NetworkPolicy', 'allow-artifact-content-to-object-store').spec.egress[0].to[0].podSelector; });
    deny('object-store egress to every pod of the namespace', o => { object(o, 'NetworkPolicy', 'allow-artifact-content-to-object-store').spec.egress[0].to[0].podSelector = {}; });
    deny('object-store egress across namespaces', o => { object(o, 'NetworkPolicy', 'allow-artifact-content-to-object-store').spec.egress[0].to[0].namespaceSelector = {}; });
    deny('object-store egress on another port', o => { object(o, 'NetworkPolicy', 'allow-artifact-content-to-object-store').spec.egress[0].ports[0].port = 443; });
    const storeNp = o => object(o, 'NetworkPolicy', 'artifact-object-store').spec;
    const storePod = o => object(o, 'StatefulSet', 'artifact-object-store').spec.template.spec;
    deny('object store image by tag only', o => { storePod(o).containers[0].image = 'docker.io/rustfs/rustfs:1.0.4'; });
    deny('object store root credential optional', o => { storePod(o).containers[0].env.find(e => e.name === 'RUSTFS_ACCESS_KEY').valueFrom.secretKeyRef.optional = true; });
    deny('object store console enabled', o => { storePod(o).containers[0].env.find(e => e.name === 'RUSTFS_CONSOLE_ENABLE').value = 'true'; });
    deny('object store writable root filesystem', o => { storePod(o).containers[0].securityContext.readOnlyRootFilesystem = false; });
    deny('object store reachable by every pod', o => { storeNp(o).ingress[0].from.push({ podSelector: {} }); });
    deny('object store reachable across namespaces', o => { storeNp(o).ingress[0].from[0].namespaceSelector = {}; });
    deny('object store with egress', o => { storeNp(o).egress = [{ ports: [{ protocol: 'TCP', port: 443 }] }]; });
    deny('object store PVC resized', o => { object(o, 'StatefulSet', 'artifact-object-store').spec.volumeClaimTemplates[0].spec.resources.requests.storage = '50Gi'; });
    deny('object store readiness on another path', o => { storePod(o).containers[0].readinessProbe.httpGet.path = '/'; });
    deny('object store memory limit raised', o => { storePod(o).containers[0].resources.limits.memory = '4Gi'; });
    deny('object store Service exposed', o => { object(o, 'Service', 'artifact-object-store').spec.type = 'NodePort'; });
    deny('object store missing', o => { o.splice(o.findIndex(v => v.kind === 'StatefulSet' && v.metadata.name === 'artifact-object-store'), 1); });
    deny('object-store egress widens to a CIDR', o => { object(o, 'NetworkPolicy', 'allow-artifact-content-to-object-store').spec.egress[0].to.push({ ipBlock: { cidr: '0.0.0.0/0' } }); });
  }
}
const combined = [...load('/rendered/prod.yaml'), ...load('/rendered/preprod.yaml')];
check('both environments: effective additive network reachability and denial matrix', () => checkConnectivity(combined));
check('reject an extra policy opening content across namespaces', () => {
  const copy = structuredClone(combined);
  copy.push({ kind: 'NetworkPolicy', metadata: { name: 'accidental-open', namespace: 'sentropic' },
    spec: { podSelector: { matchLabels: component('artifact-content') }, policyTypes: ['Ingress'], ingress: [{}] } });
  assert.throws(() => checkConnectivity(copy));
});
for (const [ns, peer] of [['sentropic', 'radar-immobilier-preprod'], ['sentropic-preprod', 'radar-immobilier']]) {
  check(`reject an extra policy admitting ${peer} into ${ns} content`, () => {
    const copy = structuredClone(combined);
    const extra = structuredClone(copy.find(o => o.metadata.namespace === ns && o.metadata.name === 'allow-immo-content-host-to-artifact-content'));
    extra.metadata.name = 'accidental-live-edge';
    extra.spec.ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'] = peer;
    copy.push(extra);
    assert.throws(() => checkConnectivity(copy), /cross-environment live edge denied/);
  });
}
check('reject a content set without the live edge', () => {
  const copy = combined.filter(o => o.metadata.name !== 'allow-immo-content-host-to-artifact-content');
  assert.throws(() => checkConnectivity(copy), /must reach the live edge/);
});
check('reject a content set without the supervisor relay ingress', () => {
  const copy = combined.filter(o => o.metadata.name !== 'allow-api-to-artifact-content');
  assert.throws(() => checkConnectivity(copy), /must reach the supervisor relay/);
});
for (const [ns, peer] of [['sentropic', 'sentropic-preprod'], ['sentropic-preprod', 'sentropic']]) {
  check(`reject an extra policy admitting the ${peer} API into ${ns} content`, () => {
    const copy = structuredClone(combined);
    const extra = structuredClone(copy.find(o => o.metadata.namespace === ns && o.metadata.name === 'allow-api-to-artifact-content'));
    extra.metadata.name = 'accidental-api-relay';
    extra.spec.ingress[0].from[0].namespaceSelector = { matchLabels: { 'kubernetes.io/metadata.name': peer } };
    copy.push(extra);
    assert.throws(() => checkConnectivity(copy), /cross-environment content ingress denied/);
  });
}
check('preprod: relay key and builder values pass the runtime parsers', () => {
  // supervisor-relay.ts supervisorRelayFromEnv: one or two canonical base64 Ed25519 SPKI DER entries.
  for (const entry of preprodRelay.APP_ARTIFACT_SUPERVISOR_PUBLIC_KEYS.split(/\s+/)) {
    assert.match(entry, /^[A-Za-z0-9+/]+={0,2}$/);
    const key = createPublicKey({ key: Buffer.from(entry, 'base64'), format: 'der', type: 'spki' });
    assert.equal(key.asymmetricKeyType, 'ed25519');
    assert.equal(key.export({ type: 'spki', format: 'der' }).toString('base64'), entry);
  }
  // placement.ts builderPlacement and supervisor-relay.ts relayBase: same namespace, internal Service host of preprod.
  const label = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
  const { ARTIFACT_BUILDER_NAMESPACE: ns, ARTIFACT_BUILDER_SERVICE_DOMAIN: domain } = preprodBuilder;
  assert(label.test(ns) && domain.startsWith(`${ns}.svc.`) && domain.split('.').every(part => label.test(part)));
  for (const name of ['ARTIFACT_SUPERVISOR_RELAY_URL', 'ARTIFACT_LIVE_EDGE_INTERNAL_URL']) {
    const url = new URL(preprodBuilder[name]);
    assert.deepEqual([url.protocol, url.hostname, url.port, url.pathname, url.search, url.hash],
      ['http:', 'artifact-content.sentropic-preprod.svc.cluster.local', '8791', '/', '', ''], name);
  }
  // cache-storage.ts readBuilderCacheStorage: the namespace-local object store Service, path-style, TCP 9000.
  const cache = new URL(preprodBuilder.ARTIFACT_BUILDER_CACHE_S3_ENDPOINT);
  assert.deepEqual([cache.protocol, cache.hostname, cache.port, cache.pathname],
    ['http:', 'artifact-object-store.sentropic-preprod.svc.cluster.local', '9000', '/'], 'ARTIFACT_BUILDER_CACHE_S3_ENDPOINT');
  assert.match(preprodBuilder.ARTIFACT_BUILDER_CACHE_S3_BUCKET, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  const [binding] = JSON.parse(preprodBuilder.ARTIFACT_BUILDER_HOST_BINDINGS_JSON);
  const [broker] = JSON.parse(preprodBuilder.GITHUB_APP_BROKER_BINDINGS_JSON);
  const [target] = JSON.parse(preprodBuilder.GITHUB_APP_TARGETS_JSON);
  assert.deepEqual(Object.keys(binding).sort(), ['clientId', 'hostId', 'storageScopeId']);
  assert.equal(binding.clientId, broker.clientId); assert.equal(binding.storageScopeId, broker.storageScopeId);
  assert.deepEqual([target.storageScopeId, target.repoId], [broker.storageScopeId, broker.repoId]);
  // forge-binding.ts forgeConfig: closed keys (KEYS_WS with installWorkspaces), SG0-app enrollment ref (never a numeric installation id),
  // the entry of the GitHub App target, root-only subPath until the pod bootstrap is subPath-aware.
  const repositories = JSON.parse(preprodBuilder.ARTIFACT_BUILDER_REPOSITORIES_JSON);
  assert.equal(repositories.length, 1);
  const [repository] = repositories;
  assert.deepEqual(Object.keys(repository).sort(), ['allowedSubPaths', 'installWorkspaces', 'installationRef', 'locator', 'repoId', 'storageScopeId']);
  assert.deepEqual(repository.installWorkspaces, ['ui', 'packages/radar-domain', 'packages/radar-scoring', 'packages/radar-sources']);
  assert.match(repository.installationRef, /^enroll_[0-9a-fA-F-]{36}$/, 'installationRef is the SG0-app enrollment ref');
  assert.deepEqual([repository.locator, repository.storageScopeId, repository.repoId], [target.locator, target.storageScopeId, target.repoId]);
  assert.deepEqual(repository.allowedSubPaths, ['']);
});
check('both environments: no rendered policy widens the default-deny', () => checkNoOpenPolicy(combined));
check('reject an allow-all rule beside the default-deny', () => {
  const copy = structuredClone(combined);
  copy.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === 'allow-ui-to-api').spec.ingress
    .push({ ports: [{ protocol: 'TCP', port: 8787 }] });
  assert.throws(() => checkNoOpenPolicy(copy), /without peers/);
});
const relayRule = { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'npm-relay' } },
  podSelector: { matchLabels: { 'app.kubernetes.io/name': 'npm-relay' } } }], ports: [{ protocol: 'TCP', port: 4873 }] };
const httpsRule = { to: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ protocol: 'TCP', port: 443 }, { protocol: 'TCP', port: 6443 }] };
for (const [name, egress, error] of [
  ['relay and Kubernetes API only, isolating the API', [relayRule, httpsRule], /DNS|PostgreSQL/],
  ['an API allowlist without the relay', [httpsRule, { to: [{ podSelector: { matchLabels: component('postgres') } }] },
    { to: [{ podSelector: { matchLabels: component('auth-idp') } }] },
    { to: [{ namespaceSelector: {}, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }] }], /npm relay/],
  ['an API allowlist opening 443 without the in-cluster immo ingress hop', [relayRule, httpsRule,
    { to: [{ podSelector: { matchLabels: component('postgres') } }] }, { to: [{ podSelector: { matchLabels: component('auth-idp') } }] },
    { to: [{ namespaceSelector: {}, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }] }], /SG4b/],
]) check(`reject an API egress policy with ${name}`, () => {
  const copy = structuredClone(combined);
  copy.push({ kind: 'NetworkPolicy', metadata: { name: 'api-egress', namespace: 'sentropic-preprod' },
    spec: { podSelector: { matchLabels: component('api') }, policyTypes: ['Egress'], egress } });
  assert.throws(() => checkConnectivity(copy), error);
});
console.log(`${passed} PASS, 0 failures`);
