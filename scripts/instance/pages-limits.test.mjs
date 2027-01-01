import assert from 'node:assert/strict';
import { randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const source = new URL('../../', import.meta.url);
const pages = new URL('packages/pages/', source);
const pagesAssets = '/workspace/host/assets/pages';
const fromApi = createRequire(new URL('api/package.json', source));
const read = path => readFileSync(path, 'utf8');
const fixture = '/fixture';
const issuer = 'https://127.0.0.1:18081';
const storage = 'http://127.0.0.1:18082';
const database = 'postgres://pages:pages@127.0.0.1:5432/pages';
const remoteDb = database.replace(/\/pages$/, '/remote');
const remoteRole = role => remoteDb.replace('pages:pages', role + ':pages');
const digest = 'a'.repeat(64);
const completion = '12345678-aaaa-4bbb-8ccc-123456789abc';
const mib = 1024 ** 2;
const html = '<!doctype html><title>Pages limits</title>';
const entry = 'server/v1/migrations/';

function config(dir) {
  const data = JSON.parse(read(new URL('apps/instance/examples/production.json', source)));
  const [control, site] = data.modules;
  control.options.REMOTE_V1_EXPIRES_AT = new Date(Date.now() + 86_400_000).toISOString();
  control.options.REMOTE_OIDC_ISSUER = site.options.OIDC_ISSUER = issuer;
  writeFileSync(dir + '/config.json', JSON.stringify(data));
  const key = (encoding = 'hex') => randomBytes(32).toString(encoding);
  const put = (slot, bindings) => {
    for (const [binding, files] of Object.entries(bindings)) {
      const path = dir + '/secrets/' + slot.bindings[binding];
      mkdirSync(path, { recursive: true });
      for (const [file, value] of Object.entries(files)) writeFileSync(path + '/' + file, value);
    }
  };
  put(control, {
    oidc: { REMOTE_OIDC_CLIENT_SECRET: key() }, session: { REMOTE_SESSION_KEY: key('base64') },
    refresh: { REMOTE_REFRESH_NONCE_KEY: key('base64') }, database: { REMOTE_DB_URL: remoteRole('remote_app') },
    audit: { REMOTE_AUDIT_DB_URL: remoteRole('remote_audit_writer') },
    node: { REMOTE_PINNED_NODE_PUBLIC_KEY: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }) },
  });
  put(site, {
    database: { DATABASE_URL: database, PAGES_V0_IMPORT_DIGEST: digest, PAGES_V0_IMPORT_COMPLETION_ID: completion },
    session: { SESSION_ENCRYPTION_KEY: key(), READER_TICKET_HMAC_KEY: key() },
    comments: { COMMENTS_CURSOR_KEY: key() }, admin: { ADMIN_EMAILS: 'admin@example.test' },
    storage: { PAGES_V1_S3_ENDPOINT: storage, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
      PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: key(),
      PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: key() },
  });
  for (const [slot, budget] of [[control, data.host], [site, site.limits]]) {
    console.log(budget.cpuMilli / 1000, budget.memoryMi, slot.limits.oldMi, site.id, ...Object.values(slot.bindings));
  }
}

async function seed() {
  const { Client } = fromApi('pg');
  const { buildInstallScript } = await import(new URL(entry + 'runner.ts', pages));
  const { v0ImportInstallScript } = await import(new URL(entry + 'v0-import.ts', pages));
  const assets = pagesAssets + '/';
  const install = (schema, base, files, bootstrap) => buildInstallScript(schema,
    files.map(filename => ({ filename, sql: read(new URL(filename, base)) })), bootstrap);
  const bundle = new URL('file://' + assets);
  const artifacts = new URL('artifacts/', bundle);
  const db = new Client({ connectionString: database });
  await db.connect();
  try {
    await db.query('CREATE DATABASE remote');
    await db.query("CREATE ROLE remote_app LOGIN PASSWORD 'pages'; CREATE ROLE remote_audit_writer LOGIN PASSWORD 'pages'");
    await db.query(install('pages_app', bundle, ['0004_artifacts_policy.sql', '0005_delete_confirmations.sql'], read(assets + '0001_ledger.sql')));
    await db.query(install('artifacts', artifacts, readdirSync(artifacts)));
    const activation = '0001_activation.sql';
    await db.query(buildInstallScript('artifact_host', [{ filename: activation,
      sql: read(fromApi.resolve('@sentropic/artifacts/sql/' + activation)) }]));
    await db.query(install('pages_app', new URL(entry, pages), ['0006_sharing_reader.sql']));
    await db.query(v0ImportInstallScript());
    // Seed the empty production-scope cutover that the worker's readiness probe requires.
    await db.query("INSERT INTO artifacts.storage_scopes (id, org_id) VALUES ('pages-prod', 'pages-prod')");
    await db.query("INSERT INTO pages_app.artifact_policy (storage_scope_id, revision) VALUES ('pages-prod', 'pages-artifacts.v2')");
    await db.query("INSERT INTO pages_app.v0_import_completions (storage_scope_id, manifest_digest, page_count, completion_id) VALUES ('pages-prod', $1, 0, $2)", [digest, completion]);
  } finally { await db.end(); }
  const remote = new Client({ connectionString: remoteDb });
  await remote.connect();
  try {
    for (const file of ['step-up-schema', 'audit-schema', 'enrollment', 'identity-tenancy', 'session-revocations']) {
      await remote.query(read(new URL('packages/remote/deploy/sql/' + file + '.sql', source)));
    }
  } finally { await remote.end(); }
}

