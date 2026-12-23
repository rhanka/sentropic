import type {
  DossierReturnRegisterInput,
  DossierReturnRegisterResult,
  DossierReturnSqlRunner,
} from './contracts.js';
import { loadRegistration } from './store-rows.js';

export const runRegisterMutation = (input: {
  readonly runner: DossierReturnSqlRunner;
  readonly ownerPrincipalId: string;
  readonly parsed: DossierReturnRegisterInput;
  readonly fingerprint: string;
  readonly nowIso: string;
  readonly closeAfter: string;
  readonly mintId: (kind: 'registration' | 'mailbox') => string;
}): Promise<DossierReturnRegisterResult> => {
  const { runner: r, ownerPrincipalId, parsed, fingerprint, nowIso, closeAfter, mintId } = input;
  return r.run(false, async (s) => {
    await s.execute({
      text: `INSERT INTO ${r.table('cm_dossier_mailboxes')} ("owner_principal_id","relay","mailbox_id","created_at")
        VALUES ($1,$2,$3,$4) ON CONFLICT ("owner_principal_id","relay") DO NOTHING`,
      values: [ownerPrincipalId, parsed.relay, mintId('mailbox'), nowIso],
    });
    const mbRow = (await s.execute({
      text: `SELECT "mailbox_id" FROM ${r.table('cm_dossier_mailboxes')} WHERE "owner_principal_id"=$1 AND "relay"=$2`,
      values: [ownerPrincipalId, parsed.relay],
    })).rows[0];
    const mailboxId = String(mbRow!['mailbox_id']);

    const existing = (await s.execute({
      text: `SELECT "registration_id","open" FROM ${r.table('cm_dossier_registrations')}
        WHERE "owner_principal_id"=$1 AND "artifact_id"=$2 AND "relay"=$3`,
      values: [ownerPrincipalId, parsed.artifactId, parsed.relay],
    })).rows[0];

    if (existing) {
      const regId = String(existing['registration_id']);
      const relRow = (await s.execute({
        text: `SELECT "payload_fingerprint" FROM ${r.table('cm_dossier_registration_releases')}
          WHERE "registration_id"=$1 AND "release_id"=$2`,
        values: [regId, parsed.releaseId],
      })).rows[0];
      if (relRow) {
        if (String(relRow['payload_fingerprint']) !== fingerprint) {
          return { ok: false, reason: 'idempotency_conflict' };
        }
        return { ok: true, outcome: 'idempotent_replay', registration: (await loadRegistration(r, s, regId))! };
      }
      if (Number(existing['open']) !== 1) return { ok: false, reason: 'registration_closed' };
      await s.execute({
        text: `INSERT INTO ${r.table('cm_dossier_registration_releases')}
          ("registration_id","release_id","document_digest","published_at","questions_json","payload_fingerprint")
          VALUES ($1,$2,$3,$4,$5,$6)`,
        values: [regId, parsed.releaseId, parsed.documentDigest, parsed.publishedAt, JSON.stringify(parsed.questions), fingerprint],
      });
      await s.execute({
        text: `UPDATE ${r.table('cm_dossier_registrations')}
          SET "current_release_id"=$2,"requester_instance"=$3,"requester_session_id"=$4,"updated_at"=$5
          WHERE "registration_id"=$1`,
        values: [regId, parsed.releaseId, parsed.requester.instance, parsed.requester.h2aSessionId, nowIso],
      });
      return { ok: true, outcome: 'republished', registration: (await loadRegistration(r, s, regId))! };
    }

    const registrationId = mintId('registration');
    await s.execute({
      text: `INSERT INTO ${r.table('cm_dossier_registrations')}
        ("registration_id","owner_principal_id","artifact_id","federation","workspace_id","relay","mailbox_id",
         "requester_instance","requester_session_id","allowed_responders","current_release_id",
         "other_comments","open","created_at","updated_at","close_after","closed_at")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'owner',$10,0,1,$11,$11,$12,NULL)`,
      values: [registrationId, ownerPrincipalId, parsed.artifactId, parsed.federation, parsed.workspaceId,
        parsed.relay, mailboxId, parsed.requester.instance, parsed.requester.h2aSessionId,
        parsed.releaseId, nowIso, closeAfter],
    });
    await s.execute({
      text: `INSERT INTO ${r.table('cm_dossier_registration_releases')}
        ("registration_id","release_id","document_digest","published_at","questions_json","payload_fingerprint")
        VALUES ($1,$2,$3,$4,$5,$6)`,
      values: [registrationId, parsed.releaseId, parsed.documentDigest, parsed.publishedAt, JSON.stringify(parsed.questions), fingerprint],
    });
    return { ok: true, outcome: 'registered', registration: (await loadRegistration(r, s, registrationId))! };
  });
};
