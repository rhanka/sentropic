// Draft PS-S0 browser contract for the PG-0 slice.
export type WorkspaceRef = string;
export type ArtifactScope = { workspaceRef: WorkspaceRef; artifactId: string };
export type Asset = { path: string; mime: string; size: number };
export type Account = { displayName: string; email: string; approved: boolean };
export type Workspace = { ref: WorkspaceRef; name: string; canPublish: boolean };
export type Role = 'viewer' | 'commenter' | 'editor' | 'admin';
export type ArtifactSession = {
  account: Account;
  workspaceId: string;
  artifactId: string;
  role: Role;
  canRead: boolean;
};
export type ReaderGate = {
  artifactId?: string;
  /** The signed-in reader this gate was issued for; absent on older servers. */
  principal?: string;
  channel?: 'stable' | 'pinned';
  consentRequired: boolean;
  releaseId: string;
  targetOrigin: string;
  commentsEnabled?: true;
  canShare?: boolean;
  owner?: { emailHint: string; isYou: boolean };
  page?: { title: string; author: string; createdAt: string; canDelete: boolean };
};
export type ReaderDestination = { sameOwner: boolean; title?: string; author?: string };
export type ReaderDestinations = Record<string, ReaderDestination>;
export type SharePerson = { userRef: string; displayName: string; emailHint: string; requiresEmail?: true };
/** `registered`, only for a complete address: Pages knows it, whatever the age of its last sign-in. */
export type PeopleLookup = { people: SharePerson[]; registered?: boolean };
export type ShareRole = Extract<Role, 'viewer' | 'commenter'>;
export type PageAccessEntry = { grantId: string; displayName: string; emailHint: string; pending: boolean; role: ShareRole;
  /** Only on an invitation: Pages knows this address. */ registered?: boolean };
export type PageAccessChange =
  | (({ userRef: string } | { email: string }) & { role?: ShareRole })
  | { grantId: string; role: ShareRole }
  | { revoke: string };
export type ReaderActivation = {
  artifactId: string;
  releaseId: string;
  targetOrigin: string;
  channel: 'stable' | 'pinned';
  nonce: string;
};
export type ReaderTicket = { flowId: string; ticketId: string; targetOrigin: string };
export type PageVisibility = {
  visibility: 'private' | 'public' | 'neutral';
  publicState: 'private' | 'open' | 'waiting' | 'refused';
  olderVersionVisible: boolean;
  publicClosed?: true;
};
/** lastPublishedAt: when the version readers see was published. Absent when the store does not know it. */
export type PageSummary = { id: string; title: string; createdAt: string; lastPublishedAt?: string; isOwner?: true } & Partial<PageVisibility>;
/** Newest publication first; a page without a known publication counts from its creation. */
export const byLastPublished = (a: PageSummary, b: PageSummary) =>
  (Date.parse(b.lastPublishedAt ?? b.createdAt) || 0) - (Date.parse(a.lastPublishedAt ?? a.createdAt) || 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface SiteLoginPort {
  siteAccount(): Promise<Account | null>;
  artifactSession(): Promise<ArtifactSession | null>;
}

export interface PagesApiPort {
  workspaces_list(): Promise<Workspace[]>;
  artifacts_list(input: { workspaceRef: WorkspaceRef }): Promise<PageSummary[]>;
  artifacts_delete(input: ArtifactScope): Promise<void>;
  artifacts_ensure(input: { workspaceRef: WorkspaceRef; title: string }): Promise<{ artifactId: string }>;
  artifacts_create_upload_page(input: ArtifactScope): Promise<{ url: string }>;
  artifacts_list_assets(input: ArtifactScope): Promise<Asset[]>;
  artifacts_publish_bundle_v2(input: ArtifactScope & { assets: Asset[] }): Promise<{ url: string }>;
  readerGate(): Promise<ReaderGate>;
  grantReaderConsent(): Promise<void>;
  activateReader(input: ReaderActivation): Promise<ReaderTicket>;
}
