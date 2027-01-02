import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { pageMetaKey } from '../server/adapters/s3.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, cookie, rawBase, sameOrigin, signIn, site, testHtml, withoutLinkScript } from './fixtures/v0/server-http.ts';
import type { StoredObject } from '../server/ports.ts';

// Witness for the first-opening consent race: the object store can lag its own
// writes, so the grant's re-read of the page metadata can miss the release (or
// see the previous one) that the gate just answered from. The lagging double
// below serves the first GET after a PUT from the fresh replica and the next
// STALE_READS GETs from a lagging replica (the previous version, 404 for a new
// key), then fresh again — read-after-write visibility that is not yet stable.

const STALE_READS = 2;

class LaggyS3Store extends FakeS3Store {
  private readonly previous = new Map<string, StoredObject | null>();
  private readonly readsSincePut = new Map<string, number>();
  private readonly freshReads: number;
  private readonly staleReads: number;

  constructor(freshReads = 1, staleReads = STALE_READS) {
    super();
    this.freshReads = freshReads;
    this.staleReads = staleReads;
  }

  override async put(key: string, object: StoredObject): Promise<void> {
    this.previous.set(key, this.objects.get(key) ?? null);
    this.readsSincePut.set(key, 0);
    await super.put(key, object);
  }

  override async get(key: string): Promise<StoredObject | null> {
    this.ops.push({ op: 'get', key });
    const reads = this.readsSincePut.get(key);
    if (reads === undefined) return super.get(key);
    this.readsSincePut.set(key, reads + 1);
    if (reads < this.freshReads || reads >= this.freshReads + this.staleReads) return super.get(key);
    const stale = this.previous.get(key) ?? null;
    return stale ? { contentType: stale.contentType, bytes: stale.bytes.slice() } : null;
  }
}

