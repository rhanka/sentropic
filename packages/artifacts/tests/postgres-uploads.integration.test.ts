/**
 * Upload page retrieval on the reference Postgres uploads adapter: a file
 * staged through a browser page must keep its pageSessionId, because
 * `artifacts_list_assets {pageSessionId}` and the page « Review files » list
 * filter staged files on it. The memory double runs the same scenario
 * (parity). Runs only under `make test-artifacts-integration` (needs DATABASE_URL).
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import {
  createPostgresUploadPageStore,
  createPostgresUploadSessionStore,
} from '../src/adapters/postgres-uploads.js';
import { createMemoryUploadSessionStore, isStagedPathTaken, type UploadSessionStore } from '../src/server/uploads.js';
import { createMemoryUploadPageStore, type UploadPageStore } from '../src/server/upload-page.js';

const DATABASE_URL = process.env['DATABASE_URL'];
if (DATABASE_URL === undefined || DATABASE_URL.length === 0) {
  throw new Error('postgres uploads proof needs DATABASE_URL (make test-artifacts-integration)');
}

const SCOPE = 'scope-uploads-pg';
const OWNER = 'owner-1';
const ARTIFACT = '22222222-2222-4222-8222-222222222222';
const PAGE = '33333333-3333-4333-8333-333333333333';
const PAGE_UPLOAD = '44444444-4444-4444-8444-444444444444';
const AGENT_UPLOAD = '55555555-5555-4555-8555-555555555555';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const CREATED = '2026-12-04T08:00:00.000Z';
const pool = new Pool({ connectionString: DATABASE_URL });
const migration = (name: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', name), 'utf8');

beforeAll(async () => {
  await pool.query('DROP SCHEMA IF EXISTS artifacts CASCADE');
  for (const name of ['0001_artifacts.sql', '0007_uploads.sql', '0009_upload_pages.sql']) {
    await pool.query(migration(name));
  }
  await pool.query(`INSERT INTO artifacts.storage_scopes (id, org_id) VALUES ($1, 'org-1')`, [SCOPE]);
  await pool.query(`INSERT INTO artifacts.artifacts (id, storage_scope_id, owner_id, binding_name)
    VALUES ($1, $2, $3, 'site')`, [ARTIFACT, SCOPE, OWNER]);
});

afterAll(async () => {
  await pool.query('DROP SCHEMA IF EXISTS artifacts CASCADE');
  await pool.end();
});

/** Stage one file through a page and one through the agent channel, as the upload service does. */
async function stageThroughPage(sessions: UploadSessionStore, pages: UploadPageStore): Promise<void> {
  await pages.create({ pageSessionId: PAGE, artifactId: ARTIFACT, storageScopeId: SCOPE, ownerId: OWNER,
    tokenHash: 'hash', state: 'exchanged', maxFiles: 4, createdAt: CREATED,
    expiresAt: '2026-12-04T08:20:00.000Z', exchangedAt: CREATED });
  for (const [uploadId, path, pageSessionId] of [
    [PAGE_UPLOAD, 'page.png', PAGE], [AGENT_UPLOAD, 'agent.png', undefined]] as const) {
    const page = pageSessionId === undefined ? {} : { pageSessionId };
    await sessions.create({ uploadId, artifactId: ARTIFACT, storageScopeId: SCOPE, ownerId: OWNER,
      mimeType: 'image/png', maxSize: 1024, state: 'open', expiresAt: '2026-12-05T08:00:00.000Z',
      createdAt: CREATED, ...page });
    await sessions.recordStagedFile({ uploadId, artifactId: ARTIFACT, path, mimeType: 'image/png',
      digest: DIGEST, size: 10, createdAt: CREATED, ...page });
    await sessions.markCommitted(uploadId);
  }
}

async function expectPageRetrieval(sessions: UploadSessionStore): Promise<void> {
  // Same predicate as the list_assets staged branch (src/http.ts).
  const listed = (await sessions.listStagedFiles(ARTIFACT))
    .filter((entry) => entry.pageSessionId === PAGE);
  expect(listed.map((entry) => ({ uploadId: entry.uploadId, path: entry.path,
    pageSessionId: entry.pageSessionId }))).toEqual([
    { uploadId: PAGE_UPLOAD, path: 'page.png', pageSessionId: PAGE }]);
  expect((await sessions.getStagedFile(PAGE_UPLOAD))?.pageSessionId).toBe(PAGE);
  expect(await sessions.getStagedFile(AGENT_UPLOAD)).not.toHaveProperty('pageSessionId');
  const expired = await sessions.listExpiredStaged(new Date('2026-12-06T08:00:00.000Z'), 60_000);
  expect(expired.find((entry) => entry.uploadId === PAGE_UPLOAD)?.pageSessionId).toBe(PAGE);
  expect(expired.find((entry) => entry.uploadId === AGENT_UPLOAD)).not.toHaveProperty('pageSessionId');
}

describe('upload page retrieval of staged files', () => {
  it('returns the pageSessionId of files staged through a page on Postgres', async () => {
    await stageThroughPage(createPostgresUploadSessionStore(pool), createPostgresUploadPageStore(pool));
    await expectPageRetrieval(createPostgresUploadSessionStore(pool));
  });

  it('names a path that is already staged on Postgres, and leaves the upload open', async () => {
    const sessions = createPostgresUploadSessionStore(pool);
    const uploadId = '66666666-6666-4666-8666-666666666666';
    await sessions.create({ uploadId, artifactId: ARTIFACT, storageScopeId: SCOPE, ownerId: OWNER,
      mimeType: 'image/png', maxSize: 1024, state: 'open', expiresAt: '2026-12-05T08:00:00.000Z', createdAt: CREATED });
    const record = { uploadId, artifactId: ARTIFACT, mimeType: 'image/png', digest: DIGEST, size: 10, createdAt: CREATED };
    const refused = await sessions.recordStagedFile({ ...record, path: 'page.png' }).catch((error: unknown) => error);
    expect(isStagedPathTaken(refused)).toBe(true);
    expect((await sessions.get(uploadId))?.state).toBe('open');
    await sessions.recordStagedFile({ ...record, path: 'other.png' });
    expect((await sessions.getStagedFile(uploadId))?.path).toBe('other.png');
  });

  it('keeps the same behavior on the memory double', async () => {
    const sessions = createMemoryUploadSessionStore();
    await stageThroughPage(sessions, createMemoryUploadPageStore());
    await expectPageRetrieval(sessions);
  });
});
