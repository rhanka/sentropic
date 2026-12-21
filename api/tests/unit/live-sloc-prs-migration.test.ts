import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { liveGitSlocPrs } from '../../src/db/control-schema';

const sqlPath = resolve(process.cwd(), 'drizzle/control/0027_live_git_sloc_prs.sql');
const journalPath = resolve(process.cwd(), 'drizzle/control/meta/_journal.json');

describe('SLOC-7b live_git_sloc_prs migration', () => {
  it('applies_live_git_sloc_prs_migration_and_nullable_by_class_constraint', () => {
    const ddl = readFileSync(sqlPath, 'utf8');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_prs"');
    expect(ddl).toContain('"by_class" jsonb,');
    expect(ddl).not.toContain('"by_class" jsonb NOT NULL');
    expect(ddl).toContain('live_git_sloc_prs_state_idx');
    expect(ddl).not.toMatch(/\bREFERENCES\b/iu);
    expect(liveGitSlocPrs).toBeDefined();
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: Array<{ tag: string }> };
    expect(journal.entries.some((entry) => entry.tag === '0027_live_git_sloc_prs')).toBe(true);
  });
});