async function start(t: TestContext, storage: FakeS3Store = new LaggyS3Store()) {
  const idp = await startFakeIdp(t, site);
  const s3 = createFakeS3Fetch(storage, {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const env: Record<string, string | undefined> = {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer, PAGES_ARTIFACTS: 'legacy',
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-signing-test-value', S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test',
  };
  const logs: string[] = [];
  const server = createPagesServer({ env, log: (message) => logs.push(message), s3Fetch: (input, init) => s3(input, init) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, storage, logs, port: address.port };
}

function publish(call: ReturnType<typeof client>, session: string, query: string, html = testHtml) {
  return call('/upload/publish?' + query, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'text/html' }, body: html,
  });
}

// The full first-opening sequence a reader runs right after the publish 201:
// gate -> grant -> gate -> activation -> subdomain redemption -> release file.
async function openImmediately(call: ReturnType<typeof client>, session: string, artifactId: string, expectedHtml = testHtml) {
  const siteHeaders = { ...sameOrigin(site), Cookie: session };
  const post = (path: string, body: object) => call(path, {
    method: 'POST', headers: { ...siteHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const host = `${artifactId}.${rawBase}`;
  const targetOrigin = `https://${host}`;

  const gatePath = `/reader-gate?pageId=${artifactId}`;
  const gate = await call(gatePath, { headers: { Cookie: session } });
  assert.equal(gate.status, 200, gate.body);
  const { consentRequired, releaseId } = JSON.parse(gate.body);
  assert.equal(consentRequired, true);
  assert.ok(releaseId);

  const grant = await post('/reader-consents/grant', { pageId: artifactId, releaseId });
  assert.equal(grant.status, 204, `grant refused: ${grant.status} ${grant.body}`);

  const gate2 = await call(gatePath, { headers: { Cookie: session } });
  assert.equal(JSON.parse(gate2.body).consentRequired, false, gate2.body);

  const nonceResponse = await call('/_reader/nonce', { host });
  const nonce = JSON.parse(nonceResponse.body).nonce as string;
  const nonceCookie = cookie(nonceResponse.headers, '__Host-artifacts_nonce');
  const ticket = await post('/reader-activation', {
    artifactId, releaseId, targetOrigin, channel: 'stable', nonce,
  });
  assert.equal(ticket.status, 200, `activation refused: ${ticket.status} ${ticket.body}`);
  const { flowId, ticketId } = JSON.parse(ticket.body);

  const redeem = await call('/_reader/activate', {
    host, method: 'POST', headers: {
      ...sameOrigin(targetOrigin), Cookie: nonceCookie, 'Content-Type': 'application/json', 'X-Artifact-Activation': '1',
    }, body: JSON.stringify({ flowId, ticketId }),
  });
  assert.equal(redeem.status, 204, `redemption refused: ${redeem.status} ${redeem.body}`);
  const grantCookie = cookie(redeem.headers, '__Host-artifacts_grant');
  const raw = await call('/index.html', { host, headers: { Cookie: grantCookie, 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(raw.status, 200, raw.body);
  assert.equal(withoutLinkScript(raw.body), expectedHtml);
  return { releaseId };
}

test('first opening of a freshly created page: gate -> grant -> gate -> activation survives store lag',
  async (t) => {
    const { call, idp } = await start(t);
    const session = await signIn(call, (url) => idp.authorize(url, {
      claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
    }));
    const created = await publish(call, session, 'title=First+open');
    assert.equal(created.status, 201, created.body);
    const { artifactId } = JSON.parse(created.body);
    await openImmediately(call, session, artifactId);
  });

test('first opening of a new release seconds after its 201 survives store lag',
  async (t) => {
    const { call, idp, storage } = await start(t);
    const session = await signIn(call, (url) => idp.authorize(url, {
      claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
    }));
    const created = await publish(call, session, 'title=First+edition', '<!doctype html><h1>First edition</h1>');
    assert.equal(created.status, 201, created.body);
    const { artifactId } = JSON.parse(created.body);
    // The first release's metadata is fully visible by the time of the republish.
    for (let i = 0; i < STALE_READS + 3; i += 1) await storage.get(pageMetaKey('preprod', artifactId));
    // A new release of the same page, then the reader opens it immediately.
    const replacement = '<!doctype html><h1>Second edition</h1>';
    const republished = await publish(call, session, 'pageId=' + artifactId, replacement);
    assert.equal(republished.status, 201, republished.body);
    const { releaseId } = await openImmediately(call, session, artifactId, replacement);
    // The granted release is the one the gate published.
    const gate = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: session } });
    assert.equal(JSON.parse(gate.body).releaseId, releaseId);
  });

test('a grant for a release that was never published is refused as a mismatch, not a lag', async (t) => {
  const { call, idp, logs } = await start(t);
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const created = await publish(call, session, 'title=Mismatch');
  assert.equal(created.status, 201, created.body);
  const { artifactId } = JSON.parse(created.body);
  const bogus = randomUUID();
  const grant = await call('/reader-consents/grant', {
    method: 'POST',
    headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageId: artifactId, releaseId: bogus }),
  });
  assert.equal(grant.status, 403, grant.body);
  assert.equal(JSON.parse(grant.body).code, 'release_mismatch');
  // The refusal is logged as one structured JSON line: route, status, code,
  // pageId, requested vs seen releaseId, artifacts mode, hashed actor only.
  const lines = logs.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const refusal = lines.find((entry) => entry.route === 'POST /reader-consents/grant');
  assert.ok(refusal, `no structured refusal log in ${JSON.stringify(logs)}`);
  assert.equal(refusal.status, 403);
  assert.equal(refusal.code, 'release_mismatch');
  assert.equal(refusal.pageId, artifactId);
  assert.equal(refusal.requestedReleaseId, bogus);
  assert.ok(typeof refusal.seenReleaseId === 'string' && refusal.seenReleaseId !== bogus);
  assert.equal(refusal.mode, 'legacy');
  assert.match(refusal.actor, /^[0-9a-f]{64}$/);
  assert.ok(!('cookie' in refusal) && !('secret' in refusal));
});

test('a grant for a superseded but still-committed release is a mismatch, not lag', async (t) => {
  // M2 witness: the stale gate snapshot names a release that is committed
  // under the prefix but no longer current. The server waits out the lag
  // window, sees the new current release stable throughout, and answers 403
  // `release_mismatch` (reload) instead of 409 `release_not_visible` (retry).
  // A fresh (non-lagging) store keeps the classification deterministic.
  const { call, idp, logs } = await start(t, new FakeS3Store());
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const created = await publish(call, session, 'title=Stale+gate');
  assert.equal(created.status, 201, created.body);
  const { artifactId } = JSON.parse(created.body);
  const gate = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: session } });
  assert.equal(gate.status, 200, gate.body);
  const { releaseId: superseded } = JSON.parse(gate.body);
  const replacement = '<!doctype html><h1>Second edition</h1>';
  const republished = await publish(call, session, 'pageId=' + artifactId, replacement);
  assert.equal(republished.status, 201, republished.body);
  const grant = await call('/reader-consents/grant', {
    method: 'POST',
    headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageId: artifactId, releaseId: superseded }),
  });
  assert.equal(grant.status, 403, grant.body);
  assert.equal(JSON.parse(grant.body).code, 'release_mismatch');
  const lines = logs.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const refusal = lines.find((entry) => entry.route === 'POST /reader-consents/grant');
  assert.ok(refusal, `no structured refusal log in ${JSON.stringify(logs)}`);
  assert.equal(refusal.status, 403);
  assert.equal(refusal.code, 'release_mismatch');
  assert.equal(refusal.requestedReleaseId, superseded);
  assert.ok(typeof refusal.seenReleaseId === 'string' && refusal.seenReleaseId !== superseded);
});

