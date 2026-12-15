import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { db } from '../../../src/db/client';

it('existing_families_are_ordinary_with_null_revisions', async () => {
  const migration = readFileSync(new URL(
    '../../../drizzle/control/20261215092329_oauth_refresh_family_policy.sql', import.meta.url,
  ), 'utf8');

  await db.transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE oauth_refresh_tokens (
      id text PRIMARY KEY, family_id text NOT NULL REFERENCES oauth_refresh_tokens(id),
      generation integer NOT NULL
    ) ON COMMIT DROP`);
    await tx.execute(sql`INSERT INTO oauth_refresh_tokens VALUES ('anchor', 'anchor', 0), ('child', 'anchor', 1)`);
    await tx.execute(sql.raw(migration));

    const { rows } = await tx.execute(sql`SELECT id, family_id, generation, policy_class,
      policy_revision_at_issue, policy_revision_applied FROM oauth_refresh_tokens ORDER BY generation`);
    expect(rows).toEqual([
      { id: 'anchor', family_id: 'anchor', generation: 0, policy_class: 'ordinary',
        policy_revision_at_issue: null, policy_revision_applied: null },
      { id: 'child', family_id: 'anchor', generation: 1, policy_class: 'ordinary',
        policy_revision_at_issue: null, policy_revision_applied: null },
    ]);
  });
});