function sample(dir, pids) {
  const states = ['serve', 'worker'].map((role, index) => {
    const proc = '/proc/' + pids[index];
    const group = /^0::(\/.*)$/m.exec(read(proc + '/cgroup'))?.[1];
    assert.ok(group && group !== '/', role + ' needs a readable Docker cgroup v2');
    return { role, proc, cgroup: '/sys/fs/cgroup' + group };
  });
  const update = () => {
    for (const state of states) {
      try {
        const status = read(state.proc + '/status');
        const kb = name => Number(new RegExp('^' + name + ':\\s+(\\d+) kB$', 'm').exec(status)?.[1]);
        const currentBytes = +read(state.cgroup + '/memory.current');
        const peakBytes = +read(state.cgroup + '/memory.peak');
        const VmHWMKiB = kb('VmHWM'), RssAnonKiB = kb('RssAnon');
        // A process exiting can still have a status file without memory fields.
        if (!Number.isFinite(VmHWMKiB) || !Number.isFinite(RssAnonKiB)) continue;
        state.memory = { currentBytes, peakBytes, VmHWMKiB, RssAnonKiB,
          peakRssAnonKiB: Math.max(state.memory?.peakRssAnonKiB ?? 0, RssAnonKiB) };
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      }
    }
    const snapshot = Object.fromEntries(states.map(({ role, memory }) => [role, memory]));
    writeFileSync(dir + '/memory.tmp', JSON.stringify(snapshot));
    renameSync(dir + '/memory.tmp', dir + '/memory.json');
    return snapshot;
  };
  let last = update();
  const timer = setInterval(() => { last = update(); }, 50);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    console.log('Last memory sample', JSON.stringify(last));
    if (Object.keys(last).length !== states.length) process.exitCode = 1;
  });
}

// Stored entries, as in the joint peak test. Archive overhead counts towards the form limit.
export function zip(files) {
  const JSZip = fromApi('jszip');
  const archive = new JSZip().file('index.html', html);
  for (const [name, data] of Object.entries(files)) archive.file(name, data);
  return archive.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}
const asset = size => { const data = Buffer.alloc(size, 'a'); data.write(randomUUID()); return data; };
export async function fullZip() {
  const overhead = (await zip({ 'a.css': '', 'b.css': '' })).length;
  const body = await zip({ 'a.css': asset(32 * mib), 'b.css': asset(32 * mib - overhead) });
  assert.equal(body.length, 64 * mib);
  return body;
}

