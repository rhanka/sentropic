import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse, parseAllDocuments } from 'yaml';
import { credentialDirectory } from '../src/config/startup.ts';
import { createMondayRemoteRuntime, readMondayServerConfig } from '../src/main.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { appConfig, issuedExpiry, overlayConfig } from './fixtures/manifests/overlay.ts';

// The pod sees exactly the files the manifests project, named by the projected
// item `path`. The `*_REF` value is the Secret name and never a file name, so
// every lookup below runs against the projected file set and nothing else: a
// lookup by reference value fails with ENOENT here as it does in the cluster.
const k8s = new URL('../deploy/k8s/', import.meta.url);
const renderDirectory = process.env.REMOTE_RENDERED_MANIFESTS;
const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const contents: Record<string, string> = {
  REMOTE_OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
  REMOTE_SESSION_KEY: randomBytes(32).toString('base64'),
  REMOTE_PREVIOUS_SESSION_KEY: randomBytes(32).toString('base64'),
  REMOTE_REFRESH_NONCE_KEY: randomBytes(32).toString('base64'),
  REMOTE_DB_URL: 'postgres://remote_app@127.0.0.1:1/remote',
  REMOTE_AUDIT_APPEND_URL: 'https://audit.invalid/append',
  REMOTE_AUDIT_APPEND_CREDENTIAL: randomBytes(24).toString('hex'),
  REMOTE_AUDIT_DB_URL: 'postgres://remote_audit_writer@127.0.0.1:1/remote',
  REMOTE_PINNED_NODE_PUBLIC_KEY: publicKey,
};

type Item = { key: string; path: string };

function staged(tier: string) {
  const documents = renderDirectory
    ? parseAllDocuments(readFileSync(join(renderDirectory, tier + '.yaml'), 'utf8')).map((document) => document.toJS())
    : [parse(readFileSync(new URL('base/deployment.yaml', k8s), 'utf8')), overlayConfig(tier)];
  const pod = documents.find(({ kind }) => kind === 'Deployment').spec.template.spec;
  const config = appConfig(documents);
  const items: Item[] = pod.volumes.find(({ name }: { name: string }) => name === 'remote-credentials')
    .projected.sources.flatMap(({ secret }: { secret: { items: Item[] } }) => secret.items);
  const env: Record<string, string> = {
    ...config.data,
    ...Object.fromEntries(pod.containers[0].env.map(({ name, value }: { name: string; value: string }) => [name, value])),
    // The two values the overlays leave to the platform receipt.
    ...issuedExpiry(),
    REMOTE_UTC_ERROR_BOUND_MS: '100',
  };
  return { env, items };
}

function projectedReader(items: Item[]) {
  const files = new Map(items.map(({ key, path }) => [credentialDirectory + '/' + path, contents[key]]));
  const read: string[] = [];
  return {
    read,
    readCredential(path: string): string {
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error('ENOENT: ' + path), { code: 'ENOENT' });
      read.push(path.slice(credentialDirectory.length + 1));
      return value;
    },
  };
}

async function compose(env: Record<string, string>, items: Item[]): Promise<string[]> {
  const { read, readCredential } = projectedReader(items);
  const clock = new Clock();
  clock.advance(Date.parse(env.REMOTE_V1_EXPIRES_AT) - 86_400_000);
  const config = readMondayServerConfig(env, { readCredential, now: () => clock.now() });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential, useLiveAuth: true, log: () => {},
  });
  await runtime.stop();
  return [...new Set(read)].sort();
}

const bootFiles = ['REMOTE_AUDIT_DB_URL', 'REMOTE_DB_URL', 'REMOTE_OIDC_CLIENT_SECRET',
  'REMOTE_PINNED_NODE_PUBLIC_KEY', 'REMOTE_REFRESH_NONCE_KEY', 'REMOTE_SESSION_KEY'];

for (const tier of ['preprod', 'prod']) {
  test(tier + ' should compose the live runtime from the projected credential files alone', async () => {
    const { env, items } = staged(tier);
    assert.deepEqual(await compose(env, items), bootFiles);
  });

  test(tier + ' should read the previous session key from its canonical projected file during a rotation', async () => {
    const { env, items } = staged(tier);
    const rotation = { ...env, REMOTE_PREVIOUS_SESSION_KEY_REF: 'remote-session-previous' };
    const previous = { key: 'REMOTE_PREVIOUS_SESSION_KEY', path: 'REMOTE_PREVIOUS_SESSION_KEY' };
    assert.deepEqual(await compose(rotation, [...items, previous]),
      [...bootFiles, previous.path].sort());
    await assert.rejects(compose(rotation, items), /REMOTE_PREVIOUS_SESSION_KEY/u,
      'a staged rotation without its projected file refuses to start');
  });

  test(tier + ' should refuse a credential volume whose files carry the Secret names', async () => {
    const { env, items } = staged(tier);
    const aliased = items.map(({ key }) => ({ key, path: env[key + '_REF'] }));
    await assert.rejects(compose(env, aliased), /REMOTE_PINNED_NODE_PUBLIC_KEY/u);
  });
}
