import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readRemoteConfig } from '../src/config/startup.ts';
import { negativeFixtures } from './fixtures/manifests/negative.ts';
import { appConfig, issuedExpiry, overlayConfig } from './fixtures/manifests/overlay.ts';

import { parse, parseAllDocuments } from 'yaml';
const k8s = new URL('../deploy/k8s/', import.meta.url);
const kustomization = { apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization' };
const image = 'ghcr.io/rhanka/sentropic-apps-remote@sha256:' + '0'.repeat(64);
const alone = {
  budget: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
  ports: [{ name: 'http', containerPort: 8080 }, { name: 'health', containerPort: 9090 }],
  probes: 'health',
  // Objects and containers next to Remote.
  kinds: [] as string[],
  containers: ['remote'],
};
// Pages in its own Deployment (deploy/k8s/joint). tests/joint-manifests.test.ts holds the
// exact list of what it adds; here Remote's own contract must still hold in full.
const joint: typeof alone = {
  budget: { ...alone.budget, limits: { cpu: '500m', memory: '384Mi' } },
  ports: [...alone.ports, { name: 'joint-health', containerPort: 9091 }],
  probes: 'joint-health',
  kinds: ['ConfigMap', 'Deployment', 'NetworkPolicy', 'NetworkPolicy', 'NetworkPolicy', 'Service'],
  containers: ['remote'],
};
const tiers = {
  preprod: 'https://preprod.remote.sent-tech.ca',
  prod: 'https://remote.sent-tech.ca',
};
const renderDirectory = process.env.REMOTE_RENDERED_MANIFESTS;

function stagedResources(tier: string, namespace: string) {
  const read = (path: string) => parse(readFileSync(new URL(path, k8s), 'utf8'));
  const base = read('base/kustomization.yaml');
  const overlay = read('overlays/' + tier + '/kustomization.yaml');
  // The Node runner has no Docker access. Constrain the source check to a
  // resource list and namespace transform; the manifest target runs Kustomize.
  assert.deepEqual(base, {
    ...kustomization,
    resources: ['deployment.yaml', 'service.yaml',
      'networkpolicy.yaml', 'networkpolicy-job.yaml', 'migration-job.yaml', '../../sql'],
  });
  const { configMapGenerator, ...source } = overlay;
  assert.deepEqual(source, { ...kustomization, namespace, resources: ['../../base'] });
  assert.equal(configMapGenerator.length, 1);

  const resources = [
    ...base.resources.filter((path: string) => !path.startsWith('../')).map((path: string) => read('base/' + path)),
    overlayConfig(tier),
  ];
  for (const resource of resources) {
    assert.ok(!Object.hasOwn(resource.metadata, 'namespace'), 'namespace belongs on the overlay');
    resource.metadata.namespace = namespace;
  }
  return resources;
}

function readRender(path: string) {
  return parseAllDocuments(readFileSync(path, 'utf8')).map((document) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
}

function workload(resources, name = 'remote') {
  return {
    resources,
    deployment: resources.find(({ kind, metadata }) => kind === 'Deployment' && metadata.name === name),
    service: resources.find(({ kind, metadata }) => kind === 'Service' && metadata.name === name),
    job: resources.find(({ kind }) => kind === 'Job'),
    config: appConfig(resources),
  };
}

function podSecurityViolations(deployment, name: string) {
  const pod = deployment?.spec.template.spec;
  const container = pod?.containers.find((entry) => entry.name === name);
  const problems: string[] = [];
  if (!pod || !container) return [`${name}: missing application pod`];
  if (pod.hostNetwork || pod.hostPID || pod.hostIPC || pod.shareProcessNamespace
      || pod.initContainers?.length || pod.containers.length !== 1
      || container.ports?.some(({ hostPort }) => hostPort !== undefined)) {
    problems.push(`${name}: pod must use isolated namespaces and one container without host ports`);
  }
  const { runAsNonRoot, runAsUser, runAsGroup, seccompProfile } = pod.securityContext ?? {};
  const security = container.securityContext;
  if (runAsNonRoot !== true || runAsUser !== 1000 || runAsGroup !== 1000
      || seccompProfile?.type !== 'RuntimeDefault' || security?.privileged
      || security?.allowPrivilegeEscalation !== false || security?.readOnlyRootFilesystem !== true
      || security?.capabilities?.drop?.join(',') !== 'ALL' || security?.capabilities?.add?.length
      || security?.runAsUser === 0 || security?.runAsGroup === 0 || security?.runAsNonRoot === false
      || (security?.seccompProfile && security.seccompProfile.type !== 'RuntimeDefault')) {
    problems.push(`${name}: application security context must restrict privileges`);
  }
  if (name === 'pages') {
    if (pod.automountServiceAccountToken !== false || ![undefined, 'default'].includes(pod.serviceAccountName)) {
      problems.push('pages: use the default identity without an API token');
    }
    const secrets = [...(container.envFrom ?? []).flatMap(({ secretRef }) => secretRef?.name ?? []),
      ...(container.env ?? []).flatMap(({ valueFrom }) => valueFrom?.secretKeyRef?.name ?? [])];
    if (pod.volumes?.length || container.volumeMounts?.length || secrets.some((secret) => !secret.startsWith('pages-'))) {
      problems.push('pages: use only Pages environment Secrets and no volumes');
    }
  }
  return problems;
}

function violations(resources, namespace: string, shape = alone): string[] {
  const problems: string[] = [];
  const { deployment, job, config } = workload(resources);
  const pod = deployment?.spec.template.spec;
  const jobPod = job?.spec.template.spec;
  const container = pod?.containers.find(({ name }) => name === 'remote');
  const env = Object.fromEntries((container?.env ?? []).map(({ name, value }) => [name, value]));
  const text = JSON.stringify(resources);

  const applications = [['remote', deployment, shape.budget]] as const;
  const pages = ['pages', workload(resources, 'pages').deployment, {
    requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '1000m', memory: '896Mi' },
  }] as const;
  for (const [name, application, budget] of shape === joint ? [...applications, pages] : applications) {
    const spec = application?.spec.template.spec;
    const app = spec?.containers.find((entry) => entry.name === name);
    problems.push(...podSecurityViolations(application, name));
    if (application?.spec.replicas !== 1) problems.push('replicas must equal 1');
    if (application?.spec.strategy?.type !== 'Recreate') problems.push('strategy must be Recreate');
    if (app?.image !== image) problems.push('image must use the staged digest placeholder');
    if (spec?.enableServiceLinks !== false) problems.push('the application pod must disable service links');
    const grace = spec?.terminationGracePeriodSeconds;
    if ((name === 'remote' || grace !== undefined) && (!Number.isInteger(grace) || grace < 1 || grace > 30)) {
      problems.push('termination grace must be between 1 and 30 seconds');
    }
    if (Object.entries(budget).some(([kind, limits]) => Object.entries(limits)
      .some(([unit, value]) => app?.resources?.[kind]?.[unit] !== value))) {
      problems.push('resource budget must match the platform request');
    }
    if (spec?.volumes?.some((volume) => volume.persistentVolumeClaim)) problems.push('PVC is forbidden');
  }

  // The Service is named `remote`: with service links the kubelet injects
  // REMOTE_SERVICE_HOST and its siblings, and the strict startup parser refuses
  // every unknown REMOTE_* key, so the pod would never start.
  // Each workload runs under its own platform-provisioned identity, and neither
  // receives a Kubernetes API token.
  if (pod?.serviceAccountName !== 'remote' || pod?.automountServiceAccountToken !== false) {
    problems.push('the application must run as remote without an API token');
  }
  if (jobPod?.serviceAccountName !== 'remote-migration' || jobPod?.automountServiceAccountToken !== false) {
    problems.push('the migration Job must run as remote-migration without an API token');
  }

  if (env.REMOTE_MAX_ENROLMENT_AGE_DAYS !== '90') problems.push('enrolment age must be 90 days');
  if (env.REMOTE_EDGE_CLIENT_IP_MODE !== 'unavailable') problems.push('edge client IP mode must be unavailable');
  if (/mmdb/iu.test(text)) problems.push('MMDB is forbidden');
  if (/anomaly[_-]*(?:hash[_-]*)?salt/iu.test(text)) problems.push('anomaly salt is forbidden');

  const credentials = pod?.volumes?.find(({ name }) => name === 'remote-credentials');
  const bindings = new Map<string, string>();
  const destinations = new Set<string>();
  for (const source of credentials?.projected?.sources ?? []) {
    // The credentials volume projects Secrets only: a ConfigMap (or any
    // other) projection could write the same destination files.
    const { secret } = source ?? {};
    if (!secret || Object.keys(source ?? {}).some((key) => key !== 'secret')) {
      problems.push('the credentials volume must project Secrets only');
      continue;
    }
    // A Secret projection without `items` exposes every key of the Secret,
    // so each projection must list the keys it writes explicitly.
    if (!Array.isArray(secret.items) || secret.items.length === 0) {
      problems.push('a Secret projection in the credentials volume must list its items explicitly');
      continue;
    }
    for (const { key, path } of secret.items) {
      // Two projections may not write the same destination file: a later
      // source would shadow the credential the *_REF env points at.
      if (destinations.has(path)) {
        problems.push('conflicting projection path ' + path + ' in the credentials volume');
      } else {
        destinations.add(path);
      }
      // `optional` lives on the Secret projection, not on individual items.
      const append = key === 'REMOTE_AUDIT_APPEND_URL' || key === 'REMOTE_AUDIT_APPEND_CREDENTIAL';
      if (path === key && (append ? secret.optional === true : !secret.optional)) bindings.set(key, secret.name);
    }
  }
  // PostgreSQL audit is part of the same contract: the projected Secret name
  // must equal the staged *_REF value, and the item key must equal its path.
  for (const key of [
    'REMOTE_OIDC_CLIENT_SECRET', 'REMOTE_SESSION_KEY', 'REMOTE_REFRESH_NONCE_KEY',
    'REMOTE_DB_URL', 'REMOTE_AUDIT_APPEND_URL', 'REMOTE_AUDIT_APPEND_CREDENTIAL',
    'REMOTE_AUDIT_DB_URL',
  ]) {
    if (!bindings.get(key) || bindings.get(key) !== env[key + '_REF']) {
      problems.push('missing ' + key + ' binding');
    }
    if (Object.hasOwn(env, key) || Object.hasOwn(config?.data ?? {}, key)) {
      problems.push('credential must be projected by reference');
    }
  }

  // The schema-owning migration credential is reserved for the pre-deploy
  // Job: the running app must never reach it, so a file-read or code-exec
  // flaw in the app cannot connect as the owning role. Reject the migration
  // Secret itself — by name, under any key, optional or not — in any app pod
  // volume and in the app env: by plain value, by valueFrom secretKeyRef and
  // by envFrom secretRef, in every application container (initContainers
  // included), not only the exact REMOTE_DB_MIGRATION_URL projection.
  const migrationSecret = 'remote-db-migration';
  const mountsMigrationSecret = (pod?.volumes ?? []).some((volume) =>
    volume.secret?.secretName === migrationSecret ||
    (volume.projected?.sources ?? []).some(({ secret }) => secret?.name === migrationSecret));
  const appContainers = [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])];
  const envNamesMigrationSecret = appContainers.some((appContainer) =>
    (appContainer.env ?? []).some(({ name, value, valueFrom }) =>
      name === 'REMOTE_DB_MIGRATION_URL_REF' || value === migrationSecret ||
      valueFrom?.secretKeyRef?.name === migrationSecret) ||
    (appContainer.envFrom ?? []).some(({ secretRef }) => secretRef?.name === migrationSecret)) ||
    Object.hasOwn(config?.data ?? {}, 'REMOTE_DB_MIGRATION_URL_REF') ||
    Object.values(config?.data ?? {}).some((value) => value === migrationSecret);
  if (bindings.has('REMOTE_DB_MIGRATION_URL') || mountsMigrationSecret || envNamesMigrationSecret) {
    problems.push('the schema-owning migration credential must not be mounted on the app pod');
  }

  // Server-lot site-login wiring: the login allowlist must contain the tier
  // owner and the step-up return paths must contain the done page; the
  // redirect must stay the tier origin callback the wiring requires.
  const owner = config?.data?.REMOTE_OWNER_USER_ID;
  if (!(config?.data?.REMOTE_AUTH_ALLOWED_USER_IDS ?? '').split(',').includes(owner)) {
    problems.push('the site-login allowlist must include the tier owner');
  }
  if (!(config?.data?.REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS ?? '').split(',').includes('/auth/step-up/done')) {
    problems.push('the step-up return paths must include the done page');
  }
  if (config?.data?.REMOTE_OIDC_REDIRECT_URI !== (config?.data?.REMOTE_PUBLIC_ORIGIN ?? '') + '/auth/callback') {
    problems.push('the OIDC redirect must equal the tier origin callback');
  }

  const privatePortNumbers = [9090, 9091, ...(shape === joint ? [9092] : [])];
  const privatePorts = new Set([...privatePortNumbers, ...privatePortNumbers.map(String),
    ...resources.filter(({ kind }) => kind === 'Deployment').flatMap(({ spec }) => spec.template.spec.containers)
      .flatMap(({ ports }) => (ports ?? []).filter(({ containerPort }) => privatePortNumbers.includes(containerPort)).map(({ name }) => name))]);
  for (const resource of resources) {
    if (resource.metadata.namespace === 'sentropic') problems.push('forbidden namespace sentropic');
    else if (resource.metadata.namespace !== namespace) problems.push('resource is outside the overlay namespace');

    if (resource.kind === 'HorizontalPodAutoscaler') problems.push('HPA is forbidden');
    if (resource.kind === 'PersistentVolumeClaim') problems.push('PVC is forbidden');
    if (resource.kind === 'Secret') problems.push('Secret objects are forbidden');
    if (resource.kind === 'Service' && resource.spec.ports.some(({ port, targetPort, nodePort }) =>
      [port, targetPort, nodePort].some((value) => privatePorts.has(value)))) {
      problems.push('Service cannot expose port 9090');
    }
  }

  return problems;
}

