import assert from 'node:assert/strict';
import { generateKeyPairSync, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { queries } from './fixture-pg.mjs';
import { parseConfig } from './config.ts';
import { serve } from './host.ts';
import { serveWorker } from './worker.ts';
import { shellFiles } from '../../packages/pages/shell/svelte/host.ts';

const assets = process.argv[2];
const key = Buffer.alloc(32, 7).toString('base64');
const database = 'postgres://fixture@localhost:1/test';
const fixture = {
  'remote-pinned-node': {
    REMOTE_PINNED_NODE_PUBLIC_KEY: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
  },
  'remote-session': { REMOTE_SESSION_KEY: key },
  'remote-refresh': { REMOTE_REFRESH_NONCE_KEY: key },
  'remote-oidc': { REMOTE_OIDC_CLIENT_SECRET: 'example' },
  'remote-db-app': { REMOTE_DB_URL: database },
  'remote-audit': { REMOTE_AUDIT_DB_URL: database },
  'pages-session': { SESSION_ENCRYPTION_KEY: key, READER_TICKET_HMAC_KEY: key },
  'pages-admin': { ADMIN_EMAILS: 'admin@example.org' },
  'pages-comments': { COMMENTS_CURSOR_KEY: key },
  'pages-db': { DATABASE_URL: database, PAGES_V0_IMPORT_DIGEST: 'a'.repeat(64), PAGES_V0_IMPORT_COMPLETION_ID: '12345678-aaaa-bbbb-cccc-123456789abc' },
  'pages-v1-s3': { PAGES_V1_S3_ENDPOINT: 'https://storage.example.org', PAGES_V1_S3_REGION: 'example-region',
    PAGES_V1_S3_BUCKET: 'example-bucket', PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'example',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'example' },
};

test('locked broker still answers kill and logout through worker failure and saturation', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'integrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [dir, files] of Object.entries(fixture)) {
    await mkdir(join(root, dir));
    for (const [name, value] of Object.entries(files)) await writeFile(join(root, dir, name), value);
  }
  const data = JSON.parse(await readFile('apps/instance/examples/production.json', 'utf8'));
  data.modules[0].options.REMOTE_V1_EXPIRES_AT = new Date(Date.now() + 86400000).toISOString();
  const port = randomInt(20000, 28000); // below the ports that the system gives by itself
  data.host.health = port + 1;
  for (const slot of data.modules) slot.port = port;
  const config = parseConfig(JSON.stringify(data));
  const [broker, reader] = config.modules;
  const socketPath = reader.relay.socketPath = join(root, 'http.sock');
  reader.relay.connections = 1;
  const app = await serve(config, { root, assets });
  t.after(() => app.close());

  function call(slot, path, method = 'GET') {
    return new Promise((resolve, reject) => {
      const host = slot.hosts[0];
      const req = request({ host: '127.0.0.1', port, path, method, agent: false,
        headers: { host, origin: 'https://' + host } }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
  }
  const status = async () => {
    const res = await fetch('http://127.0.0.1:' + (port + 1) + '/readyz');
    return { code: res.status, states: (await res.json()).functions.map(f => f.state) };
  };
  async function states(expected) {
    for (let i = 0; i < 100; ++i) {
      if ((await status()).states.join() === expected.join()) break;
      await wait(40);
    }
    assert.deepEqual(await status(), { code: 200, states: expected });
  }
  async function controls() {
    assert.equal(await call(broker, '/api/v1/kill', 'POST'), 401);
    assert.equal(await call(broker, '/auth/logout', 'POST'), 401);
  }
  await states(['locked', 'unavailable']);
  assert.ok(queries.has('select remote.remote_purge_expired_session_revocations($1)'), 'the broker opened the sign-out store');
  const health = 'http://127.0.0.1:' + config.host.health;
  const statusBody = await (await fetch(health + '/functions')).json();
  assert.deepEqual(statusBody, { version: 1, hash: config.hash, functions: [
    { id: 'control', contract: 1, state: 'locked', ready: true },
    { id: 'site', contract: 1, state: 'unavailable', ready: false },
  ] });
  const diagnostic = await fetch(health + '/healthz/control');
  assert.equal(diagnostic.status, 200);
  assert.equal((await diagnostic.json()).audit, false);
  assert.equal((await fetch(health + '/readyz/control')).status, 503);
  for (const slot of config.modules) assert.equal(await call(slot, '/assets/instance-contract.json'), 200);
  assert.equal(await call(reader, '/'), 503);
  await controls();
  assert.equal(await call(broker, '/assets/app.js'), 200);
  const service = await reader.entry.worker(reader, root, join(assets, reader.use));
  const slow = Promise.withResolvers();
  const release = Promise.withResolvers();
  const worker = await serveWorker({ socketPath, service: {
    ...service,
    async handler(req, res) {
      if (req.url === '/slow') {
        slow.resolve();
        await release.promise;
        return res.end();
      }
      if (req.url === '/refuse') return res.writeHead(503).end();
      return service.handler(req, res);
    },
  } });
  t.after(() => worker.close());
  await states(['locked', 'serving']);
  assert.equal(await call(reader, '/healthz'), 200);
  for (const path of shellFiles.keys()) assert.equal(await call(reader, path), 200, path);
  const ledger = await readFile(join(assets, reader.use, '0001_ledger.sql'), 'utf8');
  assert.ok(queries.has(ledger), 'comments reached the ledger after loading the mesh SQL assets');
  assert.equal(await call(reader, '/refuse'), 503);
  await controls();
  const pending = call(reader, '/slow');
  try {
    await slow.promise;
    assert.equal(await call(reader, '/'), 503);
    await controls();
  } finally { release.resolve(); }
  assert.equal(await pending, 200);
  await worker.close();
  await controls();
});
