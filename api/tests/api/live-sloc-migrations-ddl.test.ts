import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';

const controlDir = resolve(process.cwd(), 'drizzle/control');
const SCRATCH = 'sloc_ddl_scratch';
// The DDL files qualify every object with "control". — rewrite the qualifier to the
// isolated scratch schema so this test never touches the shared control schema that
// parallel test files (e.g. hosted-git-sloc-postgres-store.test.ts) rely on.
const read = (tag: string) =>
  readFileSync(resolve(controlDir, `${tag}.sql`), 'utf8').replaceAll('"control".', `"${SCRATCH}".`);

// Executes the real SLOC control DDL (0026+0027+0028) against an isolated scratch schema
// and asserts the resulting catalog state, so schema/migration drift cannot pass silently.
describe('SLOC control migrations execute and match the catalog', () => {
  beforeAll(async () => {
    await db.execute(sql.raw(`DROP SCHEMA IF EXISTS "${SCRATCH}" CASCADE`));
    await db.execute(sql.raw(`CREATE SCHEMA "${SCRATCH}"`));
    for (const tag of ['0026_live_git_sloc_buckets', '0027_live_git_sloc_prs', '0028_live_git_sloc_generations']) {
      await db.transaction(async (tx) => {
        for (const statement of read(tag).split('--> statement-breakpoint')) {
          const trimmed = statement.trim();
          if (trimmed) await tx.execute(sql.raw(trimmed));
        }
      });
    }
  });

  afterAll(async () => {
    await db.execute(sql.raw(`DROP SCHEMA IF EXISTS "${SCRATCH}" CASCADE`));
  });

  it('creates_all_five_sloc_tables_without_cross_namespace_fks', async () => {
    const { rows } = await db.execute(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${SCRATCH} AND table_name LIKE 'live_git_sloc_%' ORDER BY table_name`);
    expect(rows.map((r) => r.table_name)).toEqual([
      'live_git_sloc_buckets', 'live_git_sloc_commits', 'live_git_sloc_generations',
      'live_git_sloc_prs', 'live_git_sloc_watermarks',
    ]);
    const { rows: fks } = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM information_schema.table_constraints
      WHERE constraint_schema = ${SCRATCH} AND constraint_type = 'FOREIGN KEY'
        AND table_name LIKE 'live_git_sloc_%'`);
    expect(fks[0]?.n).toBe(0);
  });

  it('prs_state_index_matches_declared_direction_updated_at_desc_pr_number_asc', async () => {
    const { rows } = await db.execute(sql`
      SELECT a.attname AS column_name, i.indoption[k.ord - 1] AS option
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE n.nspname = ${SCRATCH} AND c.relname = 'live_git_sloc_prs'
        AND i.indexrelid = (${SCRATCH} || '.live_git_sloc_prs_state_idx')::regclass
      ORDER BY k.ord`);
    const directions = Object.fromEntries(rows.map((r) => [r.column_name, Number(r.option) & 1]));
    // indoption bit 0 (1) = DESC. tenant/clone/generation/state ascending, updated_at DESC, pr_number ASC.
    expect(directions).toMatchObject({ tenant_id: 0, clone_id: 0, generation_id: 0, state: 0, updated_at: 1, pr_number: 0 });
  });

  it('generations_table_enforces_unique_write_sequence_per_clone', async () => {
    await db.execute(sql.raw(`INSERT INTO "${SCRATCH}".live_git_sloc_generations
      (tenant_id, clone_id, rules_version, generation_id, seq) VALUES
      ('t-mig', 'clone:mig', 'sloc-rules/1', 'gen:aaaaaaaaaaaaaaaaaaaa', 1)`));
    // Drizzle wraps the PG error: the message is "Failed query: ..." and the PG
    // detail (duplicate key value violates unique constraint) is on error.cause.
    const duplicate = await db.execute(sql.raw(`INSERT INTO "${SCRATCH}".live_git_sloc_generations
      (tenant_id, clone_id, rules_version, generation_id, seq) VALUES
      ('t-mig', 'clone:mig', 'sloc-rules/1', 'gen:bbbbbbbbbbbbbbbbbbbb', 1)`))
      .then(() => null, (e: unknown) => e);
    expect(duplicate).not.toBeNull();
    const err = duplicate as Error & { cause?: Error };
    const detail = `${err.message} ${err.cause?.message ?? ''}`;
    expect(detail).toMatch(/duplicate key|unique constraint/i);
  });
});
