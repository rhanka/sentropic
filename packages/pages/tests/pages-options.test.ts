import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { createPagesServer, createPagesService, parsePagesOptions } from '../server/app.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

const legacy = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://issuer.test',
  SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  S3_ENDPOINT: 'http://storage.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
  S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'writer-secret',
  S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'reader-secret',
};
const artifacts = {
  ...legacy, PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', COMMENTS_CURSOR_KEY: '03'.repeat(32),
  DATABASE_URL: 'postgres://user:private-value@localhost/pages', PAGES_SESSION_DATABASE_URL: 'postgresql://localhost/sessions',
  PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: randomUUID(),
  PAGES_V1_S3_ENDPOINT: 'http://storage.test', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
  PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
  PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
};

function redacted(message: string) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    assert.equal('input' in error || 'cause' in error, false);
    assert.doesNotMatch(inspect(error, { showHidden: true }), /private-value/);
    return true;
  };
}

function invalid(env: Record<string, string>, name: string, value = 'private-value') {
  assert.throws(() => parsePagesOptions({ ...env, [name]: value }), redacted(name));
}

test('every required or constrained option reports only its own name', () => {
  for (const name of ['PUBLIC_URL', 'PAGES_RAW_BASE', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'SESSION_TTL_HOURS',
    'PAGES_ARTIFACTS', 'READER_TICKET_HMAC_KEY', 'SESSION_ENCRYPTION_KEY', 'PREVIOUS_SESSION_ENCRYPTION_KEY']) invalid(legacy, name);
  for (const name of ['PAGES_MAX_PAGES_PER_USER', 'PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 'PAGES_LOOKUP_ATTEMPTS_PER_HOUR']) {
    invalid(legacy, name);
    invalid(artifacts, name);
  }
  for (const name of ['PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID', 'COMMENTS_CURSOR_KEY']) invalid(artifacts, name);
  for (const name of Object.keys(artifacts)) {
    if (name.startsWith('S3_')) invalid(legacy, name, '');
    if (name.startsWith('PAGES_V1_S3_')) invalid(artifacts, name, '');
  }
  invalid(legacy, 'S3_BUCKET', 'private-value/bucket');
  invalid(legacy, 'S3_PREFIX', '///');
  invalid(artifacts, 'DATABASE_URL', '');
  invalid({ ...artifacts, DATABASE_URL: 'bad', SESSION_ENCRYPTION_KEY: 'bad' }, 'READER_TICKET_HMAC_KEY');
});

test('endpoints and database URLs are checked before any adapter starts', () => {
  for (const name of ['PAGES_MCP_ISSUER', 'PAGES_MCP_RESOURCE', 'PAGES_MCP_JWKS_URI', 'S3_ENDPOINT', 'PAGES_V1_S3_ENDPOINT']) {
    const env = name === 'S3_ENDPOINT' ? legacy : artifacts;
    for (const value of ['private-value', 'https://private-value@[bad', 'https://user:private-value@host', 'ftp://private-value']) {
      invalid(env, name, value);
    }
    if (name.startsWith('PAGES_MCP_')) invalid({ ...env, PAGES_ARTIFACTS: 'readonly' }, name, 'http://private-value.test');
  }
  for (const name of ['DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL']) {
    for (const value of ['private-value', 'postgres://private-value@[bad', 'https://private-value', 'postgres://private-value:%ZZ@db/app']) {
      invalid(name === 'PAGES_V0_COMMENTS_DATABASE_URL' ? legacy : artifacts, name, value);
    }
  }
  const parsed = parsePagesOptions({ ...artifacts, ADMIN_EMAILS: 'owner@example.test', PAGES_ARTIFACTS_BROWSER_UPLOAD: 'off',
    PAGES_MCP_ISSUER: 'http://127.0.0.1:8080', PAGES_MCP_RESOURCE: 'https://pages.test/mcp', PAGES_MCP_JWKS_URI: 'https://issuer.test/keys' });
  assert.equal(parsed.artifacts?.browserUpload, false);
  assert.equal(parsed.sessionOptions.adminEmails, 'owner@example.test');
  assert.equal(parsed.comments.PAGES_COMMENTS, 'on');
  assert.equal(parsed.followSending, true, 'the sending is on by default');
  assert.equal(parsePagesOptions({ ...artifacts, PAGES_FOLLOW_SENDING: 'off' }).followSending, false,
    'the operator switch turns the whole sending off');
  assert.equal(parsed.confirmLinks, false, 'a click opens a link unless the operator asks for a question');
  assert.equal(parsePagesOptions({ ...artifacts, PAGES_CONFIRM_LINKS: 'on' }).confirmLinks, true);
});

test('a separate public domain requires a reporting address and must match the tier', () => {
  const separate = { ...artifacts, PAGES_PUBLIC_BASE: 'preprod.pages-sent-tech.ca' };
  const contact = 'reports+pages@example.test';
  assert.throws(() => parsePagesOptions(separate), redacted('PAGES_REPORT_CONTACT'));
  for (const value of ['private-value', 'a..b@example.test', 'a@-example.test', 'a@example.test, b@example.test', 'a\r\nb@example.test']) {
    invalid(separate, 'PAGES_REPORT_CONTACT', value);
  }
  invalid(separate, 'PAGES_PUBLIC_BASE', 'pages-sent-tech.ca');
  invalid(legacy, 'PAGES_PUBLIC_BASE', 'preprod.pages-sent-tech.ca');
  const configured = parsePagesOptions({ ...separate, PAGES_REPORT_CONTACT: contact });
  assert.equal(configured.separateBase, separate.PAGES_PUBLIC_BASE);
  assert.equal(configured.reportContact, contact);
  assert.equal(parsePagesOptions({ ...artifacts, PAGES_PUBLIC_BASE: rawBase }).separateBase, undefined);
});

test('only a configured instance domain host can enable own domains', () => {
  const enabled = { ...artifacts, PAGES_PUBLIC_BASE: rawBase, PAGES_OWN_DOMAINS: 'pages-domains-preprod' };
  const policy = { refusedDomains: ['reserved.test'], accepts: () => false };
  assert.throws(() => parsePagesOptions(enabled), redacted('PAGES_OWN_DOMAINS'));
  assert.throws(() => parsePagesOptions(artifacts, policy), redacted('PAGES_OWN_DOMAINS'));
  assert.throws(() => parsePagesOptions({ ...enabled, PAGES_PUBLIC_BASE: undefined }, policy), redacted('PAGES_OWN_DOMAINS'));
  assert.throws(() => parsePagesOptions({ ...enabled, PAGES_OWN_DOMAINS: 'invalid/name' }, policy), redacted('PAGES_OWN_DOMAINS'));
  const options = parsePagesOptions(enabled, policy);
  assert.equal(options.ownDomainsNamespace, 'pages-domains-preprod');
  assert.equal(options.ownDomainPolicy, policy);
});

test('a late construction failure closes comments, session and artifact pools, clients and sweep timer', (t) => {
  const options = parsePagesOptions(artifacts);
  const end = t.mock.method(pg.Pool.prototype, 'end');
  t.mock.method(pg.Pool.prototype, 'connect', async () => { throw new Error('offline'); });
  const destroy = t.mock.method(S3Client.prototype, 'destroy');
  const intervals = t.mock.method(globalThis, 'setInterval');
  const clear = t.mock.method(globalThis, 'clearInterval');
  const logs: string[] = [];
  assert.throws(() => createPagesService({
    ...options, get mcp(): never { throw new TypeError('private-value', { cause: 'private-value' }); },
  }, { log: line => logs.push(line) }), redacted('Pages service construction failed'));
  assert.equal(new Set(end.mock.calls.map(call => call.this)).size, 3);
  assert.equal(new Set(destroy.mock.calls.map(call => call.this)).size, 2);
  const sweep = intervals.mock.calls.find(call => call.arguments[1] === 60_000);
  assert.ok(sweep?.result);
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === sweep.result));
  assert.doesNotMatch(logs.join('\n'), /private-value/);
});