function checkOverlay(resources, tier: string, namespace: string, origin: string, shape = alone) {
  assert.deepEqual(violations(resources, namespace, shape), []);
  // Monday adds the edge, the pod perimeter and the pre-deploy migration next
  // to the workload. The shared SQL ConfigMap is generated from `deploy/sql`
  // and only reaches the Job, never the app container, so it is absent from the
  // source-graph pass that cannot walk a sibling kustomization.
  const kinds = ['ConfigMap', 'Deployment', 'Job', 'NetworkPolicy', 'NetworkPolicy', 'Service', ...shape.kinds];
  // Kustomize appends a content hash to the generated name, so a SQL change
  // renames the generated ConfigMap instead of updating it in place. Jobs
  // never roll: the pod template is immutable, so rerunning the migration
  // after a SQL change requires deleting the finished Job first (see the
  // platform request), then re-applying.
  const hasSql = resources.some(({ kind, metadata }) => kind === 'ConfigMap' && /^remote-sql(?:-[a-z0-9]+)?$/u.test(metadata.name));
  assert.deepEqual(resources.map(({ kind }) => kind).sort(),
    (hasSql ? [...kinds, 'ConfigMap'] : kinds).sort());
  assert.deepEqual(resources
    .filter((resource) => resource.kind === 'NetworkPolicy')
    .map((resource) => resource.metadata.name).sort(),
    shape === joint
      ? ['joint-pages-to-postgres', 'pages-egress', 'pages-traefik-ingress', 'remote', 'remote-migration']
      : ['remote', 'remote-migration']);
  // The edge route objects are platform-authored from the platform request:
  // nothing in the render may compete with them.
  assert.ok(!resources.some((resource) =>
    resource.kind === 'IngressRoute' || resource.kind === 'Middleware'),
    'no repo-owned route object may render');
  const { deployment, service, config } = workload(resources);
  const { spec: pod } = deployment.spec.template;
  assert.deepEqual(pod.containers.map(({ name }) => name), shape.containers);
  assert.ok(!pod.hostNetwork);
  const [container] = pod.containers;
  assert.ok(container.ports.every(({ hostPort }) => hostPort === undefined));
  assert.deepEqual(container.ports, shape.ports);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(service.spec.type, 'ClusterIP');
  assert.equal(service.metadata.name, 'remote');
  assert.deepEqual(service.spec.selector, deployment.spec.template.metadata.labels);
  assert.deepEqual(service.spec.ports, [{ name: 'http', port: 8080, targetPort: 'http' }]);
  assert.equal(config.immutable, true);
  assert.deepEqual(container.envFrom[0], { configMapRef: { name: config.metadata.name } });
  assert.equal(container.envFrom.length, 1);
  assert.deepEqual(container.volumeMounts, [
    { name: 'remote-credentials', mountPath: '/run/remote/credentials', readOnly: true },
  ]);
  for (const [probe, path] of [
    ['startupProbe', '/startupz'], ['readinessProbe', '/readyz'], ['livenessProbe', '/livez'],
  ]) {
    assert.deepEqual(container[probe].httpGet, { path, port: shape.probes });
    for (const key of ['periodSeconds', 'timeoutSeconds', 'failureThreshold']) {
      assert.ok(Number.isInteger(container[probe][key]) && container[probe][key] > 0, probe + ' ' + key);
    }
  }
  const env = Object.fromEntries(container.env.map(({ name, value }) => [name, value]));
  // Only the preprod tier has an approved clock bound.
  const merged: Record<string, string | undefined> = { ...config.data, ...env };
  assert.deepEqual(merged.REMOTE_AUTH_ALLOWED_USER_IDS?.split(','), [merged.REMOTE_OWNER_USER_ID],
    'the login allowlist stages the tier owner');
  assert.deepEqual(merged.REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS?.split(','), ['/auth/step-up/done'],
    'the step-up return paths stage the done page');
  assert.equal(merged.REMOTE_OIDC_REDIRECT_URI, origin + '/auth/callback',
    'the redirect stays the tier origin callback the site-login wiring requires');
  assert.equal(merged.REMOTE_UTC_ERROR_BOUND_MS, tier === 'preprod' ? '100' : undefined);
  assert.ok(!('REMOTE_PREVIOUS_SESSION_KEY_REF' in merged),
    'no rotation is staged');
  // The pre-deploy Job keeps the schema-owning credential: only the app pod is
  // forbidden from mounting it.
  const job = resources.find(({ kind }) => kind === 'Job');
  const jobItems = (job?.spec?.template.spec.volumes ?? [])
    .flatMap((volume) => (volume.projected?.sources ?? [])
      .flatMap(({ secret }) => (secret?.items ?? []).map((item) => ({ secret: secret.name, ...item }))));
  assert.ok(jobItems.some(({ secret, key, path }) =>
    secret === 'remote-db-migration' && key === 'REMOTE_DB_MIGRATION_URL' && path === key),
    'the migration Job must keep the REMOTE_DB_MIGRATION_URL projection');
  // Bind the real staged env: no synthetic backend is injected. The deploy
  // stack runs PostgreSQL, so the merged env must stage the postgres switch;
  // a manifest without it fails here (readRemoteConfig requires the switch
  // and has no fallback) instead of passing on synthetic HTTP wiring.
  assert.equal(merged.REMOTE_AUDIT_BACKEND, 'postgres',
    'REMOTE_AUDIT_BACKEND must stage the postgres audit backend');
  // The staged overlay starts nothing: the expiry is issued with each activation.
  assert.throws(() => readRemoteConfig(merged), /REMOTE_V1_EXPIRES_AT/u);
  const activated = { ...merged, ...issuedExpiry() };
  const startup = readRemoteConfig(activated);
  const serviceLink = service.metadata.name.toUpperCase() + '_SERVICE_HOST';
  assert.throws(() => readRemoteConfig({ ...activated, [serviceLink]: '10.3.0.1' }),
    /REMOTE_SERVICE_HOST is unsupported/u, 'one injected service link is enough to refuse startup');
  assert.equal(startup.meshId, 'remote-' + tier);
  assert.equal(startup.publicOrigin, origin);
  assert.equal(startup.oidcRedirectUri, origin + '/auth/callback');
  assert.deepEqual(startup.authAllowedUserIds, [startup.ownerUserId]);
  assert.deepEqual(startup.authAllowedStepUpReturnPaths, ['/auth/step-up/done']);
  assert.equal(startup.utcErrorBoundMs, tier === 'preprod' ? 100 : undefined);
  // Every audit *Path must name a projected item `path`: the manifests
  // project files by key, not by Secret name.
  const credentials = pod.volumes.find(({ name }) => name === 'remote-credentials');
  const projectedPaths = new Set<string>();
  for (const { secret } of credentials?.projected?.sources ?? []) {
    for (const { path } of secret?.items ?? []) projectedPaths.add(path);
  }
  // The postgres backend is asserted above, so its DSN file — named by the
  // env key, not by the Secret name — must be projected.
  assert.ok(projectedPaths.has('REMOTE_AUDIT_DB_URL'),
    'the postgres DSN file must be projected');
  assert.ok(projectedPaths.has(startup.audit.credentialPath.slice(
    startup.audit.credentialPath.lastIndexOf('/') + 1)),
    'audit file must be projected: ' + startup.audit.credentialPath);
}

