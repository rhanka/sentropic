import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse, parseAllDocuments } from 'yaml';

/** The five overlays of the Pages copy Job, as Kustomize renders them. */
const renderDir = process.env.REMOTE_RENDERED_MANIFESTS;
const skip = renderDir ? false : 'needs the renders (Makefile target test-remote-manifests)';
const k8s = new URL('../deploy/k8s/', import.meta.url);
const source = (path: string) => readFileSync(new URL(path, k8s), 'utf8');

const home = (tier: string) => `remote-postgres.sentropic-apps-remote-${tier}.svc/remote`;
const reader = { name: 'pages-copy-source', key: 'SOURCE_DATABASE_URL' };
const owner = { name: 'pages-db', key: 'DATABASE_URL' };
const back = { name: 'pages-copy-return', key: 'TARGET_DATABASE_URL' };
const overlays = [
  ['preprod', 'forward', 'yes', 'postgres.sentropic-preprod.svc/pages_rehearsal', home('preprod'), reader, owner],
  ['preprod', 'return', 'yes', home('preprod'), 'postgres.sentropic-preprod.svc/pages_return', owner, back],
  ['prod', 'test', 'no', 'postgres.sentropic.svc/pages', home('prod'), reader, owner],
  ['prod', 'forward', 'yes', 'postgres.sentropic.svc/pages', home('prod'), reader, owner],
  ['prod', 'return', 'yes', home('prod'), 'postgres.sentropic.svc/pages_return', owner, back],
] as const;

for (const [tier, direction, keep, from, to, fromSecret, toSecret] of overlays) {
  const oldLogin = tier === 'prod' ? 'pages_app' : 'pages_rehearsal';
  const [fromLogin, toLogin] = direction === 'return' ? ['pages_migration', oldLogin] : ['pages_copy_reader', 'pages_migration'];
  test(`${tier}/${direction} copies ${from} to ${to}`, { skip }, () => {
    const docs = parseAllDocuments(readFileSync(join(renderDir!, 'copy', tier, direction + '.yaml'), 'utf8'))
      .map((document) => { assert.deepEqual(document.errors, []); return document.toJS(); });
    assert.deepEqual(docs.map(({ kind }) => kind).sort(), ['ConfigMap', 'Job', 'NetworkPolicy']);
    for (const { metadata } of docs) assert.equal(metadata.namespace, `sentropic-apps-remote-${tier}`);
    const [script, job, policy] = ['ConfigMap', 'Job', 'NetworkPolicy'].map((kind) => docs.find((doc) => doc.kind === kind));

    assert.equal(job.metadata.name, 'pages-data-copy');
    assert.equal(job.spec.backoffLimit, 0, 'a failure is read before anything runs again');
    assert.equal(job.spec.activeDeadlineSeconds, 900);
    assert.equal(job.spec.ttlSecondsAfterFinished, 1800);
    const { metadata, spec: pod } = job.spec.template;
    assert.equal(metadata.labels['app.kubernetes.io/name'], 'pages-data-copy');
    assert.equal(pod.serviceAccountName, 'pages-data-copy');
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.restartPolicy, 'Never');
    assert.equal(pod.terminationGracePeriodSeconds, 60);
    assert.equal(pod.securityContext.runAsNonRoot, true);
    assert.equal(pod.securityContext.runAsUser, 65534);
    assert.equal(pod.enableServiceLinks, false);
    assert.deepEqual(pod.securityContext.seccompProfile, { type: 'RuntimeDefault' });

    assert.equal(pod.containers.length, 1);
    const [container] = pod.containers;
    const server = parse(source('db/base/statefulset.yaml')).spec.template.spec.containers[0];
    assert.equal(container.image, server.image, 'the tools come from the image of the target server');
    assert.deepEqual(container.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    assert.deepEqual([container.command, container.args], [['sh', '/copy/copy.sh'], ['copy', 'compare']]);
    assert.deepEqual(container.resources, { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } });
    assert.deepEqual(Object.fromEntries(container.env.map(({ name, value, valueFrom }: Record<string, any>) => [name, value ?? valueFrom.secretKeyRef])), {
      WORK: '/work', EXPECTED_SOURCE: from, EXPECTED_TARGET: to, COPY_KEEP: keep,
      EXPECTED_SOURCE_LOGIN: fromLogin, EXPECTED_TARGET_LOGIN: toLogin,
      SOURCE_DATABASE_URL: fromSecret, TARGET_DATABASE_URL: toSecret,
    });
    assert.deepEqual(pod.volumes.map(({ name }: { name: string }) => name), ['script', 'work']);
    assert.deepEqual(pod.volumes[1].emptyDir, { sizeLimit: '2Gi' });
    assert.equal(pod.volumes[0].configMap.name, script.metadata.name);
    assert.match(script.metadata.name, /^pages-data-copy-[a-z0-9]+$/u);
    assert.deepEqual(script.data, { 'copy.sh': source('copy/base/copy.sh') });
    assert.equal(script.immutable, true);

    assert.deepEqual(policy.spec.podSelector.matchLabels, { 'app.kubernetes.io/name': 'pages-data-copy' });
    assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress']);
    assert.equal(policy.spec.ingress, undefined, 'nothing may reach the copy pod');
    const [names, near, old, ...others] = policy.spec.egress;
    assert.deepEqual(others, []);
    assert.deepEqual(names, { to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
      podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
      ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] });
    const ports = [{ protocol: 'TCP', port: 5432 }];
    const serverLabels = parse(source('db/base/statefulset.yaml')).spec.template.metadata.labels;
    const { matchLabels } = near.to[0].podSelector;
    assert.deepEqual(near, { to: [{ podSelector: { matchLabels } }], ports });
    assert.equal(matchLabels['app.kubernetes.io/name'], 'remote-postgres');
    for (const [label, value] of Object.entries(matchLabels)) assert.equal(serverLabels[label], value, label);
    assert.deepEqual(old, { to: [{
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': tier === 'prod' ? 'sentropic' : 'sentropic-preprod' } },
      podSelector: { matchLabels: { 'app.kubernetes.io/name': 'sentropic', 'app.kubernetes.io/component': 'postgres' } },
    }], ports });
  });
}

test('the daily backup and its restore test count the rows of the Pages schemas', () => {
  const list = "in ('remote', 'audit', 'cm_identity', 'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')";
  assert.equal(source('db/base/pgbackup-cronjob.yaml').split(list).length - 1, 1);
  assert.equal(source('db/README.md').split(list).length - 1, 3);
});
