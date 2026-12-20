import type {
  DossierReturnQuestion,
  DossierReturnRegistration,
  DossierReturnRelease,
  DossierReturnSqlRunner,
  DossierReturnSqlSession,
} from './contracts.js';

export const loadRegistration = async (
  r: DossierReturnSqlRunner,
  s: DossierReturnSqlSession,
  registrationId: string,
): Promise<DossierReturnRegistration | null> => {
  const row = (await s.execute({
    text: `SELECT * FROM ${r.table('cm_dossier_registrations')} WHERE "registration_id" = $1`,
    values: [registrationId],
  })).rows[0];
  if (!row) return null;
  const relRows = (await s.execute({
    text: `SELECT "release_id","document_digest","published_at","questions_json"
      FROM ${r.table('cm_dossier_registration_releases')}
      WHERE "registration_id" = $1 ORDER BY "published_at" ASC, "release_id" ASC`,
    values: [registrationId],
  })).rows;
  const releases: DossierReturnRelease[] = relRows.map((rel) => ({
    releaseId: String(rel['release_id']),
    documentDigest: String(rel['document_digest']),
    publishedAt: String(rel['published_at']),
    questions: JSON.parse(String(rel['questions_json'])) as DossierReturnQuestion[],
  }));
  return {
    v: 1,
    registrationId: String(row['registration_id']),
    ownerPrincipalId: String(row['owner_principal_id']),
    artifactId: String(row['artifact_id']),
    federation: String(row['federation']),
    workspaceId: String(row['workspace_id']),
    relay: String(row['relay']),
    mailboxId: String(row['mailbox_id']),
    requester: {
      instance: String(row['requester_instance']),
      h2aSessionId: String(row['requester_session_id']),
    },
    allowedResponders: 'owner',
    currentReleaseId: String(row['current_release_id']),
    releases,
    otherComments: Number(row['other_comments']),
    open: Number(row['open']) === 1,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    closeAfter: String(row['close_after']),
    closedAt: row['closed_at'] == null ? null : String(row['closed_at']),
  };
};