for (const [tier, origin] of Object.entries(tiers)) {
  const namespace = 'sentropic-apps-remote-' + tier;
  test(tier + ' overlay satisfies the Remote deployment contract', () => {
    checkOverlay(stagedResources(tier, namespace), tier, namespace, origin);
  });

  if (renderDirectory) {
    test(tier + ' Kustomize render satisfies the Remote deployment contract', () => {
      checkOverlay(readRender(join(renderDirectory, tier + '.yaml')), tier, namespace, origin);
    });

    test(tier + ' Kustomize render with a Pages Deployment satisfies the Remote deployment contract', () => {
      checkOverlay(readRender(join(renderDirectory, 'joint-' + tier + '.yaml')), tier, namespace, origin, joint);
    });
  }
}

if (renderDirectory) test('rejects security regressions in each joint Deployment', () => {
  const resources = readRender(join(renderDirectory, 'joint-preprod.yaml'));
  const namespace = 'sentropic-apps-remote-preprod';
  for (const name of ['remote', 'pages']) {
    for (const [violation, change] of [
      ['pod must use isolated namespaces and one container without host ports', (pod) => { pod.hostNetwork = true; }],
      ['application security context must restrict privileges', (pod) => { pod.containers[0].securityContext.privileged = true; }],
    ] as const) {
      const mutated = structuredClone(resources);
      const { deployment } = workload(mutated, name);
      change(deployment.spec.template.spec);
      assert.deepEqual(violations(mutated, namespace, joint), [`${name}: ${violation}`]);
    }
  }
  const pages = resources.find(({ kind, metadata }) => kind === 'Deployment' && metadata.name === 'pages');
  const pod = pages.spec.template.spec;
  pod.automountServiceAccountToken = true;
  pod.containers[0].envFrom.push({ secretRef: { name: 'remote-db-migration' } });
  assert.deepEqual(violations(resources, namespace, joint), [
    'pages: use the default identity without an API token',
    'pages: use only Pages environment Secrets and no volumes',
  ]);
});

