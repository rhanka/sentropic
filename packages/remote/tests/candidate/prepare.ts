// Turns the RENDERED preprod activation into what a kubelet hands the candidate
// image: the environment, the security context as `docker run` flags, and one
// file per projected credential. Nothing is restated here, so a manifest the
// image cannot run under fails the image and browser gates. That includes the values
// issued at activation: they are read from the ConfigMap the Deployment names.
import { strict as assert } from 'node:assert';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';

const run = process.env.REMOTE_JOB_RUN_DIR;
if (!run) throw new Error('prepare: REMOTE_JOB_RUN_DIR is required');

const documents = parseAllDocuments(readFileSync(join(run, 'renders', 'preprod.yaml'), 'utf8')).map((document) => document.toJS());
const named = (kind: string, name: string) => {
  const found = documents.find((document) => document.kind === kind && document.metadata.name === name);
  assert.ok(found, `prepare: the render carries ${kind} ${name}`);
  return found;
};
const pod = named('Deployment', 'remote').spec.template.spec;
const [container] = pod.containers;

const env: Record<string, string> = {
  KUBERNETES_SERVICE_HOST: '10.0.0.1',
  KUBERNETES_SERVICE_PORT: '443',
};
for (const { configMapRef } of container.envFrom) Object.assign(env, named('ConfigMap', configMapRef.name).data);
for (const { name, value } of container.env) env[name] = value;
if (pod.enableServiceLinks !== false) {
  for (const { metadata, spec } of documents.filter(({ kind }) => kind === 'Service')) {
    const prefix = metadata.name.toUpperCase().replaceAll('-', '_');
    Object.assign(env, { [prefix + '_SERVICE_HOST']: '10.0.0.2', [prefix + '_PORT']: `tcp://10.0.0.2:${spec.ports[0].port}` });
  }
}
for (const issued of ['REMOTE_UTC_ERROR_BOUND_MS', 'REMOTE_V1_EXPIRES_AT']) assert.ok(env[issued], `prepare: the activation issues ${issued}`);

const podContext = pod.securityContext;
const context = container.securityContext;
assert.equal(context.readOnlyRootFilesystem, true);
assert.equal(context.allowPrivilegeEscalation, false);
const { cpu, memory } = container.resources.limits;
assert.match(cpu, /^\d+m$/u);
assert.match(memory, /^\d+Mi$/u);
const flags = [
  `--user=${podContext.runAsUser}:${podContext.runAsGroup}`,
  `--group-add=${podContext.fsGroup}`,
  '--read-only',
  ...context.capabilities.drop.map((capability: string) => `--cap-drop=${capability}`),
  '--security-opt=no-new-privileges',
  `--cpus=${Number.parseInt(cpu, 10) / 1000}`,
  `--memory=${Number.parseInt(memory, 10)}m`,
  `--memory-swap=${Number.parseInt(memory, 10)}m`,
];

// The interop gate pins the key the published h2a client created for itself.
const issuedKeyFile = process.env.REMOTE_GATE_NODE_PUBLIC_KEY_FILE;
const workstation = generateKeyPairSync('ed25519');
const pinnedKey = issuedKeyFile ? createPublicKey(readFileSync(issuedKeyFile, 'utf8')) : workstation.publicKey;
const clientSecret = randomBytes(24).toString('hex');
const databaseFile = (name: string) => readFileSync(join(run, name), 'utf8');
const values: Record<string, string> = {
  REMOTE_OIDC_CLIENT_SECRET: clientSecret,
  REMOTE_SESSION_KEY: randomBytes(32).toString('base64'),
  REMOTE_REFRESH_NONCE_KEY: randomBytes(32).toString('base64'),
  REMOTE_DB_URL: databaseFile('REMOTE_DB_URL'),
  REMOTE_AUDIT_APPEND_URL: 'https://audit.invalid/append',
  REMOTE_AUDIT_APPEND_CREDENTIAL: randomBytes(24).toString('hex'),
  REMOTE_AUDIT_DB_URL: databaseFile('REMOTE_AUDIT_DB_URL'),
  REMOTE_PINNED_NODE_PUBLIC_KEY: pinnedKey.export({ type: 'spki', format: 'pem' }).toString(),
};
const { projected } = pod.volumes.find(({ name }: { name: string }) => name === 'remote-credentials');
assert.equal(projected.defaultMode, 0o440);
for (const directory of ['credentials', 'gate']) mkdirSync(join(run, directory), { recursive: true });
for (const { secret } of projected.sources) {
  for (const { key, path } of secret.items) {
    assert.ok(values[key], `prepare: no value for the projected credential ${secret.name}/${key}`);
    writeFileSync(join(run, 'credentials', path), values[key]);
  }
}

writeFileSync(join(run, 'pod.flags'), flags.join('\n') + '\n');
writeFileSync(join(run, 'pod.env'), Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(''));
// The gate's own counterparties: the identity provider and the workstation.
writeFileSync(join(run, 'gate', 'workstation.pem'), workstation.privateKey.export({ type: 'pkcs8', format: 'pem' }));
writeFileSync(join(run, 'gate', 'tier.json'), JSON.stringify({
  origin: env.REMOTE_PUBLIC_ORIGIN,
  issuer: env.REMOTE_OIDC_ISSUER,
  redirectUri: env.REMOTE_OIDC_REDIRECT_URI,
  clientId: env.REMOTE_OIDC_CLIENT_ID,
  clientSecret,
  meshId: env.REMOTE_MESH_ID,
  tenantId: env.REMOTE_TENANT_ID,
  ownerUserId: env.REMOTE_OWNER_USER_ID,
  nodeId: env.REMOTE_PINNED_NODE_ID,
}));
console.log('prepare: pod environment, security context and credentials written from the preprod render');
