/**
 * E3 — `createPostgresExecutorDeletionClaimStore` had no coverage at all, so
 * the withdrawal's pool self-deadlock and its transaction-spanning blob I/O
 * could not fail a test. These cases pin the contract it relies on: one short
 * transaction per claim, a reference store on that same client, a claim no
 * other connection observes before the commit, and a rollback with no residue.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { createPostgresArtifactStore } from '../src/adapters/postgres.js';
import { createPostgresCommitExecutor } from '../src/adapters/postgres-commit.js';
import { createPostgresExecutorDeletionClaimStore } from '../src/server/gc.js';

const DATABASE_URL = process.env['DATABASE_URL'];
if (DATABASE_URL === undefined || DATABASE_URL.length === 0) {
  throw new Error('deletion-claim integration needs DATABASE_URL (make test-artifacts-integration)');
}

const MIGRATIONS = ['0001_artifacts.sql', '0002_lifecycle.sql', '0003_coordinator.sql',
  '0004_terminal_controls.sql', '0005_metadata.sql', '0006_sharing.sql', '0007_uploads.sql',
  '0008_reader_consent.sql', '0009_upload_pages.sql', '0010_git_bindings.sql',
  '0011_live_drafts.sql', '0012_git_attach_intents.sql', '0013_live_invitations.sql',
  '0014_db_blob_placement.sql', '0015_stage_blob_intents.sql']
  .map((name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations', name), 'utf8'));

/** A digest no other case touches, so the shared schema stays independent. */
const digestOf = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;

beforeAll(async () => {
  const setup = new Pool({ connectionString: DATABASE_URL });
  await setup.query('DROP SCHEMA IF EXISTS artifacts CASCADE');
  for (const sql of MIGRATIONS) await setup.query(sql);
  await setup.end();
});

afterAll(async () => {
  const setup = new Pool({ connectionString: DATABASE_URL });
  await setup.query('DROP SCHEMA IF EXISTS artifacts CASCADE');
  await setup.end();
});

function claimStore(pool: Pool) {
  return createPostgresExecutorDeletionClaimStore(createPostgresCommitExecutor(pool),
    (client) => createPostgresArtifactStore(client as unknown as Pool));
}

async function claimRows(pool: Pool, digest: string): Promise<number> {
  const { rows } = await pool.query<{ total: string }>(
    `SELECT COUNT(*) AS total FROM artifacts.object_intents
     WHERE kind = 'delete-blob' AND state = 'pending' AND payload->>'digest' = $1`, [digest]);
  return Number(rows[0]?.total ?? 0);
}

describe('postgres executor deletion claims', () => {
  it('keeps a claim invisible to other connections until its transaction commits', async () => {
    const pool = new Pool({ connectionString: DATABASE_URL });
    try {
      const store = claimStore(pool);
      const digest = digestOf('a1');
      const inside = await store.withDigestLock(digest, async (locked) => {
        expect(await locked.isClaimed(digest)).toBe(false);
        await locked.claim(digest, 'case-commit');
        return { claimed: await locked.isClaimed(digest), outside: await claimRows(pool, digest) };
      });
      expect(inside).toEqual({ claimed: true, outside: 0 });
      expect(await store.isClaimed(digest)).toBe(true);
      expect(await claimRows(pool, digest)).toBe(1);
      await store.releaseClaim(digest);
      expect(await store.isClaimed(digest)).toBe(false);
      expect(await claimRows(pool, digest)).toBe(0);
    } finally { await pool.end(); }
  });

  it('serves reference reads and the unpin on the transaction that holds the lock', async () => {
    const pool = new Pool({ connectionString: DATABASE_URL });
    const separate = new Pool({ connectionString: DATABASE_URL });
    try {
      const digest = digestOf('b2');
      await pool.query(`INSERT INTO artifacts.blob_pins (digest, reason) VALUES ($1, 'legal-hold')`,
        [digest]);
      const store = claimStore(pool);
      const observed = await store.withDigestLock(digest, async (locked) => {
        expect(locked.refs, 'the lock must expose its own reference store').toBeDefined();
        const held = await locked.refs!.isPinned(digest);
        await locked.refs!.unpin(digest, 'legal-hold');
        return { held, dropped: await locked.refs!.isPinned(digest),
          outside: (await separate.query<{ found: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM artifacts.blob_pins WHERE digest = $1) AS found`, [digest])).rows[0]?.found };
      });
      // The unpin is the transaction's: visible inside, invisible outside until commit.
      expect(observed).toEqual({ held: true, dropped: false, outside: true });
      const { rows } = await separate.query<{ found: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM artifacts.blob_pins WHERE digest = $1) AS found`, [digest]);
      expect(rows[0]?.found).toBe(false);
    } finally { await pool.end(); await separate.end(); }
  });

  it('never leases a second connection while the lock is held', async () => {
    // A single-connection pool: any reference read routed through the pool
    // would wait for a connection the lock already holds and time out.
    const pool = new Pool({ connectionString: DATABASE_URL, max: 1,
      connectionTimeoutMillis: 250 });
    try {
      const store = claimStore(pool);
      const digest = digestOf('c3');
      const counts = await store.withDigestLock(digest, async (locked) => {
        await locked.claim(digest, 'case-lease');
        return { refs: await locked.refs!.count(digest), pinned: await locked.refs!.isPinned(digest),
          claimed: await locked.isClaimed(digest) };
      });
      expect(counts).toEqual({ refs: 0, pinned: false, claimed: true });
      await store.releaseClaim(digest);
      expect(await store.isClaimed(digest)).toBe(false);
    } finally { await pool.end(); }
  });

  it('rolls a failed action back without leaking the lease', async () => {
    const pool = new Pool({ connectionString: DATABASE_URL, max: 1,
      connectionTimeoutMillis: 250 });
    try {
      const store = claimStore(pool);
      const digest = digestOf('d4');
      await expect(store.withDigestLock(digest, async (locked) => {
        await locked.claim(digest, 'case-rollback');
        throw new Error('withdrawal aborted');
      })).rejects.toThrow(/withdrawal aborted/);
      expect(await claimRows(pool, digest)).toBe(0);
      // The lease came back: the same one-connection pool serves the next claim.
      await store.claim(digest, 'case-after-rollback');
      expect(await store.isClaimed(digest)).toBe(true);
      await store.releaseClaim(digest);
    } finally { await pool.end(); }
  });

  it('refuses a duplicate claim and an acknowledgement nobody holds', async () => {
    const pool = new Pool({ connectionString: DATABASE_URL });
    try {
      const store = claimStore(pool);
      const digest = digestOf('e5');
      await store.claim(digest, 'first');
      await expect(store.claim(digest, 'second')).rejects.toThrow(/already claimed/);
      await store.releaseClaim(digest);
      await expect(store.releaseClaim(digest)).rejects.toThrow(/not claimed/);
    } finally { await pool.end(); }
  });
});
