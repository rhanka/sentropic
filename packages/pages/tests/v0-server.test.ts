import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { userKeyFor, userPagesPrefix } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import { createReaderGrant } from '../server/reader-grant.ts';
import { inventoryV0Pages } from '../server/v1/import-v0/inventory.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, rawBase, readPublishedPage, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

async function start(t: TestContext, overrides: Record<string, string> = {}, shared?: {
  idp: Awaited<ReturnType<typeof startFakeIdp>>;
  storage: FakeS3Store;
}) {
  const idp = shared?.idp ?? await startFakeIdp(t, site);
  const storage = shared?.storage ?? new FakeS3Store();
  const s3 = createFakeS3Fetch(storage, {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const env: Record<string, string | undefined> = {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-signing-test-value', S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', ...overrides,
  };
  const logs: string[] = [];
  let unavailable = false;
  const server = createPagesServer({ env, log: (message) => logs.push(message), s3Fetch: (input, init) => {
    if (unavailable) throw new Error('code=secret-code state=secret-state Cookie=secret-cookie Set-Cookie=secret-set-cookie');
    return s3(input, init);
  } });
  for (const name of ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY',
    'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY', 'SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS']) {
    assert.equal(env[name], undefined, name);
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, s3, storage, server, port: address.port, logs,
    disconnectStorage: () => { unavailable = true; } };
}

test('routes probes and shell by exact Host and redacts request data on storage errors', async (t) => {
  const { call, s3, logs, disconnectStorage } = await start(t);
  assert.equal((await call('/healthz')).status, 200);
  assert.equal(s3.requests.length, 0);
  assert.equal((await call('/readyz')).status, 200);
  assert.deepEqual(s3.requests, [{ op: 'LIST', key: 'preprod/pages/.readiness/', accessKey: 'writer' }]);
  for (const host of ['pages.sent-tech.ca', `x.${rawBase}`, 'preprod.pages.sent-tech.ca:443']) {
    assert.equal((await call('/healthz', { host })).status, 404, host);
  }
  assert.equal((await call('/_reader/bridge')).status, 404);
  const home = await call('/');
  assert.match(String(home.headers['content-security-policy']), /frame-src 'none'/);
  assert.match(String(home.headers['permissions-policy']), /publickey-credentials-get=\(\)/);
  assert.equal(home.headers['cache-control'], 'no-store');
  assert.equal(home.headers['referrer-policy'], 'no-referrer');
  assert.equal(home.headers['x-content-type-options'], 'nosniff');
  assert.equal((await call('/shell.js')).status, 200);
  assert.equal((await call('/shell.css')).status, 200);
  disconnectStorage();
  assert.equal((await call('/readyz?code=code-value&state=state-value', { headers: { Cookie: 'caller=cookie-value' } })).status, 503);
  assert.equal((await call('/healthz')).status, 200);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(logs.join('\n'), /code-value|state-value|cookie-value|secret-|[Cc]ookie/);
});

test('uses only its configured production hosts and readiness prefix', async (t) => {
  const host = 'pages.sent-tech.ca';
  const id = randomUUID();
  const { call, s3 } = await start(t, { PUBLIC_URL: `https://${host}`, PAGES_RAW_BASE: host, S3_PREFIX: 'prod' });
  assert.equal((await call('/healthz')).status, 404);
  assert.equal((await call('/readyz', { host })).status, 200);
  assert.deepEqual(s3.requests, [{ op: 'LIST', key: 'prod/pages/.readiness/', accessKey: 'writer' }]);
  const bridge = await call('/_reader/bridge', { host: `${id}.${host}` });
  assert.equal(bridge.status, 200);
  assert.ok(String(bridge.headers['content-security-policy']).endsWith(`frame-ancestors https://${host}`));
  for (const denied of [
    host, rawBase, `x.${host}`, `${'a'.repeat(36)}.${host}`, `${id}.a.${host}`, `${id}.${rawBase}`,
    'pages-raw.sent-tech.ca', `${id}.pages-raw.sent-tech.ca`,
    'preprod.pages-raw.sent-tech.ca', `${id}.preprod.pages-raw.sent-tech.ca`,
  ]) {
    assert.equal((await call('/_reader/bridge', { host: denied })).status, 404, denied);
  }
});

test('the default rollout preserves legacy publishing, versions, consent and invitation redemption', async (t) => {
  const { call, idp } = await start(t);
  assert.equal((await call('/readyz')).status, 200);
  const login = (sub: string) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub, email: sub + '@example.test', name: sub },
  }));
  const owner = await login('owner');
  const publish = (path: string, body: string) => call('/upload/publish?' + path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body,
  });
  const unreadable = await call('/upload/publish?title=Broken', { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/zip' }, body: 'not an archive' });
  assert.deepEqual([unreadable.status, JSON.parse(unreadable.body)],
    [400, { code: 'invalid_bundle', reason: 'zip', path: null, message: 'ZIP archive is unreadable.' }]);
  const first = await publish('title=Legacy', testHtml);
  assert.equal(first.status, 201, first.body);
  const { artifactId } = JSON.parse(first.body);
  const original = await readPublishedPage(call, owner, artifactId, { grantConsent: true, documentStatus: 403 });
  assert.equal((await original.post('/api/artifacts_set_access',
    { pageId: artifactId, email: 'invitee@example.test', role: 'commenter' })).status, 204);
  const access = () => call('/api/artifacts_list_access?pageId=' + artifactId, { headers: { Cookie: owner } });
  assert.equal(JSON.parse((await access()).body)[0].pending, true);
  const invitee = await login('invitee');
  assert.equal(JSON.parse((await access()).body)[0].pending, false);
  const replacement = '<!doctype html><h1>Legacy second edition</h1>';
  assert.equal((await publish('pageId=' + artifactId, replacement)).status, 201);
  const published = await readPublishedPage(call, invitee, artifactId,
    { grantConsent: true, expectedHtml: replacement, documentStatus: 403 });
  assert.notEqual(published.releaseId, original.releaseId);
});