const sharedDeploymentNegatives = new Set([
  'replicas must equal 1', 'the application pod must disable service links',
  'image must use the staged digest placeholder', 'termination grace must be between 1 and 30 seconds',
  'resource budget must match the platform request',
]);

for (const { change, violation } of negativeFixtures) {
  test('rejects manifest fixture - ' + violation, () => {
    const namespace = 'sentropic-apps-remote-preprod';
    const resources = renderDirectory
      ? readRender(join(renderDirectory, 'preprod.yaml'))
      : stagedResources('preprod', namespace);
    change(workload(resources));
    checkNegative(resources, namespace, alone);
  });

  if (renderDirectory) test('rejects manifest fixture with a Pages Deployment - ' + violation, () => {
    const namespace = 'sentropic-apps-remote-preprod';
    const resources = readRender(join(renderDirectory, 'joint-preprod.yaml'));
    if (sharedDeploymentNegatives.has(violation)) {
      const pages = structuredClone(resources);
      change(workload(pages, 'pages'));
      assert.deepEqual(violations(pages, namespace, joint), [violation]);
    }
    change(workload(resources));
    checkNegative(resources, namespace, joint);
  });

  function checkNegative(resources, namespace: string, shape: typeof alone) {
    const { deployment } = workload(resources);
    const expected = deployment.spec.template.spec.initContainers?.length
      ? ['remote: pod must use isolated namespaces and one container without host ports', violation]
      : [violation];
    assert.deepEqual(violations(resources, namespace, shape), expected);
  }
}

