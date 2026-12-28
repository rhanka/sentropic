import { pageIdPattern } from '../../shell/svelte/host.ts';

export function approvedV0Import(env: Record<string, string | undefined>, required = false) {
  const digest = env.PAGES_V0_IMPORT_DIGEST;
  const completionId = env.PAGES_V0_IMPORT_COMPLETION_ID;
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) {
    if (required) throw new Error('PAGES_V0_IMPORT_DIGEST');
    return;
  }
  if (!completionId || !pageIdPattern.test(completionId)) {
    if (required) throw new Error('PAGES_V0_IMPORT_COMPLETION_ID');
    return;
  }
  return { digest, completionId };
}

export type ImportApproval = NonNullable<ReturnType<typeof approvedV0Import>>;

export const approvedImportQuery = `SELECT 1 FROM pages_app.v0_import_completions c
  JOIN pages_app.artifact_policy p USING (storage_scope_id)
  WHERE c.storage_scope_id=$1 AND p.revision=$2 AND c.manifest_digest=$3 AND c.completion_id=$4 AND c.page_count=(
    SELECT count(*) FROM pages_app.v0_imports i WHERE i.storage_scope_id=c.storage_scope_id
  )`;
