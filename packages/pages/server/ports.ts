import type { Asset, PageAccessChange, PageAccessEntry, PageSummary, SharePerson } from '../core/src/ports/pages.ts';
import type { StagedContent } from './adapters/staging.ts';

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

export type BlobRange = { start: number; endInclusive: number };

/** Immutable identity of one stored blob: its key, S3 version, digest and byte length. */
export type VerifiedRef = { key: string; versionId: string; sha256: string; byteLength: number };

/** One pinned release file, readable without ever materialising the whole object. */
export type ReleaseFileStream = {
  contentType: string;
  /** Total length of the pinned object, not of the requested range. */
  size: number;
  versionId: string;
  stream: AsyncIterable<Uint8Array>;
};

/** The raw host receives only this capability, scoped to release files. */
export interface ReleaseReaderPort {
  getFile(pageId: string, releaseId: string, path: string): Promise<StoredObject | null>;
  /** Reads one immutable version; fails closed rather than falling back to the latest object. */
  openFile?(pageId: string, releaseId: string, path: string,
    input: { versionId: string; range?: BlobRange }): Promise<ReleaseFileStream | null>;
}

/** Release access that can only read pinned versions: no whole-object read is offered. */
export type PinnedReleaseReaderPort = ReleaseReaderPort & { openFile: NonNullable<ReleaseReaderPort['openFile']> };

export interface SiteObjectStorePort {
  get(key: string): Promise<StoredObject | null>;
  head(key: string): Promise<{ contentType: string; size: number } | null>;
  put(key: string, object: StoredObject): Promise<void>;
  /** Stores one object once, then verifies the exact bytes behind the captured version. */
  putPinned?(key: string, object: StoredObject): Promise<{ versionId: string; sha256: string; byteLength: number }>;
  /**
   * M4 wiring — copies one exact staged version to a destination key
   * server-side and answers the destination version. When `contentType` is
   * given the destination metadata is replaced with it, so a finalised release
   * carries the type of the file it was validated as rather than the private
   * staging object's. The caller verifies the destination digest by streaming
   * `openPinned` before committing.
   */
  copyPinned?(input: { sourceKey: string; sourceVersionId: string; destKey: string;
    contentType?: string }): Promise<{ versionId: string }>;
  /** Streams one exact version back, chunked and bounded; `null` when absent. */
  openPinned?(key: string, versionId: string): Promise<{ contentType: string; size: number; stream: AsyncIterable<Uint8Array> } | null>;
  delete(key: string): Promise<void>;
  /** Removes exactly one version, leaving every other version of the key in place. */
  deleteVersion?(key: string, versionId: string): Promise<void>;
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

/**
 * One release file already staged and verified by the staged-content service
 * (M4 wiring, design r2 §4.4): the port carries the staged reference, never
 * bytes, so every publication mechanism converges on one staging model.
 */
export type StagedReleaseFile = Asset & { staged: StagedContent };

export interface PageStorePort {
  getPage(pageId: string): Promise<PageMetadata | null>;
  publishPage(page: PageMetadata, files: readonly StagedReleaseFile[]): Promise<void>;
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