// The audit backend switch has no synthetic fallback: a manifest that drops
// it (or stages the http switch) must fail the contract, not boot the test on
// synthetic HTTP wiring.
for (const backend of ['http', undefined]) {
  test('rejects a manifest without the postgres audit backend' +
    (backend === undefined ? '' : ' (staging ' + backend + ')'), () => {
    const namespace = 'sentropic-apps-remote-preprod';
    const resources = renderDirectory
      ? readRender(join(renderDirectory, 'preprod.yaml'))
      : stagedResources('preprod', namespace);
    const env = workload(resources).deployment.spec.template.spec.containers[0].env;
    const index = env.findIndex(({ name }) => name === 'REMOTE_AUDIT_BACKEND');
    if (backend === undefined) env.splice(index, 1);
    else env[index].value = backend;
    assert.throws(() => checkOverlay(resources, 'preprod', namespace, tiers.preprod),
      /REMOTE_AUDIT_BACKEND/u);
  });
}

test('the platform request stages the server-lot configuration and the clock qualification', () => {
  const requestDir = new URL('../deploy/requests/', import.meta.url);
  const names = readdirSync(requestDir);
  assert.equal(names.length, 1, 'exactly one platform request is staged');
  const request = readFileSync(new URL(names[0], requestDir), 'utf8');
  for (const key of ['REMOTE_AUTH_ALLOWED_USER_IDS', 'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS',
    'REMOTE_OIDC_REDIRECT_URI', 'REMOTE_OIDC_CLIENT_SECRET_REF', 'REMOTE_SESSION_KEY_REF',
    'REMOTE_PREVIOUS_SESSION_KEY_REF', 'REMOTE_UTC_ERROR_BOUND_MS', 'REMOTE_V1_EXPIRES_AT']) {
    assert.ok(request.includes('`' + key + '`'), 'the request must stage ' + key);
  }
  for (const marker of ['100 ms', 'synchronization source', 'fails closed', 'receipt must confirm',
    '1..250', 'never values']) {
    assert.ok(request.includes(marker), 'the request must carry the open bound item: ' + marker);
  }
});
