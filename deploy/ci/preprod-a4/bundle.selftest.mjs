import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { verifyRenderedSequence } from './topology.selftest.mjs';
const { parseAllDocuments } = createRequire(process.env.A4_YAML_PACKAGE ?? '/workspace/package.json')('yaml');
const load = tier => parseAllDocuments(readFileSync(`/rendered/${tier}.yaml`, 'utf8')).map(doc => doc.toJSON());
const base = load('preprod'), preprod = load('preprod-a4'), prod = load('prod'), prodA4 = load('prod-a4');
const object = (objects, kind, name) => objects.find(object => object.kind === kind && object.metadata.name === name);
for (const [objects, namespace] of [[base, 'sentropic-preprod'], [preprod, 'sentropic-preprod'], [prodA4, 'sentropic']]) {
  for (const resource of objects) assert.equal(resource.metadata.namespace, namespace, `${resource.kind}/${resource.metadata.name}`);
}
for (const name of ['api', 'auth-idp', 'artifact-content', 'ui']) {
  const tag = name === 'ui'
    ? 'sentropic-ui@sha256:bf1aa5096ad41750a3dec307c37d0929a418f76c168588d3b8dc8287ab34d3e0'
    : 'sentropic-api@sha256:8a0039e8198e98b1433003266ae389c6f0cf2360b05d1ac77c97f01144675c61';
  for (const objects of [base, preprod]) assert.equal(object(objects, 'Deployment', name).spec.template.spec.containers[0].image, `ghcr.io/rhanka/${tag}`);
  console.log(`PASS: deploy-preprod (preprod-a4) would deploy ${name} on ${tag}`);
}
assert(!object(base, 'ConfigMap', 'sentropic-a4-runtime'));
assert.equal(object(base, 'ConfigMap', 'api').data.CM_IDENTITY_CUTOVER_CHECKPOINT_FILE, undefined);
for (const [name, image] of Object.entries({
  api: 'sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
  'auth-idp': 'sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
  ui: 'sentropic-ui@sha256:18ad65c8b93c425b82647659dcf6d134c42a8e8112aa68fbbe0f115de87a749d',
  'artifact-content': 'sentropic-api@sha256:405a2759af42d54e1bf24d60032bb3ca9ff5d5375def353d9fbb5fd5da0de1ce',
})) {
  assert.equal(object(prod, 'Deployment', name).spec.template.spec.containers[0].image,
    `ghcr.io/rhanka/${image}`);
}
// T3 cutover IaC: prod carries the candidate pins; prod-a4 inherits them from ../prod.
for (const name of ['api', 'auth-idp', 'artifact-content', 'ui']) {
  assert.equal(object(prodA4, 'Deployment', name).spec.template.spec.containers[0].image,
    object(prod, 'Deployment', name).spec.template.spec.containers[0].image);
}
function checkA4(objects, tier) {
  const api = object(objects, 'Deployment', 'api').spec.template.spec;
  const config = object(objects, 'ConfigMap', 'api').data;
  const container = api.containers.find(container => container.name === 'api');
  assert.equal(config.CM_IDENTITY_CUTOVER_CHECKPOINT_FILE, '/run/cm-cutover/checkpoint.json');
  assert.equal(config.CM_IDENTITY_EMAIL_CODE_POLICY, 'hmac-sha256');
  assert.equal(config.CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF, 'qk-secret-custody-r2:Q-K=A:2026-11-02');
  assert.equal(config.CM_IDENTITY_EMAIL_CODE_ACTIVE_KEY_REF, undefined);
  assert.deepEqual(container.command, ['node', '/run/cm-runtime/launch.mjs']);
  assert.equal(api.securityContext.runAsUser, 0); assert.equal(api.securityContext.runAsGroup, 0);
  assert.equal(api.securityContext.fsGroup, undefined);
  assert.equal(container.volumeMounts.find(mount => mount.name === 'cm-cutover').readOnly, true);
  assert.equal(api.volumes.find(volume => volume.name === 'cm-cutover').persistentVolumeClaim.claimName, 'sentropic-a4-custody');
  assert.equal(api.volumes.find(volume => volume.name === 'cm-cutover').persistentVolumeClaim.readOnly, true);
  for (const name of ['EMAIL_CODE_HMAC_KEY_ACTIVE', 'EMAIL_CODE_HMAC_KEY_ACTIVE_REF']) {
    assert.deepEqual(container.env.find(env => env.name === name).valueFrom.secretKeyRef, { name: 'email-code-hmac', key: name });
  }
  assert.equal(container.env.find(env => env.name === 'CM_IDENTITY_DELETION_BUDGETS_JSON').valueFrom.secretKeyRef.name, 'sentropic-identity-budgets');
  assert(!container.env.some(env => env.name === 'CM_IDENTITY_EMAIL_CODE_KEYS_JSON'));
  const runtime = object(objects, 'ConfigMap', 'sentropic-a4-runtime');
  const idp = object(objects, 'Deployment', 'auth-idp').spec.template.spec.containers[0];
  assert.deepEqual(idp.command, ['node', '/run/cm-runtime/launch.mjs', '--idp']);
  assert.equal(idp.workingDir, '/workspace');
  assert.equal(idp.env.find(env => env.name === 'JWT_SECRET').valueFrom.secretKeyRef.name, 'auth-idp-session-signing');
  assert.equal(idp.env.find(env => env.name === 'REMOTE_ACTION_ROLE').value, 'auth-idp');
  for (const name of ['EMAIL_CODE_HMAC_KEY_ACTIVE', 'EMAIL_CODE_HMAC_KEY_ACTIVE_REF', 'CM_IDENTITY_DELETION_BUDGETS_JSON']) {
    assert.deepEqual(idp.env.find(env => env.name === name), container.env.find(env => env.name === name));
  }
  for (const name of ['CM_IDENTITY_EMAIL_CODE_POLICY', 'CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF']) {
    assert.equal(object(objects, 'ConfigMap', 'auth-idp').data[name], config[name]);
  }
  assert.equal(object(prod, 'Deployment', 'auth-idp').spec.template.spec.containers[0].command[1], 'apps/auth-idp/dist/index.js');
  assert.match(runtime.data['launch.mjs'], /key\.toString\('base64url'\)/);
  assert.match(runtime.data['stage.mjs'], /'wx', 0o600/);
  assert(!objects.some(object => object.kind === 'Secret' && ['email-code-hmac', 'sentropic-identity-budgets'].includes(object.metadata.name)));
  assert.deepEqual(container.env.find(env => env.name === 'CM_A4_NAMESPACE').valueFrom, { fieldRef: { fieldPath: 'metadata.namespace' } });
  assert.deepEqual(idp.env.find(env => env.name === 'CM_A4_NAMESPACE'), container.env.find(env => env.name === 'CM_A4_NAMESPACE'));
  assert.deepEqual(container.env.find(env => env.name === 'CM_IDENTITY_CUTOVER_IDP_RP_ID').valueFrom,
    { configMapKeyRef: { name: 'auth-idp', key: 'WEBAUTHN_RP_ID' } });
  console.log(`PASS: rendered ${tier} custody, real policy reference, private HMAC composition and budget wiring`);
}
checkA4(preprod, 'preprod-a4'); checkA4(prodA4, 'prod-a4');
for (const name of ['api', 'auth-idp']) {
  const wired = objects => object(objects, 'Deployment', name).spec.template.spec;
  const a4 = objects => wired(objects).volumes?.filter(volume => ['cm-cutover', 'cm-runtime'].includes(volume.name));
  assert.deepEqual(a4(prodA4), a4(preprod), `${name} A4 volumes are tier-independent`);
}
// Preprod IdP shares the parent RP ID with prod: no registration ceremony there (credentials come from the G7 sync).
for (const objects of [base, preprod]) assert.equal(object(objects, 'ConfigMap', 'auth-idp').data.WEBAUTHN_REGISTRATION, 'disabled');
// D-R2 (owner, 2026-12-04): the preprod api closes passkey registration too; prod keeps it open.
assert.equal(object(preprod, 'ConfigMap', 'api').data.WEBAUTHN_REGISTRATION, 'disabled');
assert.equal(object(prod, 'ConfigMap', 'auth-idp').data.WEBAUTHN_REGISTRATION, undefined);
assert.equal(object(prodA4, 'ConfigMap', 'auth-idp').data.WEBAUTHN_REGISTRATION, undefined);
assert.equal(object(prod, 'ConfigMap', 'api').data.CM_IDENTITY_CUTOVER_CHECKPOINT_FILE, undefined);
assert.equal(object(prod, 'Deployment', 'api').spec.template.spec.volumes, undefined);
for (const objects of [prod, prodA4]) {
  assert.equal(object(objects, 'ConfigMap', 'api').data.OAUTH_SERVICE_ISSUER_URL, 'https://auth.sent-tech.ca');
  assert.equal(object(objects, 'ConfigMap', 'api').data.OAUTH_SERVICE_RESOURCE_URI, 'https://sentropic.sent-tech.ca');
}
console.log('PASS: prod unchanged outside prod-a4 except the declared S2S issuer and resource');
// T3 window: the pods the cutover recreates name the platform PriorityClass (queue priority, no
// preemption), which only acts on pods that name it. No other tier and no other workload names it.
const priority = (objects, kind = 'Deployment') => Object.fromEntries(objects.filter(item => item.kind === kind)
  .map(item => [item.metadata.name, (item.spec.jobTemplate?.spec ?? item.spec).template.spec.priorityClassName]));
const named = Object.entries(priority(prodA4)).filter(([, value]) => value !== undefined);
assert.deepEqual(named, ['api', 'auth-idp', 'ui'].map(name => [name, 'sentropic-t3-critical']));
for (const kind of ['StatefulSet', 'CronJob']) assert.deepEqual(Object.values(priority(prodA4, kind)).filter(Boolean), [], kind);
for (const objects of [base, preprod, prod]) assert.deepEqual(Object.values(priority(objects)).filter(Boolean), []);
console.log('PASS: prod-a4 names the T3 priority class on api, auth-idp and ui only');
await verifyRenderedSequence(preprod, 'preprod'); await verifyRenderedSequence(prodA4, 'prod');
