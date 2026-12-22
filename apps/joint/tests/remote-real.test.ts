// The real Remote (published image, in /app) and the real Pages (in /srv/pages) in one process.
// No PostgreSQL here for Remote: its database, its lock and its terminals are proven on the image (JI-4).
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { freePort, watchAnswers } from './fixtures/host.ts';
import { pagesSecrets, pagesSettings, startDatabase } from './fixtures/pages.ts';
import { startProgram } from './fixtures/program.ts';

const credentials: Record<string, string> = {
  REMOTE_OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'), REMOTE_SESSION_KEY: randomBytes(32).toString('base64'),
  REMOTE_REFRESH_NONCE_KEY: randomBytes(32).toString('base64'),
  REMOTE_DB_URL: 'postgres://remote_app:remote-db-secret@127.0.0.1:1/remote',
  REMOTE_AUDIT_DB_URL: 'postgres://remote_audit:remote-db-secret@127.0.0.1:1/remote',
  REMOTE_PINNED_NODE_PUBLIC_KEY: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
};
for (const [name, value] of Object.entries(credentials)) writeFileSync(`/run/remote/credentials/${name}`, value);

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const remoteSettings = (expiresAt: string, publicPort: number, healthPort: number): Record<string, string> => ({
  REMOTE_CLUSTER_PROFILE: 'qualification', REMOTE_PUBLIC_ORIGIN: 'https://preprod.remote.sent-tech.ca',
  REMOTE_MESH_ID: 'remote-preprod', REMOTE_TENANT_ID: 'sentropic', REMOTE_OWNER_USER_ID: 'owner',
  REMOTE_PINNED_NODE_ID: 'pinned-node', REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'remote-pinned-node', REMOTE_V1_EXPIRES_AT: expiresAt,
  REMOTE_OIDC_ISSUER: 'https://identity.example.org/remote', REMOTE_OIDC_CLIENT_ID: 'remote-preprod',
  REMOTE_OIDC_REDIRECT_URI: 'https://preprod.remote.sent-tech.ca/auth/callback', REMOTE_OIDC_CLIENT_SECRET_REF: 'remote-oidc',
  REMOTE_SESSION_KEY_REF: 'remote-session', REMOTE_REFRESH_NONCE_KEY_REF: 'remote-refresh', REMOTE_DB_URL_REF: 'remote-db-app',
  REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_AUDIT_DB_URL_REF: 'remote-audit', REMOTE_UTC_ERROR_BOUND_MS: '100',
  REMOTE_PUBLIC_PORT: String(publicPort), REMOTE_HEALTH_PORT: String(healthPort),
});
const assertNoSecret = (text: string) => {
  assert.doesNotMatch(text, pagesSecrets);
  assert.doesNotMatch(text, /remote-db-secret/u);
  for (const value of Object.values(credentials)) assert.ok(!text.includes(value), 'a Remote credential was written');
};

test('an expired Remote refuses, and the real Pages serves', { timeout: 60_000 }, async (t) => {
  const database = await startDatabase(t);
  const program = await startProgram(t, {
    ...pagesSettings(database.url), ...remoteSettings(inDays(-1), await freePort(), await freePort()),
    JOINT_PAGES_PORT: String(await freePort()), JOINT_FUNCTIONS: 'pages,remote',
  });
  await program.reach('remote', 'refused');
  await program.reach('pages', 'serving');
  assert.deepEqual([(await program.health('/startupz')).status, (await program.health('/readyz')).status], [200, 200]);
  assert.match(program.output(), /REMOTE_V1_EXPIRES_AT/u);
  assert.equal(await program.stop(), 0);
  assertNoSecret(program.output());
});

test('both real functions run in one process, and Remote is not disturbed when Pages loses its database', { timeout: 60_000 }, async (t) => {
  const database = await startDatabase(t);
  const [publicPort, healthPort] = [await freePort(), await freePort()];
  const program = await startProgram(t, {
    ...pagesSettings(database.url), ...remoteSettings(inDays(10), publicPort, healthPort),
    JOINT_PAGES_PORT: String(await freePort()), JOINT_FUNCTIONS: 'pages,remote',
  });
  await program.reach('pages', 'serving');
  await program.reach('remote', 'unavailable');
  assert.equal((await program.functions()).remote!.ready, true, 'Remote keeps its emergency pages reachable without PostgreSQL');
  const remote = (path: string) => fetch(`http://127.0.0.1:${publicPort}${path}`, { redirect: 'manual' });
  assert.equal((await remote('/')).status, 302, 'a visitor is sent to the login page');

  const stopWatching = watchAnswers(() => fetch(`http://127.0.0.1:${healthPort}/livez`));
  await database.down();
  await program.reach('pages', 'unavailable');
  await delay(1_000);
  await database.up();
  await program.reach('pages', 'serving');
  const { answers, slowestMs } = await stopWatching();
  t.diagnostic(`${answers} answers from Remote, slowest ${Math.round(slowestMs)} ms`);
  const functions = await program.functions();
  // Pages may restart once here: see pages-alone.test.ts.
  assert.equal(functions.remote!.restarts, 0);
  assertNoSecret(program.output() + JSON.stringify(functions));
  assert.equal(await program.stop(), 0);
});
