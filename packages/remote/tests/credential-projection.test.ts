import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createClockProbe } from '../src/server/clock-probe.ts';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse, parseAllDocuments } from 'yaml';
import { credentialDirectory } from '../src/config/startup.ts';
import { createMondayRemoteRuntime, readMondayServerConfig } from '../src/main.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { appConfig, applyClockPatches, issuedExpiry, overlayConfig, podEnvironment } from './fixtures/manifests/overlay.ts';

// The pod sees exactly the files the manifests project, named by the projected
// item `path`. The `*_REF` value is the Secret name and never a file name, so
// every lookup below runs against the projected file set and nothing else: a
// lookup by reference value fails with ENOENT here as it does in the cluster.
const k8s = new URL('../deploy/k8s/', import.meta.url);
const renderDirectory = process.env.REMOTE_RENDERED_MANIFESTS;
const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
// Small self-signed X.509 fixture for the loopback mTLS exchange. No
// private key in source control or dependency on an openssl executable.
function loopbackIdentity() {
  const pair = generateKeyPairSync('ed25519');
  function der(tag: number, ...parts: Buffer[]) {
    const data = Buffer.concat(parts);
    assert.ok(data.length < 256);
    const length = data.length < 128 ? [data.length] : [0x81, data.length];
    return Buffer.concat([Buffer.from([tag, ...length]), data]);
  }
  const algorithm = Buffer.from('300506032b6570', 'hex');
  const name = der(48, der(49, der(48, Buffer.from('0603550403', 'hex'), der(12, Buffer.from('localhost')))));
  const validity = der(48, der(23, Buffer.from('200101000000Z')), der(23, Buffer.from('490101000000Z')));
  const version = der(0xa0, Buffer.from([2, 1, 2]));
  // A fixed IP SAN keeps client and listener on the same loopback family
  // across the Alpine and Debian Node images.
  const ca = Buffer.from('300f0603551d130101ff040530030101ff', 'hex');
  const ip = Buffer.from('300f0603551d110408300687047f000001', 'hex');
  const body = der(48, version, Buffer.from([2, 1, 1]), algorithm, name, validity, name,
    pair.publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(48, ca, ip)));
  const cert = der(48, body, algorithm, der(3, Buffer.from([0]), sign(null, body, pair.privateKey)));
  return {
    cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64') + '\n-----END CERTIFICATE-----\n',
    key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
const identity = loopbackIdentity();
const contents: Record<string, string> = {
  'ca.crt': identity.cert,
  'tls.crt': identity.cert,
  'tls.key': identity.key,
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
  if (!renderDirectory) applyClockPatches(tier, documents);
  const pod = documents.find(({ kind }) => kind === 'Deployment').spec.template.spec;
  const config = appConfig(documents);
  const items: Item[] = pod.volumes.find(({ name }) => name === 'remote-credentials')
    .projected.sources.flatMap(({ secret }) => secret.items);
  const env: Record<string, string> = {
    ...config.data,
    ...podEnvironment(pod.containers[0], tier),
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
    readCredential, clock, useLiveAuth: true, host: '127.0.0.1', log: () => {},
  });
  await runtime.stop();
  return [...new Set(read)].sort();
}

const commonFiles = ['REMOTE_AUDIT_DB_URL', 'REMOTE_DB_URL', 'REMOTE_OIDC_CLIENT_SECRET',
  'REMOTE_PINNED_NODE_PUBLIC_KEY', 'REMOTE_SESSION_KEY'];

for (const tier of ['preprod', 'prod']) {
  const bootFiles = tier === 'preprod' ? commonFiles :
    [...commonFiles, 'REMOTE_CLOCK_CA', 'REMOTE_CLOCK_CERT', 'REMOTE_CLOCK_KEY'].sort();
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

test('should authenticate both ends of the probe and bind the challenge to the broker host', async t => {
  const server = createServer({ ...identity, ca: identity.cert, requestCert: true, rejectUnauthorized: true },
    async (request, response) => {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/qualification');
      let body = '';
      for await (const chunk of request) body += chunk;
      response.end(body);
    });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'https://127.0.0.1:' + address.port + '/v1/qualification';
  const policy = { nodeName: 'node', inventory: 'inventory', revision: 'revision' };
  const { readCredential } = projectedReader(staged('prod').items);
  const probe = createClockProbe({ ...policy, url }, 'boot', readCredential);
  assert.deepEqual(await probe('nonce', AbortSignal.timeout(2_000)), { ...policy, bootId: 'boot', nonce: 'nonce' });
  const untrusted = createClockProbe({ ...policy, url }, 'boot', path =>
    path.endsWith('_CA') ? loopbackIdentity().cert : readCredential(path));
  await assert.rejects(untrusted('nonce', AbortSignal.timeout(2_000)), /self.signed|certificate/i);
});