test('failure inside artifact construction releases both S3 clients and the pool', (t) => {
  const options = parsePagesOptions(artifacts);
  const end = t.mock.method(pg.Pool.prototype, 'end');
  const destroy = t.mock.method(S3Client.prototype, 'destroy');
  t.mock.method(globalThis, 'setInterval', () => { throw new Error('private-value'); });
  assert.throws(() => createPagesService(options), redacted('Pages service construction failed'));
  assert.equal(end.mock.callCount(), 1);
  assert.equal(destroy.mock.callCount(), 2);
});

test('close waits for an active readiness probe before releasing real artifact resources', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const query = t.mock.method(pg.Pool.prototype, 'query', async () => {
    await gate;
    return { rowCount: 1 };
  });
  const end = t.mock.method(pg.Pool.prototype, 'end');
  const destroy = t.mock.method(S3Client.prototype, 'destroy');
  const clear = t.mock.method(globalThis, 'clearInterval');
  const service = createPagesService(parsePagesOptions({ ...artifacts, PAGES_COMMENTS: 'off' }));
  const ready = service.ready();
  const closing = service.close();
  assert.equal(service.close(), closing);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(query.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 0);
  assert.equal(destroy.mock.callCount(), 0);
  release();
  assert.equal(await ready, false);
  await closing;
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 2);
  assert.equal(destroy.mock.callCount(), 2);
});

test('standalone catches a rejected shutdown without printing the cause', async (t) => {
  const log = t.mock.method(console, 'error', () => undefined);
  const server = createPagesServer({ env: { ...artifacts, PAGES_COMMENTS: 'off' } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const end: (this: pg.Pool) => Promise<void> = pg.Pool.prototype.end;
  t.mock.method(pg.Pool.prototype, 'end', function (this: pg.Pool) {
    void end.call(this);
    throw new Error('private-value');
  }, { times: 1 });
  const closed = once(server, 'close');
  server.close();
  await closed;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['Pages shutdown failed']]);
});
