import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import {
  client, cookie, nonceName, rawBase, sameOrigin, signIn, site, testHtml, withoutLinkScript,
} from './fixtures/v0/server-http.ts';
import type { IncomingHttpHeaders } from 'node:http';

// One browser cookie jar is shared by the two openings of each test. Each opening
// requests its nonce before either opening redeems its ticket, and both redemptions
// read the same private page with the cookies of the jar.

function browserJar() {
  const cookies = new Map<string, string>();
  return {
    apply(headers: IncomingHttpHeaders) {
      for (const entry of headers['set-cookie'] ?? []) {
        const [pair, ...attrs] = entry.split(';').map((part) => part.trim());
        const equals = pair.indexOf('=');
        const name = pair.slice(0, equals);
        const value = pair.slice(equals + 1);
        if (value === '' || attrs.some((attr) => /^max-age=0$/i.test(attr))) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
  };
}

async function twoOpenings(t: TestContext) {
  const idp = await startFakeIdp(t, site);
  const s3 = createFakeS3Fetch(new FakeS3Store(), {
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
  const server = createPagesServer({ env, log: () => undefined, s3Fetch: (input, init) => s3(input, init) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const session = await signIn(call, (url) => idp.authorize(url, {
    claims: { sub: 'owner', email: 'owner@example.test', name: 'owner' },
  }));
  const jar = browserJar();
  const published = await call('/upload/publish?title=Two+openings', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'text/html' }, body: testHtml,
  });
  assert.equal(published.status, 201, published.body);
  const { artifactId } = JSON.parse(published.body);
  const host = `${artifactId}.${rawBase}`;
  const targetOrigin = `https://${host}`;
  const post = (path: string, body: object) => call(path, {
    method: 'POST',
    headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const gatePath = `/reader-gate?pageId=${artifactId}`;
  const gate = await call(gatePath, { headers: { Cookie: session } });
  assert.equal(gate.status, 200, gate.body);
  const { consentRequired, releaseId } = JSON.parse(gate.body);
  assert.equal(consentRequired, true, gate.body);
  assert.equal((await post('/reader-consents/grant', { pageId: artifactId, releaseId })).status, 204);
  assert.equal(JSON.parse((await call(gatePath, { headers: { Cookie: session } })).body).consentRequired, false);

  const requestNonce = async () => {
    const response = await call('/_reader/nonce', { host });
    assert.equal(response.status, 200, response.body);
    jar.apply(response.headers);
    return { nonce: JSON.parse(response.body).nonce as string, cookie: cookie(response.headers, nonceName) };
  };
  const issueTicket = async (nonce: string) => {
    const ticket = await post('/reader-activation', {
      artifactId, releaseId, targetOrigin, channel: 'stable', nonce,
    });
    assert.equal(ticket.status, 200, `activation refused: ${ticket.status} ${ticket.body}`);
    return JSON.parse(ticket.body) as { flowId: string; ticketId: string };
  };
  const redeem = (flowId: string, ticketId: string, cookieHeader: string) => call('/_reader/activate', {
    host, method: 'POST', headers: {
      ...sameOrigin(targetOrigin), Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-Artifact-Activation': '1',
    }, body: JSON.stringify({ flowId, ticketId }),
  });
  const readPage = async () => {
    const raw = await call('/index.html', { host, headers: { Cookie: jar.header(), 'Sec-Fetch-Dest': 'iframe' } });
    assert.equal(raw.status, 200, raw.body);
    assert.equal(withoutLinkScript(raw.body), testHtml);
  };
  return { jar, requestNonce, issueTicket, redeem, readPage };
}

test('first opening redeemed first: both redeem and read the page with the jar cookies', async (t) => {
  const { jar, requestNonce, issueTicket, redeem, readPage } = await twoOpenings(t);
  const first = await requestNonce();
  const second = await requestNonce();
  assert.notEqual(first.cookie.split('=', 1)[0], second.cookie.split('=', 1)[0]);
  const firstTicket = await issueTicket(first.nonce);
  const secondTicket = await issueTicket(second.nonce);
  const firstRedeemed = await redeem(firstTicket.flowId, firstTicket.ticketId, jar.header());
  assert.equal(firstRedeemed.status, 204, `first redemption refused: ${firstRedeemed.status} ${firstRedeemed.body}`);
  jar.apply(firstRedeemed.headers);
  await readPage();
  const secondRedeemed = await redeem(secondTicket.flowId, secondTicket.ticketId, jar.header());
  assert.equal(secondRedeemed.status, 204, `second redemption refused: ${secondRedeemed.status} ${secondRedeemed.body}`);
  jar.apply(secondRedeemed.headers);
  await readPage();
  // The first opening's nonce cookie presented with the second ticket.
  const withFirstNonce = await redeem(secondTicket.flowId, secondTicket.ticketId, first.cookie);
  assert.equal(withFirstNonce.status, 403, withFirstNonce.body);
  // A ticket that has already been redeemed.
  const reused = await redeem(firstTicket.flowId, firstTicket.ticketId, first.cookie);
  assert.equal(reused.status, 404, reused.body);
});

test('second opening redeemed first: both redeem and read the page with the jar cookies', async (t) => {
  const { jar, requestNonce, issueTicket, redeem, readPage } = await twoOpenings(t);
  const first = await requestNonce();
  const second = await requestNonce();
  const firstTicket = await issueTicket(first.nonce);
  const secondTicket = await issueTicket(second.nonce);
  const secondRedeemed = await redeem(secondTicket.flowId, secondTicket.ticketId, jar.header());
  assert.equal(secondRedeemed.status, 204, `second redemption refused: ${secondRedeemed.status} ${secondRedeemed.body}`);
  jar.apply(secondRedeemed.headers);
  await readPage();
  const firstRedeemed = await redeem(firstTicket.flowId, firstTicket.ticketId, jar.header());
  assert.equal(firstRedeemed.status, 204, `first redemption refused: ${firstRedeemed.status} ${firstRedeemed.body}`);
  jar.apply(firstRedeemed.headers);
  await readPage();
});