test('quiesces a baseline writer before its first replacement and drains SIGTERM in the new entry point', { timeout: 20_000 }, async (t) => {
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const env = {
    PATH: process.env.PATH, PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-test-secret', S3_READER_SECRET_KEY: 'reader-test-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  };
  // Match the outgoing entry point: listen with no SIGTERM handler. Use an
  // ephemeral port so the incoming entry point can bind its real port.
  const appUrl = new URL('../server/app.ts', import.meta.url).href;
  const baseline = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { createPagesServer } from ${JSON.stringify(appUrl)};
    const server = createPagesServer().listen(0, '127.0.0.1', () => process.send(server.address().port));
  `], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => { baseline.kill('SIGKILL'); });
  const baselineExit = once(baseline, 'exit');
  const [port] = await Promise.race([once(baseline, 'message'), baselineExit.then(() => assert.fail('baseline exited at startup'))]);
  let maintenance = false;
  const ingress = createServer((req, res) => {
    if (maintenance) { res.writeHead(503).end(); return; }
    const upstream = request({ host: '127.0.0.1', port: port as number, path: req.url, method: req.method, headers: req.headers },
      (reply) => { res.writeHead(reply.statusCode!, reply.headers); reply.pipe(res); });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  }).listen(0, '127.0.0.1');
  t.after(() => { ingress.close(); ingress.closeAllConnections(); });
  await once(ingress, 'listening');
  const ingressAddress = ingress.address();
  assert.ok(ingressAddress && typeof ingressAddress !== 'string');
  const previous = client(ingressAddress.port);
  const owner = await signIn(previous, (url) => idp.authorize(url, { claims: { sub: 'owner' } }));
  const publish = (call: typeof previous, title: string, pageId = '') => call('/upload/publish?' + new URLSearchParams({
    title, ...(pageId && { pageId }),
  }), { method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body: `<title>${title}</title>` });
  const ownerKey = userKeyFor(idp.issuer, 'owner');
  const indexPrefix = userPagesPrefix('preprod', ownerKey) + '/';
  const put = storage.store.put.bind(storage.store);
  let pauseIndex: (() => Promise<void>) | undefined;
  t.mock.method(storage.store, 'put', async (...args: Parameters<typeof put>) => {
    if (args[0].startsWith(indexPrefix)) await pauseIndex?.();
    return put(...args);
  });
  function armIndexPause() {
    let signalReached!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => { signalReached = resolve; });
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    pauseIndex = () => { signalReached(); return resumed; };
    t.after(resume);
    return { reached, resume };
  }

  const firstIndex = armIndexPause();
  const first = publish(previous, 'First');
  await Promise.race([firstIndex.reached, first.then(() => assert.fail('baseline did not reach its index write'))]);
  maintenance = true;
  assert.equal((await publish(previous, 'Blocked')).status, 503);
  assert.equal(baseline.exitCode, null);
  assert.ok((await inventoryV0Pages(storage.store, 'preprod')).issues.length > 0, 'the writer has not finished');
  firstIndex.resume();
  const initial = await first;
  assert.equal(initial.status, 201, initial.body);
  assert.deepEqual((await inventoryV0Pages(storage.store, 'preprod')).issues, []);
  const { artifactId } = JSON.parse(initial.body);
  assert.ok(baseline.kill('SIGTERM'));
  assert.deepEqual(await baselineExit, [null, 'SIGTERM']);

  const replacement = spawn(process.execPath, [fileURLToPath(new URL('../shell/svelte/serve.ts', import.meta.url))], { env, stdio: 'inherit' });
  t.after(() => { replacement.kill('SIGKILL'); });
  const replacementExit = once(replacement, 'exit');
  const current = client(8080);
  while (!await current('/readyz').then((res) => res.status === 200, () => false)) {
    assert.equal(replacement.exitCode, null);
    assert.equal(replacement.signalCode, null);
    await delay(25, undefined, { signal: t.signal });
  }
  const health = await current('/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.body, '{"status":"ok"}');
  assert.equal(health.headers['cache-control'], 'no-store');
  assert.equal(health.headers['referrer-policy'], 'no-referrer');
  const unknown = await current('/healthz', { host: rawBase + ':443' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body, '{"code":"not_found"}');
  const raw = await current('/_reader/bridge', { host: artifactId + '.' + rawBase });
  assert.equal(raw.status, 200);
  assert.ok(String(raw.headers['content-security-policy']).endsWith('frame-ancestors ' + site));
  const secondIndex = armIndexPause();
  const second = publish(current, 'Second', artifactId);
  await Promise.race([secondIndex.reached, second.then(() => assert.fail('replacement did not reach its index write'))]);
  assert.ok(replacement.kill('SIGTERM'));
  // Observe SIGTERM closing the listener while the accepted publication is still paused.
  while (await current('/healthz').then(() => true, () => false)) await delay(25, undefined, { signal: t.signal });
  secondIndex.resume();
  const published = await second;
  assert.equal(published.status, 201, published.body);
  assert.deepEqual(await replacementExit, [0, null]);
  const inventory = await inventoryV0Pages(storage.store, 'preprod');
  assert.deepEqual(inventory.issues, []);
  assert.equal(inventory.pages[0].meta.title, 'Second');
});

test('an open legacy reader records new consent and activates the republished release without a click', async (t) => {
  const { call, idp, port } = await start(t);
  const owner = await signIn(call, idp.authorize);
  const publish = (query: string, heading: string) => call('/upload/publish?' + query, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body: `<h1>${heading}</h1>`,
  });
  const first = await publish('title=Open+reader', 'First edition');
  assert.equal(first.status, 201, first.body);
  const { url, artifactId } = JSON.parse(first.body);
  const page = await openPagesBrowser(t, port, owner);
  // Legacy consent is per release: each one is recorded when the reader opens it.
  const grants: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/reader-consents/grant') grants.push((request.postDataJSON() as { releaseId: string }).releaseId);
  });
  await page.clock.install();
  await page.goto(url);
  const consent = page.getByRole('button', { name: 'Allow reader' });
  const reader = page.frameLocator('iframe.published-page');
  await reader.getByRole('heading', { name: 'First edition' }).waitFor();
  assert.equal(grants.length, 1);

  const replacement = await publish('pageId=' + artifactId, 'Second edition');
  assert.equal(replacement.status, 201, replacement.body);
  const navigations: string[] = [];
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
  await page.clock.fastForward(40_000);
  await reader.getByRole('heading', { name: 'Second edition' }).waitFor();
  assert.equal(grants.length, 2);
  assert.notEqual(grants[1], grants[0]);
  assert.equal(await consent.count(), 0);
  assert.deepEqual(navigations, []);
});

test('verifies independent ticket and grant expiry and binds the host, release and nonce', async () => {
  const pageId = randomUUID();
  const releaseId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const accessGrantId = randomUUID();
  const ticket = await issuer.mint({ pageId, releaseId, nonce, accessGrantId });
  const unusedTicket = await issuer.mint({ pageId, releaseId, nonce: 'b'.repeat(43), accessGrantId });
  now += 10_000;
  assert.equal(verifier.redeem(ticket, randomUUID(), nonce), null);
  assert.equal(verifier.redeem(ticket, pageId, 'b'.repeat(43)), null);
  const redeemed = verifier.redeem(ticket, pageId, nonce);
  assert.ok(redeemed);
  const grant = redeemed.value;
  assert.equal(verifier.verifyGrant(ticket, pageId), null);
  assert.equal(verifier.redeem(grant, pageId, nonce), null);
  assert.deepEqual(verifier.verifyGrant(grant, pageId), { releaseId, accessGrantId });
  now += 20_000;
  assert.equal(verifier.redeem(unusedTicket, pageId, 'b'.repeat(43)), null);
  now += 34_999;
  assert.deepEqual(verifier.verifyGrant(grant, pageId), { releaseId, accessGrantId });
  now += 1;
  assert.equal(verifier.verifyGrant(grant, pageId), null);
});

test('refuses signed reader credentials from before nominative sharing', () => {
  const key = Buffer.alloc(32, 7);
  const { verifier } = createReaderGrant(key, () => 100_000);
  const pageId = randomUUID();
  const releaseId = randomUUID();
  const nonce = 'a'.repeat(43);
  const exp = 110_000;
  const legacy = (kind: string, claims: object) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const tag = createHmac('sha256', key).update(`${kind}.${payload}`).digest('base64url');
    return `${payload}.${tag}`;
  };
  assert.equal(verifier.redeem(legacy('ticket', { pageId, releaseId, nonce, exp }), pageId, nonce), null);
  assert.equal(verifier.verifyGrant(legacy('grant', { pageId, releaseId, exp }), pageId), null);
});

test('a replacement refuses old reader tickets and still accepts unexpired content grants', async () => {
  const key = Buffer.alloc(32, 7);
  const now = () => 100_000;
  const binding = { pageId: randomUUID(), releaseId: randomUUID(), nonce: 'a'.repeat(43), accessGrantId: null };
  const original = createReaderGrant(key, now);
  const spent = await original.issuer.mint(binding);
  const unused = await original.issuer.mint({ ...binding, nonce: 'b'.repeat(43) });
  const grant = original.verifier.redeem(spent, binding.pageId, binding.nonce);
  assert.ok(grant);

  const replacement = createReaderGrant(key, now);
  assert.equal(replacement.verifier.redeem(spent, binding.pageId, binding.nonce), null);
  assert.equal(replacement.verifier.redeem(unused, binding.pageId, 'b'.repeat(43)), null);
  assert.deepEqual(replacement.verifier.verifyGrant(grant.value, binding.pageId),
    { releaseId: binding.releaseId, accessGrantId: null });
  assert.ok(replacement.verifier.redeem(await replacement.issuer.mint(binding), binding.pageId, binding.nonce));
});

test('refuses redemption at capacity and frees expired entries while keeping live tickets burned', async () => {
  const pageId = randomUUID();
  const nonce = 'a'.repeat(43);
  let now = 100_000;
  const { issuer, verifier } = createReaderGrant(Buffer.alloc(32, 7), () => now);
  const mint = (releaseId: string) => issuer.mint({ pageId, releaseId, nonce, accessGrantId: null });

  for (let i = 0; i < 9_999; i++) {
    assert.ok(verifier.redeem(await mint(`release-${i}`), pageId, nonce));
  }
  now += 1;
  const live = await mint('live');
  assert.ok(verifier.redeem(live, pageId, nonce));
  const pending = await mint('pending');
  assert.equal(verifier.redeem(pending, pageId, nonce), null);

  now += 29_999;
  assert.ok(verifier.redeem(pending, pageId, nonce));
  assert.equal(verifier.redeem(live, pageId, nonce), null);
});
