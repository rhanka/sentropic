import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';

const controlDir = resolve(process.cwd(), 'drizzle/control');
const read = (tag: string) => readFileSync(resolve(controlDir, `${tag}.sql`), 'utf8');

// Executes the real SLOC control DDL (0026+0027+0028) against the test database and
// asserts the resulting catalog state, so schema/migration drift cannot pass silently.
describe('SLOC control migrations execute and match the catalog', () => {
  beforeAll(async () => {
    await db.execute(sql`CREATE SCHEMA IF NOT EXISTS control`);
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
    await db.execute(sql`DROP TABLE IF EXISTS control.live_git_sloc_commits`);
    await db.execute(sql`DROP TABLE IF EXISTS control.live_git_sloc_buckets`);
    await db.execute(sql`DROP TABLE IF EXISTS control.live_git_sloc_watermarks`);
    await db.execute(sql`DROP TABLE IF EXISTS control.live_git_sloc_prs`);
    await db.execute(sql`DROP TABLE IF EXISTS control.live_git_sloc_generations`);
  });

  it('creates_all_five_sloc_tables_without_cross_namespace_fks', async () => {
    const { rows } = await db.execute(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'control' AND table_name LIKE 'live_git_sloc_%' ORDER BY table_name`);
    expect(rows.map((r) => r.table_name)).toEqual([
      'live_git_sloc_buckets', 'live_git_sloc_commits', 'live_git_sloc_generations',
      'live_git_sloc_prs', 'live_git_sloc_watermarks',
    ]);
    const { rows: fks } = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM information_schema.table_constraints
      WHERE constraint_schema = 'control' AND constraint_type = 'FOREIGN KEY'
        AND table_name LIKE 'live_git_sloc_%'`);
    expect(fks[0]?.n).toBe(0);
  });

  it('prs_state_index_matches_declared_direction_updated_at_desc_pr_number_asc', async () => {
    const { rows } = await db.execute(sql`
      SELECT a.attname AS column_name, i.indoption[a.attnum - 1] AS option
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
      WHERE n.nspname = 'control' AND c.relname = 'live_git_sloc_prs'
        AND i.indexrelid = 'control.live_git_sloc_prs_state_idx'::regclass
      ORDER BY array_position(i.indkey, a.attnum)`);
    const directions = Object.fromEntries(rows.map((r) => [r.column_name, Number(r.option) & 1]));
    // indoption bit 0 (1) = DESC. tenant/clone/generation/state ascending, updated_at DESC, pr_number ASC.
    expect(directions).toMatchObject({ tenant_id: 0, clone_id: 0, generation_id: 0, state: 0, updated_at: 1, pr_number: 0 });
  });

  it('generations_table_enforces_unique_write_sequence_per_clone', async () => {
    await db.execute(sql`INSERT INTO control.live_git_sloc_generations
      (tenant_id, clone_id, rules_version, generation_id, seq) VALUES
      ('t-mig', 'clone:mig', 'sloc-rules/1', 'gen:aaaaaaaaaaaaaaaaaaaa', 1)`);
    await expect(db.execute(sql`INSERT INTO control.live_git_sloc_generations
      (tenant_id, clone_id, rules_version, generation_id, seq) VALUES
      ('t-mig', 'clone:mig', 'sloc-rules/1', 'gen:bbbbbbbbbbbbbbbbbbbb', 1)`))
      .rejects.toThrow(/duplicate key|unique/i);
    await db.execute(sql`DELETE FROM control.live_git_sloc_generations WHERE tenant_id = 't-mig'`);
  });
});
