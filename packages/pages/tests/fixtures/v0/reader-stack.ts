import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { createPostgresArtifactStore } from '@sentropic/artifacts/adapters/postgres';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import pg from 'pg';
import type { Page } from 'playwright-core';
import { createPagesServer } from '../../../server/app.ts';
import { createCommentsPgDriver } from '../../../server/comments/driver.ts';
import { applyCommentsMigrations } from '../../../server/comments/migrate.ts';
import { deployEntries } from '../../../server/v1/migrations/deploy.ts';
import { buildInstallScript } from '../../../server/v1/migrations/runner.ts';
import type { PublicPagesOptions } from '../../../server/v1/public-pages.ts';
import { importEmptyPreprod } from './empty-import.ts';
import { startFakeIdp } from './oidc.ts';
import { client, signIn, site } from './server-http.ts';
import { startStorage } from './storage-http.ts';

/**
 * Full v1 stack for reader browser tests: the real server with comments on,
 * a fresh PostgreSQL database, storage and OIDC. Chromium reaches it through
 * openPagesBrowser, which maps the site and every artifact origin to it.
 */
export async function startReaderStack(t: TestContext, database: string, options: Record<string, string> = {}) {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, 'Run test-pages-db');
  const { Pool } = createRequire(new URL('../../../server/comments/package.json', import.meta.url).href)('pg') as typeof pg;
  const admin = new Pool({ connectionString: databaseUrl });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const dbUrl = new URL('/' + database, databaseUrl).href;
  const db = new Pool({ connectionString: dbUrl });
  t.after(() => db.end());
  const importEnv = await installFormerMigrations(db, dbUrl);
  await db.query(buildInstallScript('pages_app', deployEntries));
  return { db, ...await startPagesStack(t, dbUrl, { ...importEnv, ...options }) };
}

/** The published versions of a stack, read as the server reads them. */
export const contentOf = (db: pg.Pool, endpoint: string) => ({ publication: createPostgresArtifactStore(db), blobs: createS3BlobStore({ bucket: 'pages',
  client: new S3Client({ endpoint, region: 'test', forcePathStyle: true, credentials: { accessKeyId: 'reader', secretAccessKey: 'reader-secret' } }) }) }) as unknown as
  PublicPagesOptions['content'];

/** The migrations that the live databases got before a release applied any, and an empty import. */
export async function installFormerMigrations(db: pg.Pool, databaseUrl: string) {
  const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
    ({ filename, sql: readFileSync(new URL(`../../../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
  await db.query(entries[0].sql);
  await db.query(buildInstallScript('pages_app', entries));
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  return importEmptyPreprod(db);
}

/** The real server on a prepared database, with its own storage and OIDC. */
export async function startPagesStack(t: TestContext, databaseUrl: string, options: Record<string, string>) {
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const env = {
    PUBLIC_URL: site, PAGES_RAW_BASE: new URL(site).host, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
    DATABASE_URL: databaseUrl, COMMENTS_CURSOR_KEY: '03'.repeat(32), ...options,
  };
  const server = createPagesServer({ env: { ...env } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const sign = (sub: string, name = sub) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name, email: `${sub}@example.test` } }));
  return { call, port: address.port, sign, idp, storage, env };
}

/** Reader route statuses and console lines, for assertion messages. */
export function watchReader(page: Page) {
  const log: string[] = [];
  page.context().on('response', (response) => {
    const { host, pathname } = new URL(response.url());
    if (/reader|index\.html/.test(pathname)) log.push(`${response.status()} ${host.split('.')[0].slice(0, 8)}${pathname}`);
  });
  page.on('console', (message) => log.push(`console ${message.type()}: ${message.text()}`));
  return log;
}
