import type { Asset, PageAccessChange, PageAccessEntry, PageSummary, SharePerson } from '../core/src/ports/pages.ts';

export const OAUTH_CALLBACK_PATH = '/auth/oauth/callback';
export const LOGOUT_DONE_PATH = '/auth/logout/done';

export type SiteSession = {
  iss: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  exp: number;
};

/** The admin flag is computed for each request from the verified email. */
export type SiteActor = SiteSession & { admin: boolean; sessionId?: string };

export const ARTIFACT_READ_SCOPE = 'pages:artifacts:read';
export const ARTIFACT_WRITE_SCOPE = 'pages:artifacts:write';
export type ArtifactActor = SiteActor & { scopes: readonly string[] };

export interface OidcSessionPort {
  login(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
  logoutDone(request: Request): Promise<Response>;
  session(request: Request): Promise<SiteActor | null>;
}

export type StoredObject = { contentType: string; bytes: Uint8Array };

/** The raw host receives only this capability, scoped to release files. */
export interface ReleaseReaderPort {
  getFile(pageId: string, releaseId: string, path: string): Promise<StoredObject | null>;
  /** Bytes `start..endInclusive` of a release file when the store can serve a range; absent ⇒ whole-file reads. */
  getFileRange?(pageId: string, releaseId: string, path: string, start: number,
    endInclusive: number): Promise<StoredObject | null>;
}

export interface SiteObjectStorePort {
  get(key: string): Promise<StoredObject | null>;
  head(key: string): Promise<{ contentType: string; size: number } | null>;
  put(key: string, object: StoredObject): Promise<void>;
  delete(key: string): Promise<void>;
  /** Lists all matching keys under the configured tier and the supplied nonempty prefix. */
  list(prefix: string): Promise<string[]>;
}

export type PageMetadata = PageSummary & {
  ownerIss: string;
  ownerSub: string;
  ownerEmail: string;
  ownerName: string;
  releaseId: string;
  files: Asset[];
};

export type ReleaseFile = Asset & { bytes: Uint8Array };

export interface ZipReaderPort {
  /** Validates the profile and enforces unpacked limits while reading file data. */
  read(bytes: Uint8Array): Promise<ReleaseFile[]>;
}

export interface PageStorePort {
  getPage(pageId: string): Promise<PageMetadata | null>;
  publishPage(page: PageMetadata, files: readonly ReleaseFile[]): Promise<void>;
  listPages(actor: SiteActor): Promise<PageSummary[]>;
  listAllPages(admin: SiteActor): Promise<PageSummary[]>;
  /** Allows deletion by the owner or a verified admin. */
  deletePage(pageId: string, actor: SiteActor): Promise<void>;
}

export interface PageAccessPort {
  recordSignIn(session: SiteSession): Promise<void>;
  readerGrant(pageId: string, actor: SiteActor): Promise<string | undefined>;
  hasReaderGrant(pageId: string, grantId: string): Promise<boolean>;
  lookupPeople(query: string): Promise<SharePerson[]>;
  listAccess(pageId: string, ownerPrincipal?: string): Promise<PageAccessEntry[]>;
  setAccess(pageId: string, change: PageAccessChange, actor: SiteActor, ownerPrincipal?: string): Promise<void>;
}

export type ReaderGrantScope = { pageId: string; releaseId: string; nonce: string; accessGrantId: string | null };

export interface ReaderTicketIssuerPort {
  mint(scope: ReaderGrantScope): Promise<string>;
}

export interface ReaderTicketVerifierPort {
  verify(ticket: string, scope: ReaderGrantScope): Promise<boolean>;
}