test('a signed-in account with no read access is refused before the lag backoff', async (t) => {
  // M2 witness: access is checked against the first visible snapshot, so a
  // revoked reader replaying a superseded release gets the same 404 without
  // the committed-release probe (the LIST that arms the backoff), the
  // re-reads, the delay, or the per-page lock hold.
  const storage = new FakeS3Store();
  const { call, idp } = await start(t, storage);
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const created = await publish(call, session, 'title=Revoked+replay');
  assert.equal(created.status, 201, created.body);
  const { artifactId } = JSON.parse(created.body);
  const gate = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: session } });
  const { releaseId: superseded } = JSON.parse(gate.body);
  const republished = await publish(call, session, 'pageId=' + artifactId, '<!doctype html><h1>Second</h1>');
  assert.equal(republished.status, 201, republished.body);
  const stranger = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'stranger', email: 'stranger@example.test', name: 'stranger' },
  }));
  const before = storage.ops.length;
  const grant = await call('/reader-consents/grant', {
    method: 'POST',
    headers: { ...sameOrigin(site), Cookie: stranger, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageId: artifactId, releaseId: superseded }),
  });
  assert.equal(grant.status, 404, grant.body);
  assert.equal(JSON.parse(grant.body).code, 'page_not_found');
  const during = storage.ops.slice(before);
  const probes = during.filter((op) => op.op === 'list' && op.key.includes('/releases/'));
  assert.deepEqual(probes, [], `grant ran the committed-release probe: ${JSON.stringify(during)}`);
});

test('a grant for a malformed releaseId is refused as a mismatch', async (t) => {
  const { call, idp, logs } = await start(t, new FakeS3Store());
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const created = await publish(call, session, 'title=Malformed+release');
  assert.equal(created.status, 201, created.body);
  const { artifactId } = JSON.parse(created.body);
  const grant = await call('/reader-consents/grant', {
    method: 'POST',
    headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageId: artifactId, releaseId: 'not-a-release' }),
  });
  assert.equal(grant.status, 403, grant.body);
  assert.equal(JSON.parse(grant.body).code, 'release_mismatch');
  const lines = logs.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const refusal = lines.find((entry) => entry.route === 'POST /reader-consents/grant');
  assert.ok(refusal, `no structured refusal log in ${JSON.stringify(logs)}`);
  assert.equal(refusal.code, 'release_mismatch');
});

test('browser e2e: create then open immediately, the published frame opens with no consent click', { timeout: 180_000 }, async (t) => {
  // The document and gate reads are served fresh; the grant's re-read hits the
  // lagging replica, exactly the first-opening window from production.
  const { call, idp, port } = await start(t, new LaggyS3Store(2, STALE_READS));
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const html = '<!doctype html><h1>Browser first open</h1>';
  const created = await publish(call, session, 'title=Browser+first+open', html);
  assert.equal(created.status, 201, created.body);
  const { url } = JSON.parse(created.body);
  const page = await openPagesBrowser(t, port, session);
  // Opening the page records the consent: no screen, no button.
  const grants: number[] = [];
  page.on('response', (response) => { if (new URL(response.url()).pathname === '/reader-consents/grant') grants.push(response.status()); });
  await page.goto(url);
  const reader = page.frameLocator('iframe.published-page');
  await reader.getByRole('heading', { name: 'Browser first open' }).waitFor();
  assert.equal(await page.locator('.reader-error').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
  assert.equal(grants.at(-1), 204);
});
