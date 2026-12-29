// What a deployment gives to the site, made for this trial alone: its settings, its credentials, the job of its database and
// the counterpart of its identity provider. Runs in remote-trial-lab. The keys and passwords are drawn here and die with the run folder.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const run = '/run-dir';
const { TRIAL_HOST: host, TRIAL_ISSUER: issuerHost } = process.env;
const [origin, issuer] = [`https://${host}`, `https://${issuerHost}`];
const [meshId, tenantId, owner, clientId] = ['remote-trial', 'sentropic', 'gate-owner', 'remote'];
const password = randomBytes(24).toString('hex');
const clientSecret = randomBytes(24).toString('hex');
const urlFor = (role) => `postgres://${role}:${password}@127.0.0.1:5432/remote`;

// The script of the migration job, as deployed: the one block of its `args`, without the doubled sign that Kubernetes asks for.
const lines = readFileSync(join(run, 'migration-job.yaml'), 'utf8').split('\n');
const starts = lines.flatMap((line, index) => /^\s*- \|$/u.test(line) && /^\s*args:$/u.test(lines[index - 1]) ? [index + 1] : []);
if (starts.length !== 1) throw new Error('the migration job has not one script');
const indent = /^ */u.exec(lines[starts[0]])[0].length;
const script = [];
for (const line of lines.slice(starts[0])) {
  if (line.trim() && !line.startsWith(' '.repeat(indent))) break;
  script.push(line.slice(indent));
}
const job = join(run, 'job');
mkdirSync(job, { recursive: true });
writeFileSync(join(job, 'job.sh'), script.join('\n').replaceAll('$$', '$'));
for (const [name, role] of [['REMOTE_DB_MIGRATION_URL', 'remote_migration'], ['REMOTE_DB_URL', 'remote_app'], ['REMOTE_AUDIT_DB_URL', 'remote_audit_writer']]) writeFileSync(join(job, name), urlFor(role));
execFileSync('tar', ['-cf', join(run, 'job.tar'), '-C', job, '.']);
rmSync(job, { recursive: true });

// The roles of the platform, with the grants of its request (tests/fixtures/migration-job-runner.ts).
writeFileSync(join(run, 'roles.sql'), `create database remote;
create role remote_owner nologin;
create role audit_owner nologin;
${['remote_migration', 'remote_app', 'remote_audit_writer'].map((role) => `create role ${role} login password '${password}';`).join('\n')}
grant remote_owner to remote_migration;
grant audit_owner to remote_migration;
grant create on database remote to remote_migration;
`);

// One module of the instance host, with the rules of production. The workstation of its settings is nobody's: the sandbox
// comes in by its approval on the page alone, as the owner's workstation did.
const bindings = { oidc: 'remote-oidc', session: 'remote-session', refresh: 'remote-refresh', database: 'remote-db-app', audit: 'remote-audit', node: 'remote-pinned-node' };
const values = {
  oidc: ['REMOTE_OIDC_CLIENT_SECRET', clientSecret],
  session: ['REMOTE_SESSION_KEY', randomBytes(32).toString('base64')],
  refresh: ['REMOTE_REFRESH_NONCE_KEY', randomBytes(32).toString('base64')],
  database: ['REMOTE_DB_URL', urlFor('remote_app')],
  audit: ['REMOTE_AUDIT_DB_URL', urlFor('remote_audit_writer')],
  node: ['REMOTE_PINNED_NODE_PUBLIC_KEY', generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })],
};
const instance = join(run, 'instance');
for (const [key, [name, value]] of Object.entries(values)) {
  const folder = join(instance, 'secrets', bindings[key]);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), value);
}
const end = new Date(Date.now() + 7 * 86_400_000).toISOString().replace(/\.\d+Z$/u, 'Z');
writeFileSync(join(instance, 'config.json'), JSON.stringify({
  version: 1, instance: 'production', replicas: 1, host: { health: 9090, cpuMilli: 1000, memoryMi: 384 },
  modules: [{
    id: 'control', use: 'remote', mode: 'local', port: 8080, hosts: [host], mount: '/', limits: { cpuMilli: 1000, memoryMi: 384, oldMi: 192 },
    options: {
      REMOTE_CLUSTER_PROFILE: 'production', REMOTE_MESH_ID: meshId, REMOTE_TENANT_ID: tenantId, REMOTE_OWNER_USER_ID: owner, REMOTE_AUTH_ALLOWED_USER_IDS: owner,
      REMOTE_PINNED_NODE_ID: 'nobody-in-the-trial', REMOTE_V1_EXPIRES_AT: end, REMOTE_UTC_ERROR_BOUND_MS: '100', REMOTE_OIDC_ISSUER: issuer, REMOTE_OIDC_CLIENT_ID: clientId,
    },
    bindings,
  }],
  migrations: [{ id: 'control', target: 'remote-migration' }],
}, null, 2));

writeFileSync(join(run, 'gate', 'tier.json'), JSON.stringify({ origin, issuer, redirectUri: `${origin}/auth/callback`, clientId, clientSecret, meshId, tenantId, ownerUserId: owner, nodeId: 'nobody-in-the-trial' }));
// For the sandbox: where the site is and who its owner is. The reference of the approval is not here: it does not exist yet.
writeFileSync(join(run, 'site.json'), JSON.stringify({ clusterId: 'remote-trial', meshId, tenantId, publicOrigin: origin, trunkUrl: `wss://${host}/trunk/v1`, ownerUserId: owner }, null, 2));
console.log('the settings, the credentials and the job of the trial are written');
