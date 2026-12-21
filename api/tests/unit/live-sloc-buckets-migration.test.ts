import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { liveGitSlocBuckets, liveGitSlocCommits, liveGitSlocWatermarks } from '../../src/db/control-schema';

const sqlPath = resolve(process.cwd(), 'drizzle/control/0026_live_git_sloc_buckets.sql');
const journalPath = resolve(process.cwd(), 'drizzle/control/meta/_journal.json');

describe('SLOC-7a live_git_sloc buckets migration', () => {
  it('applies_live_git_sloc_commits_buckets_and_watermarks_migration_without_cross_namespace_fks', () => {
    const ddl = readFileSync(sqlPath, 'utf8');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_commits"');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_buckets"');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_watermarks"');
    expect(ddl).not.toMatch(/\bREFERENCES\b/iu);
    expect(liveGitSlocCommits).toBeDefined();
    expect(liveGitSlocBuckets).toBeDefined();
    expect(liveGitSlocWatermarks).toBeDefined();
  });

  it('control_drizzle_journal_registers_sloc_buckets_migration', () => {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: Array<{ tag: string }> };
    expect(journal.entries.some((entry) => entry.tag === '0026_live_git_sloc_buckets')).toBe(true);
  });
});
