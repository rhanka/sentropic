import { pageIdPattern } from '../../shell/svelte/host.ts';

export function approvedV0Import(env: Record<string, string | undefined>) {
  const digest = env.PAGES_V0_IMPORT_DIGEST;
  const completionId = env.PAGES_V0_IMPORT_COMPLETION_ID;
  if (digest && /^[0-9a-f]{64}$/.test(digest) && completionId && pageIdPattern.test(completionId)) {
    return { digest, completionId };
  }
}

export type ImportApproval = NonNullable<ReturnType<typeof approvedV0Import>>;

export const approvedImportQuery = `SELECT 1 FROM pages_app.v0_import_completions c
  JOIN pages_app.artifact_policy p USING (storage_scope_id)
  WHERE c.storage_scope_id=$1 AND p.revision=$2 AND c.manifest_digest=$3 AND c.completion_id=$4 AND c.page_count=(
    SELECT count(*) FROM pages_app.v0_imports i WHERE i.storage_scope_id=c.storage_scope_id
  )`;
