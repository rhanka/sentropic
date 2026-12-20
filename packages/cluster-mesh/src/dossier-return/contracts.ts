/** Configurable design default (NOT an owner decision): 14 days max retention. */
export const DEFAULT_DOSSIER_RETURN_RETENTION_DAYS = 14;
export const DEFAULT_DOSSIER_RETURN_RETENTION_MS =
  DEFAULT_DOSSIER_RETURN_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const DOSSIER_RETURN_TABLES = [
  'cm_dossier_mailboxes',
  'cm_dossier_registrations',
  'cm_dossier_registration_releases',
] as const;

export type DossierReturnTableName = (typeof DOSSIER_RETURN_TABLES)[number];
export type DossierReturnSqlDialect = 'sqlite' | 'postgres';
export type DossierReturnSqlValue = string | number | null;

export interface DossierReturnSqlResult {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly rowCount?: number | null;
}

export interface DossierReturnSqlSession {
  execute(statement: {
    readonly text: string;
    readonly values: readonly DossierReturnSqlValue[];
  }): Promise<DossierReturnSqlResult>;
}

export interface DossierReturnSqlRunner {
  readonly dialect: DossierReturnSqlDialect;
  readonly schema: string | null;
  table(name: DossierReturnTableName): string;
  run<T>(readOnly: boolean, operation: (session: DossierReturnSqlSession) => Promise<T>): Promise<T>;
  close(): Promise<void> | void;
}

/** Authenticated caller context; ownerPrincipalId never comes from the request body. */
export interface DossierReturnAuthContext {
  readonly principalId: string;
}

/** Minimal requester identity (F7.4: no local filesystem paths like repoRoot). */
export interface DossierReturnRequester {
  readonly instance: string;
  readonly h2aSessionId: string;
}

export interface DossierReturnOption {
  readonly code: string;
  readonly optionId: string;
}

export interface DossierReturnQuestion {
  readonly code: string;
  readonly questionId: string;
  readonly trackDecisionId: string | null;
  /** Enforced server-side per D3 pilot rule. */
  readonly proof: 'native-required';
  readonly options: readonly DossierReturnOption[];
}

export interface DossierReturnRelease {
  readonly releaseId: string;
  readonly documentDigest: string;
  readonly publishedAt: string;
  readonly questions: readonly DossierReturnQuestion[];
}

export interface DossierReturnRegisterInput {
  readonly artifactId: string;
  readonly federation: string;
  readonly workspaceId: string;
  readonly relay: string;
  readonly releaseId: string;
  readonly documentDigest: string;
  readonly publishedAt: string;
  readonly requester: DossierReturnRequester;
  readonly questions: readonly DossierReturnQuestion[];
}

export interface DossierReturnRegistration {
  readonly v: 1;
  readonly registrationId: string;
  readonly ownerPrincipalId: string;
  readonly artifactId: string;
  readonly federation: string;
  readonly workspaceId: string;
  readonly relay: string;
  readonly mailboxId: string;
  readonly requester: DossierReturnRequester;
  readonly allowedResponders: 'owner';
  readonly currentReleaseId: string;
  readonly releases: readonly DossierReturnRelease[];
  readonly otherComments: number;
  readonly open: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closeAfter: string;
  readonly closedAt: string | null;
}

export type DossierReturnRegisterResult =
  | {
      readonly ok: true;
      readonly outcome: 'registered' | 'republished' | 'idempotent_replay';
      readonly registration: DossierReturnRegistration;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid_input' | 'forbidden' | 'idempotency_conflict' | 'registration_closed' | 'unavailable';
    };

export type DossierReturnGetResult =
  | { readonly ok: true; readonly registration: DossierReturnRegistration }
  | { readonly ok: false; readonly reason: 'not_found' | 'forbidden' | 'invalid_input' };

export type DossierReturnCloseResult =
  | {
      readonly ok: true;
      readonly outcome: 'closed' | 'already_closed';
      readonly registrationId: string;
      readonly mailboxId: string;
      readonly closedAt: string;
      readonly purgedDeliveries: number;
      readonly purgedMessages: number;
    }
  | { readonly ok: false; readonly reason: 'not_found' | 'forbidden' | 'invalid_input' | 'unavailable' };

/** F2.1: nativeMessageId triple keeps live and archived payloads distinct. */
export const formatDossierNativeMessageId = (input: {
  readonly commentId: string;
  readonly editedAt: string | null;
  readonly archived: boolean;
}): string => `${input.commentId}@${input.editedAt ?? 'orig'}@${input.archived ? 'archived' : 'live'}`;

/** F2.4: one native drain sourceId per registration isolates bad records. */
export const registrationSourceId = (registrationId: string): string =>
  `dossier-return:${registrationId}`;