async function scenario(t) {
  const { startFakeIdp } = await import(new URL('tests/fixtures/v0/oidc.ts', pages));
  const { startStorage } = await import(new URL('tests/fixtures/v0/storage-http.ts', pages));
  const { client, signIn, sameOrigin, readPublishedPage } = await import(new URL('tests/fixtures/v0/server-http.ts', pages));
  const { modules } = JSON.parse(read('/run/instance/config.json'));
  const { port, hosts: [host] } = modules.find(slot => slot.use === 'pages');
  const origin = 'https://' + host;
  const send = client(port);
  const call = (path, options = {}) => send(path, { host, ...options });
  const snapshot = label => t.diagnostic(label + ': ' + read(fixture + '/memory.json'));
  function open(path, options) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, agent: false, highWaterMark: 1024,
        signal: AbortSignal.timeout(30_000), ...options }, resolve);
      req.on('error', reject);
      req.end(options.body);
    });
  }
  const started = +read(fixture + '/started');
  const deadline = started + 25_000;
  let ready = false;
  try {
    while (Date.now() < deadline) {
      const probe = await open('/readyz', { headers: { Host: host },
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) }).catch(() => null);
      probe?.on('error', () => {}).resume();
      ready = probe?.statusCode === 200;
      if (ready) break;
      await delay(100);
    }
  } finally { t.diagnostic(`Pages relay startup: ${((Date.now() - started) / 1000).toFixed(3)} s (ready=${ready})`); }
  assert.ok(ready && Date.now() < deadline, 'Pages must serve through the relay in under 25 seconds');
  const idp = await startFakeIdp(t, origin, +new URL(issuer).port, undefined,
    { key: read(fixture + '/key.pem'), cert: read(fixture + '/cert.pem') });
  await startStorage(t, undefined, undefined, undefined, +new URL(storage).port);

  const login = sub => signIn(call, url => idp.authorize(url, { claims: { sub, email: sub + '@example.test' } }));
  async function publish(session, body) {
    const res = await open('/upload/publish?title=Pages+limits', { method: 'POST', body, headers: {
      Host: host, ...sameOrigin(origin), Cookie: session, 'Content-Type': 'application/zip', 'Content-Length': body.length } });
    const answer = Buffer.concat(await res.toArray()).toString();
    t.diagnostic(`ZIP ${body.length} bytes: HTTP ${res.statusCode}`);
    assert.equal(res.statusCode, 201, answer);
    return JSON.parse(answer).artifactId;
  }
  const size = 4 * mib;
  const readers = [];
  for (const sub of ['owner', 'reader']) {
    const session = await login(sub);
    const artifactId = await publish(session, await zip({ 'slow.css': asset(size) }));
    // readPublishedPage requires both inline scripts exactly once before comparing the remaining HTML.
    const expectedHtml = html.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
    const { host, grant } = await readPublishedPage(call, session, artifactId, {
      origin, grantConsent: true, expectedHtml, headerAssets: pagesAssets,
    });
    readers.push({ session, headers: { Host: host, Cookie: grant } });
  }

  const pending = [];
  t.after(() => { for (const res of pending) res.destroy(); });
  const downloads = await Promise.allSettled(readers.flatMap(({ headers }) => Array.from({ length: 8 }, async () => {
    const res = await open('/slow.css', { headers: { ...headers, 'Sec-Fetch-Dest': 'style' } });
    res.on('error', () => {}); // Errors while paused also reject the async iterator.
    pending.push(res);
    assert.equal(res.statusCode, 200);
    assert.equal(Number(res.headers['content-length']), size);
  })));
  assert.ok(downloads.every(result => result.status === 'fulfilled'), JSON.stringify(downloads.map(result => String(result.reason ?? '200'))));
  const body = await fullZip();
  snapshot('Before first 64 MiB upload, 16 readers paused');
  const visits = [];
  const visit = () => visits.push(call('/index.html', { host: readers[0].headers.Host,
    headers: { Cookie: readers[0].headers.Cookie, 'Sec-Fetch-Dest': 'iframe' } }).catch(error => error));
  const release = Promise.withResolvers();
  const draining = Promise.allSettled(pending.map(async res => {
    let bytes = 0;
    for await (const chunk of res) {
      bytes += chunk.length;
      if (bytes >= size / 2) await release.promise;
      await delay(10);
    }
    assert.equal(bytes, size);
    return bytes;
  }));
  visit();
  const timer = setInterval(visit, 200);
  const first = await publish(readers[0].session, body).then(() => null, error => error);
  release.resolve();
  const drained = await draining.finally(() => clearInterval(timer));
  const answers = await Promise.all(visits);
  t.diagnostic(`Reader bytes: ${drained.map(result => result.value ?? result.reason.message).join(', ')}; visitor statuses: ${answers.map(answer => answer.status ?? answer.message).join(', ')}`);
  snapshot('After first upload and downloads');
  const next = await fullZip();
  snapshot('Before second 64 MiB upload');
  const second = await publish(readers[0].session, next).then(() => null, error => error);
  await delay(100); // Give the 50 ms sampler a post-response reading.
  snapshot('After second upload');
  const errors = [first, second, ...drained.map(result => result.reason)];
  for (const answer of answers) {
    if (answer.status === 200 && answer.body.includes('<title>Pages limits</title>')) continue;
    if (answer.status === 503 && answer.headers['retry-after'] === '5' && /"code":"too_many_downloads"/.test(answer.body)) continue;
    errors.push(new Error(`Unexpected visitor response: ${answer.status ?? answer.message} ${answer.body ?? ''}`));
  }
  if (errors.some(Boolean)) throw new AggregateError(errors.filter(Boolean), errors.filter(Boolean).join('\n'));
}

const [, , mode, dir, pids] = process.argv;
if (mode === 'config') config(dir);
if (mode === 'seed') await seed();
if (mode === 'sample') sample(dir, pids.split(/\s+/));
if (mode === 'run') test('Pages starts, publishes and serves slow readers at the production limits', scenario);
